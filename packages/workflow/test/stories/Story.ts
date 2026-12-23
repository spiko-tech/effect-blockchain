// A behaviour story of the transaction workflow, written once and run on every `World`. `make` is a scoped Effect
// that opens a session of the world and gives a cursor whose steps, grouped as `given`, `when` and `then`, run when
// they are yielded. Each step records its sentence, and a failing step reports the steps run before it.
//
// A story is the full account of what the workflow did. When the scope closes, an end check fails on an execution
// still running, an outcome no step asserted, an attempt no step observed and an activity name used twice. It is
// skipped when the story already failed, so a failure reports only itself.
import { expect } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Scope from "effect/Scope"
import * as World from "./World.ts"

// A named story. `requires` lists the capabilities its steps use: a world that lacks one reports the story as
// skipped, with the reason
export interface Story {
  readonly name: string
  readonly requires: ReadonlyArray<World.Capability>
  readonly run: Effect.Effect<void, never, World.World | Scope.Scope>
}

export const story = (
  name: string,
  options: { readonly requires?: ReadonlyArray<World.Capability> | undefined },
  run: Effect.Effect<void, never, World.World | Scope.Scope>
): Story => ({ name, requires: options.requires ?? [], run })

// why `world` cannot run `story`: one line per capability it lacks
export const unmet = (
  story: Pick<Story, "requires">,
  world: Pick<World.Definition, "name" | "capabilities" | "absent">
): ReadonlyArray<string> =>
  story.requires.filter((capability) => !world.capabilities.has(capability)).map((capability) =>
    `${world.name} lacks ${capability}: ${world.absent[capability] ?? "no reason given"}`
  )

// Receives the report of a failing story. The runner sends it to `annotate` of the Vitest test context
export const Reporter = Context.Reference<(report: string) => Effect.Effect<void>>(
  "@effect-blockchain/workflow/test/stories/Story/Reporter",
  { defaultValue: () => () => Effect.void }
)

interface Entry {
  readonly sentence: string
  status: "running" | "passed" | "failed"
}

const marks = { running: "?", passed: "+", failed: "x" }

const reportOf = (entries: ReadonlyArray<Entry>): string =>
  ["Steps of the story:", ...entries.map((entry) => `  ${marks[entry.status]} ${entry.sentence}`)].join("\n")

const reported = new WeakSet<object>()

// puts the report in front of the message of the error a step failed with, once
const prefix = (cause: Cause.Cause<unknown>, report: string): void => {
  const error = Cause.squash(cause)
  if (!(error instanceof Error) || reported.has(error)) return
  reported.add(error)
  error.message = `${report}\n\n${error.message}`
}

export type Steps = Effect.Success<ReturnType<typeof make>>

