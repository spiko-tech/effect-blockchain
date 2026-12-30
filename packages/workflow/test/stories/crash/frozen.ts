// The stories of a runner that stops running without dying, for longer than `shardLockExpiration`, and runs again
// next to the runner that took its executions: at each activity that signs, sends or tells a hook, and while signals
// arrive. Each ends the same way: one transaction per attempt, each event once, and one transaction at the sequence.
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Shared from "../World.ts"
import * as Story from "./Story.ts"
import * as Wire from "./Wire.ts"
import * as World from "./World.ts"

const key = "payment-1"

const held: ReadonlyArray<Shared.Capability> = ["Sequences", "ManualBlocks", "VisiblePool"]

const name = (ends: string, at: World.KillAt) =>
  `${ends} when a runner stops running ${Wire.describeKillPoint(at)}, and runs again once a second runner took over`

// the event a hook delivered in both runners: the first one ran its handler and stopped before the record
const again = ({ activity }: World.KillAt) => activity.startsWith("hook:") ? [activity.slice(5)] : []

// The steps these stories add: they count every transaction signed for a key, the filler included
const steps = Effect.fnUntraced(function*() {
  const story = yield* Story.make()
  const { ended, need, session, step } = story.extension
  const attempts = Effect.fnUntraced(function*(key: string) {
    return (yield* session.signed(key)).filter((each) => !each.filler)
  })
  // the node holds one transaction of the account of `key`, the last one of `count` signed for it
  const holdsTheLastOf = Effect.fnUntraced(function*(key: string, count: number) {
    const signed = yield* session.signed(key)
    const pool = yield* session.pool(World.accountOf(key))
    return signed.length === count && pool.length === 1 && pool[0] === signed.at(-1)?.hash
  })
  let frozen: number | undefined

  return {
    ...story,
    when: {
      ...story.when,
      theFirstRunnerIsFrozen: () =>
        step(
          "when",
          "the first runner stops running without dying",
          Effect.suspend(() => {
            frozen = session.runners()[0]
            return frozen === undefined ? Effect.die("no runner is alive") : session.freezeRunner(frozen)
          })
        ),
      theFirstRunnerRunsAgain: () =>
        step(
          "when",
          "the first runner runs again",
          Effect.suspend(() => frozen === undefined ? Effect.die("no runner is frozen") : session.wakeRunner(frozen))
        ),
      // a bump names the attempt it replaces: the last one signed
      theFeeIsBumpedAgain: (key: string) =>
        step(
          "when",
          `the fee of ${key} is bumped again`,
          Effect.flatMap(attempts(key), (signed) => session.bump(key, signed.length))
        )
    },
    // oxlint-disable-next-line unicorn/no-thenable
    then: {
      ...story.then,
      theNodeHoldsTheLastOf: (key: string, count: number) =>
        step(
          "then",
          `${count} transactions are signed for ${key}, and the node holds the last one and no other`,
          Effect.gen(function*() {
            yield* need("ManualBlocks")
            yield* need("VisiblePool")
            yield* session.until(`transaction ${count} of ${key} in the pool`, holdsTheLastOf(key, count))
          })
        ),
      // the runner that ran again had the time to sign, to store and to send
      nothingMoreIsSigned: (key: string, count: number) =>
        step(
          "then",
          `three seconds later ${count} transactions are signed for ${key}, and the node holds the last one and no other`,
          Effect.gen(function*() {
            yield* Effect.sleep("3 seconds")
            expect(yield* session.signed(key)).toHaveLength(count)
            expect(yield* holdsTheLastOf(key, count)).toBe(true)
          })
        ),
      theLastAttemptIsMinedOnce: (key: string, count: number) =>
        step(
          "then",
          `the last of the ${count} attempts of ${key} is mined, once, and no other`,
          Effect.gen(function*() {
            const outcome = yield* ended(key)
            const signed = yield* session.signed(key)
            expect(signed.map((each) => each.filler)).toStrictEqual(Array.from({ length: count }, () => false))
            expect(new Set(signed.map((each) => each.sequence)).size).toBe(1)
            expect(outcome).toMatchObject({ _tag: "Confirmed", hash: signed.at(-1)?.hash })
            const landed = (yield* session.landed(World.accountOf(key))).filter((each) => each.key === key)
            expect(landed.map((each) => each.hash)).toStrictEqual([outcome.hash])
          })
        ),
      // Both runners run the execution from the activity the first one stopped in. Each event is committed once, and
      // a handler from that activity on runs once or twice with one idempotency key: the engine checks the owner of
      // the execution before it stores a result, and the handler of a runner that lost it has already run by then.
      // `twice` is the hook the first runner stopped in: its handler ran before the stop, and the second runner ran it
      theHooksWereToldByOneOrBothRunners: (
        key: string,
        expected: ReadonlyArray<World.Recorded["tag"]>,
        from: World.Recorded["tag"],
        twice: boolean
      ) =>
        step(
          "then",
          `the hooks were told ${expected.join(", ")} of ${key}, each one committed once, and from ${from} on by one ` +
            `runner or by both${twice ? `, ${from} by both` : ""}`,
          Effect.gen(function*() {
            const events = yield* session.events(key)
            const deliveries = yield* session.deliveries(key)
            expect(events.map((event) => event.tag)).toStrictEqual(expected)
            expect(new Set(deliveries.map((each) => each.idempotencyKey)).size).toBe(expected.length)
            const first = expected.indexOf(from)
            const counts = events.map((event) =>
              deliveries.filter((each) => each.idempotencyKey === event.idempotencyKey).length
            )
            expect(counts.slice(0, first)).toStrictEqual(counts.slice(0, first).map(() => 1))
            expect(counts.slice(first).filter((count) => count < 1 || count > 2)).toStrictEqual([])
            expect(counts[first]).toBe(twice ? 2 : counts[first])
          })
        ),
      // the filler replaced the replacement in the node, and the chain holds the filler at the sequence
      theFillerIsMinedInPlaceOfTheReplacement: (key: string) =>
        step(
          "then",
          `the filler of ${key} is mined at its sequence, and neither its transaction nor its replacement is`,
          Effect.gen(function*() {
            yield* need("FillSequence")
            const outcome = yield* ended(key)
            const signed = yield* session.signed(key)
            expect(signed.map((each) => each.filler)).toStrictEqual([false, false, true])
            expect(outcome).toMatchObject({ _tag: "Cancelled", sequence: "Filled", filler: { hash: signed[2]?.hash } })
            const landed = yield* session.landed(World.accountOf(key))
            expect(landed.filter((each) => each.sequence === signed[0]?.sequence).map((each) => each.hash))
              .toStrictEqual([signed[2]?.hash])
          })
        )
    }
  }
})

