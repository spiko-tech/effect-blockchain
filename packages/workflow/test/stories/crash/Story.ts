// The vocabulary of the process-kill stories, on the story core of `../core/Story.ts`: `make` opens a session of the
// crash `World`, which has no runner, and gives the steps that start, kill and replace the runner processes.
//
// A story ends every execution it submitted and checks the invariants of `Invariants.ts`: its end check fails
// otherwise.
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import * as Core from "../core/Story.ts"
import * as Invariants from "./Invariants.ts"
import * as Wire from "./Wire.ts"
import * as World from "./World.ts"

export type Story = Core.Story<World.Capability, World.World>

export const story: (
  name: string,
  options: { readonly requires?: ReadonlyArray<World.Capability> | undefined },
  run: Effect.Effect<void, never, World.World | Scope.Scope>
) => Story = Core.story

export type Steps = Effect.Success<ReturnType<typeof make>>

export const make = Effect.fnUntraced(function*() {
  const world = yield* World.World
  const session = yield* world.open()
  const { atTheEnd, need, step } = yield* Core.make(world)

  // `WORKFLOW_RUNNER_LOGS`: what the storage holds of each key when the story fails, before its database is dropped
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function*() {
      if (Exit.isSuccess(exit) || process.env.WORKFLOW_RUNNER_LOGS === undefined) return
      for (const key of session.keys()) {
        const rows = (recorded: ReadonlyArray<World.Recorded>) =>
          recorded.map((each) => `${each.tag} ${each.idempotencyKey} ${each.hash ?? ""} by ${each.runner}`)
        console.log(
          [
            `--- ${key}`,
            `stored: ${(yield* session.stored(key)).join(", ")}`,
            "events:",
            ...rows(yield* session.events(key)),
            "deliveries:",
            ...rows(yield* session.deliveries(key)),
            `runners alive: ${session.runners().join(", ")}`
          ].join("\n")
        )
      }
      for (const runner of session.runners()) console.log(`--- runner ${runner}\n${session.output(runner)}`)
    }).pipe(Effect.ignoreCause)
  )

  // the runner that carries a kill point, until it died there
  let armed: { readonly runner: number; readonly at: World.KillAt } | undefined
  let frozen: number | undefined
  let checked = false
  const asserted = new Set<string>()

  // a runner received SIGCONT in this story
  let resumed = false
  const wake = (runner: number) => Effect.andThen(session.wakeRunner(runner), Effect.sync(() => void (resumed = true)))

  // A runner that runs again reads the storage for the shards it held before it learns that it lost them, and claims
  // the messages stored meanwhile: a request the runner that holds the execution just stored for itself. No runner
  // then runs that request before its claim expires, 10 minutes later (effect 4.2.0, the storage read loop of
  // `cluster/Sharding.ts`, which reads for `acquiredShards` as the runner last knew them, and `tenMinutesAgo` in
  // `cluster/SqlMessageStorage.ts`). A story cannot wait that long: once a runner ran again, an end that did not come
  // in 10 seconds is given those 10 minutes by releasing the claims, and the story prints that it did
  const ended = Effect.fnUntraced(function*(key: string) {
    const over = Effect.map(session.outcome(key), Option.isSome)
    if (resumed) {
      const came = yield* over.pipe(
        Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("20 millis") }),
        Effect.timeoutOption("10 seconds")
      )
      if (Option.isNone(came)) {
        console.log(`the execution of ${key} waits for a claimed message: its claims are released`)
        yield* session.releaseClaims(key)
      }
    }
    yield* session.until(`the end of the execution of ${key}`, over)
    asserted.add(key)
    return Option.getOrThrow(yield* session.outcome(key))
  })
  const attempts = (key: string) => Effect.map(session.signed(key), (signed) => signed.filter((each) => !each.filler))
  const tags = (key: string) => Effect.map(session.events(key), (events) => events.map((event) => event.tag))
  const only = () => {
    const [runner, ...others] = session.runners()
    if (runner === undefined || others.length > 0) throw new Error(`${others.length + 1} runners are alive, not one`)
    return runner
  }
  // the node holds one transaction of the account of `key`, and it is the last one signed for `key`
  const held = (key: string) =>
    Effect.gen(function*() {
      const last = (yield* session.signed(key)).at(-1)
      const pool = yield* session.pool(World.accountOf(key))
      return last !== undefined && pool.length === 1 && pool[0] === last.hash
    })

  const given = {
    aRunner: () => step("given", "a runner", Effect.asVoid(session.startRunner())),
    // the runner starts now, and dies when the execution of the key gets there
    aRunnerThatIsKilled: (at: World.KillAt) =>
      step(
        "given",
        `a runner that is killed ${Wire.describeKillPoint(at)}, for ${at.key}`,
        Effect.gen(function*() {
          armed = { runner: yield* session.startRunner({ killAt: at }), at }
        })
      ),
    // the runner starts now, and stops running when the execution of the key gets there: SIGSTOP, with `stop`
    aRunnerThatStops: (at: World.KillAt) =>
      step(
        "given",
        `a runner that stops running ${Wire.describeKillPoint(at)}, for ${at.key}`,
        Effect.gen(function*() {
          armed = { runner: yield* session.startRunner({ killAt: at }), at }
        })
      ),
    aTransactionSentToTheNode: (key: string) =>
      step(
        "given",
        `a transaction of ${key} sent to the node, in no block, that its runner has read there`,
        Effect.gen(function*() {
          yield* need("ManualBlocks")
          yield* need("VisiblePool")
          yield* session.submit(key)
          yield* session.until(`the transaction of ${key} in the pool`, held(key))
          // The runner told the hooks and read the node: it now waits. A runner stopped before that may be inside the
          // `Broadcast` hook, which the next runner then delivers a second time
          yield* session.until(
            `the first observation of ${key} stored`,
            Effect.map(session.stored(key), (activities) => activities.includes("observe/1"))
          )
        })
      )
  }

  const when = {
    // a block closed before this is one the activity never waits for: the next activity would read it instead
    theRunnerStored: (key: string, activity: string) =>
      step(
        "when",
        `the runner stored ${activity} of ${key}`,
        session.until(
          `${activity} of ${key} stored`,
          Effect.map(session.stored(key), (activities) => activities.includes(activity))
        )
      ),
    aTransactionIsSubmitted: (key: string) =>
      step("when", `a transaction is submitted for ${key}`, session.submit(key)),
    // the runner of `given.aRunnerThatIsKilled` reaches its kill point, where it kills itself with SIGKILL
    theRunnerIsKilled: (at: World.KillAt) =>
      step(
        "when",
        `the runner is killed ${Wire.describeKillPoint(at)}`,
        Effect.gen(function*() {
          if (armed === undefined) return yield* Effect.die(new Error("no runner carries a kill point"))
          const { runner } = armed
          armed = undefined
          expect(yield* session.death(runner)).toMatchObject({ activity: at.activity, side: at.side })
          expect(session.runners()).toStrictEqual([])
        })
      ),
    // `kill -9` from outside, wherever the runner is
    theRunnerIsKilledNow: () => step("when", "the runner is killed", Effect.suspend(() => session.killRunner(only()))),
    aNewRunnerStarts: () =>
      step(
        "when",
        "a new runner starts on the same storage",
        Effect.suspend(() => {
          if (session.runners().length > 0) return Effect.die(new Error("a runner is still alive"))
          return Effect.asVoid(session.startRunner())
        })
      ),
    // it stops running without ending: its connections stay open until the database closes them
    theRunnerIsFrozen: () =>
      step(
        "when",
        "the runner stops running without dying",
        Effect.suspend(() => {
          frozen = only()
          return session.freezeRunner(frozen)
        })
      ),
    // the runner of `given.aRunnerThatIsKilled` with a `stop` point reaches it and stops there, alive
    theRunnerStops: (at: World.KillAt) =>
      step(
        "when",
        `the runner stops running without dying, ${Wire.describeKillPoint(at)}`,
        Effect.gen(function*() {
          if (armed === undefined) return yield* Effect.die(new Error("no runner carries a stop point"))
          frozen = armed.runner
          armed = undefined
          expect(yield* session.stoppedAt(frozen)).toMatchObject({ activity: at.activity, side: at.side })
        })
      ),
    aSecondRunnerStarts: () =>
      step(
        "when",
        "a second runner starts on the same storage, at another address",
        Effect.asVoid(session.startRunner())
      ),
    theFrozenRunnerRunsAgain: () =>
      step(
        "when",
        "the first runner runs again",
        Effect.suspend(() => frozen === undefined ? Effect.die("no runner is frozen") : wake(frozen))
      ),
    // the runner starts on what the storage already holds, and dies when the execution of the key gets there
    aRunnerStartsThatIsKilled: (at: World.KillAt) =>
      step(
        "when",
        `a runner starts that is killed ${Wire.describeKillPoint(at)}, for ${at.key}`,
        Effect.gen(function*() {
          armed = { runner: yield* session.startRunner({ killAt: at }), at }
        })
      ),
    aBlockIsProduced: () => step("when", "a block is produced", session.produceBlock),
    theExecutionIsCancelled: (key: string) => step("when", `the execution of ${key} is cancelled`, session.cancel(key)),
    theFeeIsBumped: (key: string) =>
      step(
        "when",
        `the fee of ${key} is bumped`,
        Effect.flatMap(attempts(key), (signed) => session.bump(key, signed.length))
      )
  }

  const then = {
    // the node holds one transaction of the account, the last one signed for the key
    itIsSentToTheNode: (key: string) =>
      step(
        "then",
        `the node holds one transaction of the account, the last one signed for ${key}`,
        Effect.gen(function*() {
          yield* need("ManualBlocks")
          yield* need("VisiblePool")
          yield* session.until(`the transaction of ${key} in the pool`, held(key))
        })
      ),
    theReplacementIsSentToTheNode: (key: string) =>
      step(
        "then",
        `the node holds one transaction of the account, the replacement of ${key}`,
        Effect.gen(function*() {
          yield* need("ManualBlocks")
          yield* need("VisiblePool")
          yield* need("ReplaceByFee")
          yield* session.until(
            `the replacement of ${key} in the pool`,
            Effect.andThen(attempts(key), (signed) => signed.length === 2 ? held(key) : Effect.succeed(false))
          )
        })
      ),
    theFillerIsSentToTheNode: (key: string) =>
      step(
        "then",
        `the node holds one transaction of the account, the filler of ${key}`,
        Effect.gen(function*() {
          yield* need("ManualBlocks")
          yield* need("VisiblePool")
          yield* need("FillSequence")
          yield* session.until(
            `the filler of ${key} in the pool`,
            Effect.andThen(session.signed(key), (signed) =>
              signed.at(-1)?.filler === true ? held(key) : Effect.succeed(false))
          )
        })
      ),
    // the runner that ran again had the time to send what it held, and the node holds what it held before
    theNodeStillHoldsOnlyTheReplacement: (key: string) =>
      step(
        "then",
        `three seconds later the node holds the replacement of ${key} and nothing else, and no other attempt is signed`,
        Effect.gen(function*() {
          yield* Effect.sleep("3 seconds")
          expect(yield* attempts(key)).toHaveLength(2)
          expect(yield* held(key)).toBe(true)
        })
      ),
    // the runner that ran again had the time to store and to send what it held
    theNodeStillHoldsOnlyTheOriginal: (key: string) =>
      step(
        "then",
        `three seconds later the node holds the transaction of ${key} and nothing else, and no other attempt is signed`,
        Effect.gen(function*() {
          yield* Effect.sleep("3 seconds")
          expect(yield* attempts(key)).toHaveLength(1)
          expect(yield* held(key)).toBe(true)
        })
      ),
    theNodeHoldsNothingOf: (key: string) =>
      step(
        "then",
        `the node holds no transaction of the account of ${key}`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          expect(yield* session.pool(World.accountOf(key))).toStrictEqual([])
        })
      ),
    // read once: what the dead runner left in the node
    theNodeHoldsTransactionsOf: (key: string, count: number) =>
      step(
        "then",
        `the node holds ${count} transaction${count === 1 ? "" : "s"} of the account of ${key}`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          expect(yield* session.pool(World.accountOf(key))).toHaveLength(count)
        })
      ),
    // the outcome is `Confirmed` with the one attempt signed, and the chain holds that transaction and no other
    theOriginalIsMinedOnce: (key: string) =>
      step(
        "then",
        `the only transaction signed for ${key} is mined, once`,
        Effect.gen(function*() {
          const outcome = yield* ended(key)
          const signed = yield* attempts(key)
          expect(signed).toHaveLength(1)
          expect(outcome).toMatchObject({ _tag: "Confirmed", hash: signed[0]?.hash })
          const landed = (yield* session.landed(World.accountOf(key))).filter((each) => each.key === key)
          expect(landed.map((each) => each.hash)).toStrictEqual([outcome.hash])
        })
      ),
    theReplacementIsMinedOnce: (key: string) =>
      step(
        "then",
        `the replacement of ${key} is mined, once, and the original is not`,
        Effect.gen(function*() {
          const outcome = yield* ended(key)
          const signed = yield* attempts(key)
          expect(signed).toHaveLength(2)
          expect(signed[1]?.sequence).toBe(signed[0]?.sequence)
          expect(outcome).toMatchObject({ _tag: "Confirmed", hash: signed[1]?.hash })
          const landed = (yield* session.landed(World.accountOf(key))).filter((each) => each.key === key)
          expect(landed.map((each) => each.hash)).toStrictEqual([outcome.hash])
        })
      ),
    // the filler replaced the one attempt in the node, and the chain holds the filler at the sequence
    theFillerIsMinedInItsPlace: (key: string) =>
      step(
        "then",
        `the filler of ${key} is mined at its sequence, and its transaction is not`,
        Effect.gen(function*() {
          yield* need("FillSequence")
          const outcome = yield* ended(key)
          const signed = yield* session.signed(key)
          expect(signed.map((each) => each.filler)).toStrictEqual([false, true])
          expect(outcome).toMatchObject({ _tag: "Cancelled", sequence: "Filled", filler: { hash: signed[1]?.hash } })
          const landed = yield* session.landed(World.accountOf(key))
          expect(landed.filter((each) => each.sequence === signed[0]?.sequence).map((each) => each.hash))
            .toStrictEqual([signed[1]?.hash])
        })
      ),
    // two submissions of one account that both landed: the second one signed at the sequence after the first
    theyUsedSequencesThatFollow: (first: string, second: string) =>
      step(
        "then",
        `the transaction of ${second} uses the sequence after the one of ${first}`,
        Effect.gen(function*() {
          yield* need("Sequences")
          const [before] = yield* attempts(first)
          const [after] = yield* attempts(second)
          expect(before?.sequence).toBeDefined()
          expect(after?.sequence).toBe((before?.sequence ?? BigInt(0)) + BigInt(1))
        })
      ),
    // nothing was sent: the sequence is given back, and the chain holds nothing of the key
    itIsCancelledBeforeAnyBroadcast: (key: string) =>
      step(
        "then",
        `the execution of ${key} ends cancelled, with nothing sent and its sequence given back`,
        Effect.gen(function*() {
          const outcome = yield* ended(key)
          expect(outcome).toMatchObject({
            _tag: "Cancelled",
            sequence: world.capabilities.has("Sequences") ? "Released" : "None"
          })
          expect(yield* session.landed(World.accountOf(key))).toStrictEqual([])
          if (world.capabilities.has("VisiblePool")) expect(yield* session.pool(World.accountOf(key))).toStrictEqual([])
          if (world.capabilities.has("Sequences")) {
            expect((yield* session.allocations).filter((row) => row.key === key).map((row) => row.state))
              .toStrictEqual(["Abandoned"])
          }
        })
      ),
    // the cancel came before any attempt: the chain holds nothing of the key
    itIsCancelledWithNothingSigned: (key: string) =>
      step(
        "then",
        `the execution of ${key} ends cancelled, with no transaction signed`,
        Effect.gen(function*() {
          const outcome = yield* ended(key)
          expect(outcome).toMatchObject({ _tag: "Cancelled", attempts: [] })
          expect(yield* session.signed(key)).toStrictEqual([])
          expect((yield* session.landed(World.accountOf(key))).filter((each) => each.key === key)).toStrictEqual([])
        })
      ),
    // Each event committed once, in this order. `again` lists the events whose handler ran a second time: the runner
    // died after the handler ran and before the engine stored the hook activity. Every other one ran once
    theHooksWereTold: (
      key: string,
      expected: ReadonlyArray<World.Recorded["tag"]>,
      again: ReadonlyArray<string> = []
    ) =>
      step(
        "then",
        `the hooks were told ${expected.join(", ")} of ${key}, each once${
          again.length === 0 ? "" : `, and ${again.join(", ")} was delivered a second time`
        }`,
        Effect.gen(function*() {
          expect(yield* tags(key)).toStrictEqual(expected)
          const events = yield* session.events(key)
          const deliveries = yield* session.deliveries(key)
          const counts = events.map((event) =>
            [event.tag, deliveries.filter((each) => each.idempotencyKey === event.idempotencyKey).length] as const
          )
          // `Signed/2` is the second `Signed` event, as in the name of its activity `hook:Signed/2`
          const seen = new Map<string, number>()
          expect(counts).toStrictEqual(events.map((event) => {
            const nth = (seen.get(event.tag) ?? 0) + 1
            seen.set(event.tag, nth)
            return [event.tag, again.includes(`${event.tag}/${nth}`) ? 2 : 1]
          }))
        })
      ),
    // the invariants of `Invariants.ts`, over every execution of the session
    nothingIsLeftBehind: () =>
      step(
        "then",
        "every execution ended, with one transaction per sequence used, no allocation held and one final event each",
        Effect.gen(function*() {
          expect(yield* Invariants.check(session, world)).toStrictEqual([])
          checked = true
        })
      )
  }

  atTheEnd(() => [
    ...session.keys().flatMap((key) => asserted.has(key) ? [] : [`no step asserted the outcome of ${key}`]),
    ...(armed === undefined ? [] : [`the runner never reached its kill point ${Wire.describeKillPoint(armed.at)}`]),
    ...(checked ? [] : ["no step checked what the session left behind"])
  ])

  return {
    given,
    when,
    // an object of steps, not a function: the cursor is no thenable
    // oxlint-disable-next-line unicorn/no-thenable
    then,
    world,
    // `ended` waits for the outcome of a key and counts it as asserted, and `wake` sends SIGCONT to a runner
    extension: { session, step, need, ended, wake }
  }
})