export const make = Effect.fnUntraced(function*(options?: World.Options) {
  const world = yield* World.World
  const report = yield* Reporter
  const session = yield* world.open(options)

  const entries: Array<Entry> = []
  // the hashes of the attempts a step named
  const observed = new Set<string>()
  // the keys whose outcome a step asserted
  const asserted = new Set<string>()
  // how many `Included` events of a key the story has waited for
  const inclusions = new Map<string, number>()
  let answer: { readonly key: string; readonly answer: World.Answer } | undefined

  const step = <A>(sentence: string, effect: Effect.Effect<A>): Effect.Effect<A> =>
    Effect.suspend(() => {
      const entry: Entry = { sentence, status: "running" }
      entries.push(entry)
      return effect.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            entry.status = "passed"
          })
        ),
        Effect.tapCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void
          entry.status = "failed"
          const text = reportOf(entries)
          prefix(cause, text)
          return report(text)
        })
      )
    })

  const need = (capability: World.Capability) =>
    world.capabilities.has(capability)
      ? Effect.void
      : Effect.die(new Error(`${world.name} lacks ${capability}: the story must list it in \`requires\``))

  const first = (key: string) => {
    const [attempt] = session.attempts(key)
    if (attempt === undefined) throw new Error(`no attempt was signed for ${key}`)
    return attempt
  }
  const last = (key: string) => {
    const attempts = session.attempts(key)
    const attempt = attempts[attempts.length - 1]
    if (attempt === undefined) throw new Error(`no attempt was signed for ${key}`)
    return attempt
  }
  const observe = (attempt: World.Attempt) => {
    observed.add(attempt.hash)
    return attempt
  }
  const tags = (key: string) => session.events(key).map((event) => event._tag)
  const told = (key: string, tag: World.Event["_tag"], count = 1) =>
    session.until(
      `the ${tag} event of ${key}`,
      Effect.sync(() => tags(key).filter((each) => each === tag).length >= count)
    )
  const status = (attempt: World.Attempt, expected: World.Status) =>
    session.until(
      `${attempt.hash} to be ${expected}`,
      Effect.map(session.statusOf(attempt), (status) => status === expected)
    )
  const pending = Effect.fnUntraced(function*(key: string) {
    yield* told(key, "Broadcast")
    yield* status(observe(first(key)), "Pending")
  })
  const produce = (blocks: number) => Effect.repeat(session.produceBlock, { times: blocks - 1 })

  const given = {
    aTransactionPendingInThePool: (key: string) =>
      step(`given a transaction of ${key} pending in the pool`, Effect.andThen(session.start(key), pending(key))),
    aTransactionIncludedInABlock: (key: string) =>
      step(
        `given a transaction of ${key} included in a block that is not confirmed yet`,
        Effect.gen(function*() {
          yield* session.start(key)
          yield* pending(key)
          yield* session.produceBlock
          inclusions.set(key, 1)
          yield* told(key, "Included")
        })
      ),
    anExecutionHeldBeforeItsBroadcast: (key: string) =>
      step(
        `given an execution of ${key} that has signed its transaction and not sent it`,
        Effect.gen(function*() {
          yield* session.start(key, { holdBeforeBroadcast: true })
          expect(yield* session.statusOf(observe(first(key)))).toBe("NotFound")
        })
      ),
    aRivalTransactionOutbiddingIt: (key: string, percent: number) =>
      step(
        `given a rival transaction at the sequence of ${key} that pays ${percent}% of its fee`,
        Effect.gen(function*() {
          yield* need("ReplaceByFee")
          const replaced = last(key)
          yield* session.outbid(key, percent)
          // the rival took the place of the attempt in the pool
          yield* status(replaced, "NotFound")
        })
      )
  }

  const when = {
    aTransactionIsSubmitted: (key: string) => step(`when a transaction is submitted for ${key}`, session.start(key)),
    aBlockIsProduced: () => step("when a block is produced", session.produceBlock),
    blocksAreProduced: (blocks: number) => step(`when ${blocks} blocks are produced`, produce(blocks)),
    theFeeIsBumped: (key: string) =>
      step(
        `when the fee of ${key} is bumped`,
        Effect.suspend(() => session.bump(key, session.attempts(key).length))
      ),
    theExecutionIsCancelled: (key: string) => step(`when the execution of ${key} is cancelled`, session.cancel(key)),
    theHeldExecutionIsReleased: (key: string) =>
      step(`when the execution of ${key} is no longer held`, session.release(key)),
    theNodeDropsTheTransaction: (key: string) =>
      step(
        `when the node drops the transaction of ${key} from its pool`,
        Effect.andThen(need("DropFromPool"), Effect.suspend(() => session.dropFromPool(last(key))))
      ),
    theNodeRaisesItsMinimumFee: (percent: number) =>
      step(
        `when the node raises its minimum fee to ${percent}% of the fee paid so far`,
        Effect.andThen(need("RaiseMinimumFee"), session.raiseMinimumFee(percent))
      ),
    theLastBlockIsReorganisedAway: () =>
      step("when the last block leaves the chain", Effect.andThen(need("Reorganise"), session.reorganise)),
    theSameAttemptIsBroadcastAgain: (key: string) =>
      step(
        `when the attempt of ${key} is broadcast a second time`,
        Effect.gen(function*() {
          answer = { key, answer: yield* session.broadcastAgain(last(key)) }
        })
      )
  }

  const then = {
    theOutcomeIs: (key: string, expected: Partial<World.Outcome>) =>
      step(
        `then the outcome of ${key} is ${expected._tag ?? "as expected"}`,
        Effect.gen(function*() {
          const outcome = yield* session.outcome(key)
          asserted.add(key)
          expect(outcome).toMatchObject(expected)
        })
      ),
    // the last attempt landed, and the outcome names it
    theReplacementIsMined: (key: string) =>
      step(
        `then the replacement of ${key} is mined`,
        Effect.gen(function*() {
          const outcome = yield* session.outcome(key)
          asserted.add(key)
          const attempts = session.attempts(key)
          expect(attempts.length).toBeGreaterThan(1)
          expect(outcome).toStrictEqual({
            _tag: "Confirmed",
            hash: last(key).hash,
            block: expect.any(BigInt),
            attempts
          })
        })
      ),
    // the first attempt landed, the only one signed
    theOriginalIsMined: (key: string) =>
      step(
        `then the only transaction signed for ${key} is mined`,
        Effect.gen(function*() {
          const outcome = yield* session.outcome(key)
          asserted.add(key)
          const original = first(key)
          expect(outcome).toStrictEqual({
            _tag: "Confirmed",
            hash: original.hash,
            block: expect.any(BigInt),
            attempts: [original]
          })
        })
      ),
    // Bounded on a real node: another transaction is confirmed at the sequence, and the original is in no block
    theOriginalIsNeverMined: (key: string) =>
      step(
        `then the original transaction of ${key} is never mined`,
        Effect.suspend(() => status(observe(first(key)), "SequenceTaken"))
      ),
    // the attempts share one sequence, one of them or the filler is in a block, and the account moved by one
    oneHashPerSequenceIsStored: (key: string) =>
      step(
        `then the chain stores one transaction at the sequence of ${key}`,
        Effect.gen(function*() {
          const filler = session.filler(key)
          const all = [...session.attempts(key), ...(filler === undefined ? [] : [filler])]
          const sequence = first(key).sequence
          expect(all.map((attempt) => attempt.sequence)).toStrictEqual(all.map(() => sequence))
          const statuses = yield* Effect.forEach(all, session.statusOf)
          expect(statuses.filter((each) => each === "Confirmed")).toHaveLength(1)
          expect(statuses.filter((each) => each === "SequenceTaken")).toHaveLength(all.length - 1)
          if (sequence !== undefined) expect(yield* session.nextSequence).toBe(sequence + BigInt(1))
        })
      ),
    theHooksWereTold: (key: string, expected: ReadonlyArray<World.Event["_tag"]>) =>
      step(
        `then the hooks were told ${expected.join(", ")} for ${key}`,
        Effect.sync(() => expect(tags(key)).toStrictEqual(expected))
      ),
    // waits for one more `Included` event than the story has seen for the key
    itIsIncluded: (key: string) =>
      step(
        `then the transaction of ${key} is included in a block that is not confirmed yet`,
        Effect.suspend(() => {
          const count = (inclusions.get(key) ?? 0) + 1
          inclusions.set(key, count)
          return told(key, "Included", count)
        })
      ),
    theHooksAreToldOfTheReorganisation: (key: string) =>
      step(
        `then the hooks are told that the transaction of ${key} left its block`,
        Effect.gen(function*() {
          yield* told(key, "Reorganized")
          const event = session.events(key).find((each) => each._tag === "Reorganized")
          expect(event?.hash).toBe(first(key).hash)
        })
      ),
    itIsPendingInThePool: (key: string) =>
      step(
        `then the transaction of ${key} is pending in the pool`,
        Effect.suspend(() => status(observe(last(key)), "Pending"))
      ),
    // read once, right after the step that removed it: the workflow has not had the time to send it again
    theNodeNoLongerKnowsIt: (key: string) =>
      step(
        `then the node no longer knows the transaction of ${key}`,
        Effect.gen(function*() {
          expect(yield* session.statusOf(observe(last(key)))).toBe("NotFound")
        })
      ),
    // read once after a block: the transaction is still outside every block
    itIsNotMined: (key: string) =>
      step(
        `then the transaction of ${key} is in no block`,
        Effect.gen(function*() {
          expect(["Pending", "NotFound"]).toContain(yield* session.statusOf(observe(last(key))))
        })
      ),
    // the workflow announced a replacement, which took the place of the attempt before it in the pool
    aReplacementIsPendingInThePool: (key: string) =>
      step(
        `then a replacement of ${key} that pays more is pending in the pool`,
        Effect.gen(function*() {
          const before = session.attempts(key).length
          yield* told(key, "Replaced", tags(key).filter((tag) => tag === "Replaced").length + 1)
          const attempts = session.attempts(key)
          const replacement = observe(last(key))
          const replaced = attempts[attempts.length - 2]
          expect(attempts.length).toBeGreaterThanOrEqual(Math.max(before, 2))
          expect(replacement.sequence).toBe(replaced?.sequence)
          expect(replacement.fee).toBeGreaterThan(replaced?.fee ?? BigInt(0))
          const event = [...session.events(key)].reverse().find((each) => each._tag === "Replaced")
          expect(event).toMatchObject({ hash: replacement.hash, replaced: replaced?.hash, attempt: attempts.length })
          yield* status(replacement, "Pending")
        })
      ),
    // the workflow signed attempt number `number`, and the node refuses it as it refused the workflow
    theNodeRefusesTheReplacement: (key: string, number: number, expected: Exclude<World.Answer, "Accepted">) =>
      step(
        `then the node refuses attempt ${number} of ${key}: ${expected}`,
        Effect.gen(function*() {
          yield* session.until(
            `attempt ${number} of ${key}`,
            Effect.sync(() => session.attempts(key).length >= number)
          )
          const refused = observe(session.attempts(key)[number - 1]!)
          expect(session.attempts(key)).toHaveLength(number)
          expect(yield* session.broadcastAgain(refused)).toBe(expected)
          expect(yield* session.statusOf(refused)).toBe("NotFound")
          expect(tags(key).filter((tag) => tag === "Replaced")).toHaveLength(0)
        })
      ),
    theNodeAnswer: (expected: World.Answer) =>
      step(
        `then the second broadcast answers ${expected}`,
        Effect.sync(() => expect(answer?.answer).toBe(expected))
      ),
    noReplacementWasSigned: (key: string) =>
      step(
        `then no replacement was signed for ${key}`,
        Effect.sync(() => expect(session.attempts(key)).toHaveLength(1))
      ),
    theHooksAreToldItIsStuck: (key: string, reason: "FeeCapReached" | "MaxAttempts") =>
      step(
        `then the hooks are told that ${key} is stuck: ${reason}`,
        Effect.gen(function*() {
          yield* told(key, "Stuck")
          expect(session.events(key).find((each) => each._tag === "Stuck")).toMatchObject({ reason })
        })
      ),
    // every attempt of the key is signed and unknown to the node
    nothingWasBroadcast: (key: string) =>
      step(
        `then no transaction of ${key} reached the node`,
        Effect.gen(function*() {
          const attempts = session.attempts(key).map(observe)
          expect(attempts.length).toBeGreaterThan(0)
          expect(yield* Effect.forEach(attempts, session.statusOf)).toStrictEqual(attempts.map(() => "NotFound"))
          expect(tags(key)).not.toContain("Broadcast")
        })
      ),
    aFillerIsPendingInThePool: (key: string) =>
      step(
        `then a transaction that only uses the sequence of ${key} is pending in the pool`,
        Effect.gen(function*() {
          yield* need("FillSequence")
          yield* session.until(`the filler of ${key}`, Effect.sync(() => session.filler(key) !== undefined))
          const filler = observe(session.filler(key)!)
          expect(filler.sequence).toBe(first(key).sequence)
          yield* status(filler, "Pending")
        })
      ),
    // the cancelled execution ended with its sequence used by its filler
    theSequenceIsFilled: (key: string) =>
      step(
        `then ${key} ends cancelled, its sequence used by the filler`,
        Effect.gen(function*() {
          const outcome = yield* session.outcome(key)
          asserted.add(key)
          expect(outcome).toStrictEqual({
            _tag: "Cancelled",
            attempts: session.attempts(key),
            sequence: "Filled",
            filler: session.filler(key)
          })
          expect(yield* session.statusOf(session.filler(key)!)).toBe("Confirmed")
        })
      ),
    theSequenceIsUsedAgainBy: (released: string, key: string) =>
      step(
        `then ${key} uses the sequence ${released} gave back`,
        Effect.sync(() => expect(first(key).sequence).toBe(first(released).sequence))
      ),
    theyUseConsecutiveSequences: (earlier: string, later: string) =>
      step(
        `then ${later} holds the sequence after the one of ${earlier}`,
        Effect.sync(() => expect(first(later).sequence).toBe((first(earlier).sequence ?? BigInt(0)) + BigInt(1)))
      )
  }

  // the end check: what the story left unsettled or did not account for
  const unsettled = (): ReadonlyArray<string> => {
    const executions = session.executions()
    return [
      ...executions.flatMap(({ ended, key }) =>
        !ended
          ? [`the execution of ${key} is still running`]
          : asserted.has(key)
          ? []
          : [`no step asserted the outcome of ${key}`]
      ),
      ...executions.flatMap(({ key }) => {
        const filler = session.filler(key)
        return [
          ...session.attempts(key).map((attempt, index) => [`attempt ${index + 1}`, attempt] as const),
          ...(filler === undefined ? [] : [["the filler", filler] as const])
        ].flatMap(([name, attempt]) =>
          observed.has(attempt.hash) ? [] : [`no step observed ${name} of ${key} (${attempt.hash})`]
        )
      }),
      ...(executions.length > 0 && session.activities.names().length === 0 ? ["no activity was recorded"] : []),
      ...session.activities.reused().map((name) => `the activity name ${name} was used twice in one run`)
    ]
  }
  yield* Effect.acquireRelease(Effect.void, (_, exit) => {
    if (!Exit.isSuccess(exit)) return Effect.void
    const problems = unsettled()
    if (problems.length === 0) return Effect.void
    const text = [
      "The story ends with work it did not account for:",
      ...problems.map((problem) => `  - ${problem}`),
      "",
      reportOf(entries)
    ].join("\n")
    return Effect.andThen(report(text), Effect.die(new Error(text)))
  })

  yield* session.holdBlocks

  return {
    given,
    when,
    // an object of steps, not a function: the cursor is no thenable
    // oxlint-disable-next-line unicorn/no-thenable
    then,
    world,
    // the sentences of the steps run so far, in order
    steps: (): ReadonlyArray<string> => entries.map((entry) => entry.sentence)
  }
})