// The activities before the first broadcast that sign or tell a hook. The first runner did the work of the activity,
// and the second one does it again: `sign/1` signs a second time, and continues with the transaction recorded first
const landing = ["sign/1", "hook:Signed/1"] as const

export const beforeTheBroadcast: ReadonlyArray<Story.Story> = landing.map((activity) => {
  const at = { key, activity, side: "BeforeRecord", stop: true } as const
  return Story.story(
    name("sends one transaction", at),
    { requires: [...held, "FencedRunners"] },
    Effect.gen(function*() {
      const { given, then, when } = yield* steps()
      yield* given.aRunnerThatStops(at)
      yield* when.aTransactionIsSubmitted(key)
      yield* when.theRunnerStops(at)
      yield* then.theNodeHoldsTransactionsOf(key, 0)
      yield* when.aSecondRunnerStarts()
      yield* then.theNodeHoldsTheLastOf(key, 1)
      yield* when.theRunnerStored(key, "observe/1")
      yield* when.theFrozenRunnerRunsAgain()
      yield* then.nothingMoreIsSigned(key, 1)
      yield* when.aBlockIsProduced()
      yield* then.theOriginalIsMinedOnce(key)
      yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Broadcast", "Confirmed"], again(at))
      yield* then.nothingIsLeftBehind()
    })
  )
})

// The activities of a bump. `replace/1` is the one that moves money twice when two runners each sign their own
const replacing = ["replace/1", "hook:Signed/2", "broadcast/2", "hook:Replaced/1"] as const

export const insideAReplacement: ReadonlyArray<Story.Story> = replacing.map((activity) => {
  const at = { key, activity, side: "BeforeRecord", stop: true } as const
  return Story.story(
    name("sends one replacement", at),
    { requires: [...held, "ReplaceByFee", "FencedRunners"] },
    Effect.gen(function*() {
      const { given, then, when } = yield* steps()
      yield* given.aRunnerThatStops(at)
      yield* given.aTransactionSentToTheNode(key)
      yield* when.theFeeIsBumped(key)
      yield* when.theRunnerStops(at)
      yield* then.theNodeHoldsTransactionsOf(key, 1)
      yield* when.aSecondRunnerStarts()
      yield* then.theNodeHoldsTheLastOf(key, 2)
      yield* when.theRunnerStored(key, "hook:Replaced/1")
      yield* when.theFrozenRunnerRunsAgain()
      yield* then.nothingMoreIsSigned(key, 2)
      yield* when.aBlockIsProduced()
      yield* then.theReplacementIsMinedOnce(key)
      yield* then.theHooksWereTold(
        key,
        ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"],
        again(at)
      )
      yield* then.nothingIsLeftBehind()
    })
  )
})

// Both signals reach the second runner while the first one is stopped: it replaces, then fills. The first runner
// then runs again holding the first attempt only, and neither replaces it nor fills its sequence a second time
export const whileACancelAndABumpArrive = Story.story(
  "sends one replacement and one filler when a bump and a cancel arrive while a runner is stopped, and it runs again",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee", "CounterLane", "FillSequence", "FencedRunners"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* steps()
    yield* given.aRunner()
    yield* given.aTransactionSentToTheNode(key)
    yield* when.theRunnerIsFrozen()
    yield* when.aSecondRunnerStarts()
    yield* when.theFeeIsBumped(key)
    yield* then.theNodeHoldsTheLastOf(key, 2)
    yield* when.theExecutionIsCancelled(key)
    yield* then.theNodeHoldsTheLastOf(key, 3)
    yield* when.theFrozenRunnerRunsAgain()
    yield* then.nothingMoreIsSigned(key, 3)
    yield* when.aBlockIsProduced()
    yield* then.theFillerIsMinedInPlaceOfTheReplacement(key)
    yield* then.theHooksWereTold(
      key,
      ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Signed", "Cancelled"]
    )
    yield* then.nothingIsLeftBehind()
  })
)

// The first runner stops twice. Whichever runner holds the execution at the second stop, each bump signs one
// replacement
export const stoppedTwice = Story.story(
  "sends one replacement per bump when a runner stops running twice, and runs again each time next to a second runner",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee", "FencedRunners"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* steps()
    yield* given.aRunner()
    yield* given.aTransactionSentToTheNode(key)
    yield* when.theRunnerIsFrozen()
    yield* when.aSecondRunnerStarts()
    yield* when.theFeeIsBumped(key)
    yield* then.theNodeHoldsTheLastOf(key, 2)
    yield* when.theFrozenRunnerRunsAgain()
    yield* then.nothingMoreIsSigned(key, 2)
    yield* when.theFirstRunnerIsFrozen()
    yield* when.theFeeIsBumpedAgain(key)
    yield* then.theNodeHoldsTheLastOf(key, 3)
    yield* when.theFirstRunnerRunsAgain()
    yield* then.nothingMoreIsSigned(key, 3)
    yield* when.aBlockIsProduced()
    yield* then.theLastAttemptIsMinedOnce(key, 3)
    yield* then.theHooksWereTold(
      key,
      ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Signed", "Replaced", "Confirmed"]
    )
    yield* then.nothingIsLeftBehind()
  })
)

const second = "payment-2"

// On a `Lease` lane the node closes its blocks by itself, so the story reads the chain once the execution ended. The
// first runner runs again as soon as the second one stored the activity it stopped in: both then run the execution.
// A signer of such a chain can give other bytes each time, and the account must be free for the next submission
const leased = ["sign/1", "hook:Signed/1", "broadcast/1"] as const

export const onALeasedAccount: ReadonlyArray<Story.Story> = leased.map((activity) => {
  const at = { key, activity, side: "BeforeRecord", stop: true } as const
  return Story.story(
    name("ends with one transaction of a leased account", at),
    { requires: ["LeaseLane", "FencedRunners"] },
    Effect.gen(function*() {
      const { given, then, when } = yield* steps()
      yield* given.aRunnerThatStops(at)
      yield* when.aTransactionIsSubmitted(key)
      yield* when.theRunnerStops(at)
      yield* when.aSecondRunnerStarts()
      yield* when.theRunnerStored(key, activity)
      yield* when.theFrozenRunnerRunsAgain()
      yield* then.theOriginalIsMinedOnce(key)
      yield* then.theHooksWereToldByOneOrBothRunners(
        key,
        ["Prepared", "Signed", "Broadcast", "Confirmed"],
        activity === "broadcast/1" ? "Broadcast" : "Signed",
        activity.startsWith("hook:")
      )
      yield* when.aTransactionIsSubmitted(second)
      yield* then.theOriginalIsMinedOnce(second)
      yield* then.theyUsedSequencesThatFollow(key, second)
      yield* then.nothingIsLeftBehind()
    })
  )
})

export const stories: ReadonlyArray<Story.Story> = [
  ...beforeTheBroadcast,
  ...onALeasedAccount,
  ...insideAReplacement,
  whileACancelAndABumpArrive,
  stoppedTwice
]
