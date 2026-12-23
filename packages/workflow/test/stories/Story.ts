// The vocabulary of the stories of the transaction workflow, on the story core of `core/Story.ts`: `make` opens a
// session of the `World` and gives the steps, grouped as `given`, `when` and `then`, that a story yields.
//
// A story is the full account of what the workflow did. Its end check fails on an execution still running, an outcome
// no step asserted, an attempt no step observed and an activity name used twice.
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Core from "./core/Story.ts"
import * as World from "./World.ts"

export type Story = Core.Story<World.Capability, World.World>

export const story: (
  name: string,
  options: { readonly requires?: ReadonlyArray<World.Capability> | undefined },
  run: Effect.Effect<void, never, World.World | Scope.Scope>
) => Story = Core.story

export const unmet: (
  story: Pick<Story, "requires">,
  world: Core.Capabilities<World.Capability>
) => ReadonlyArray<string> = Core.unmet

export const Reporter = Core.Reporter

export type Steps = Effect.Success<ReturnType<typeof make>>

// the events that end an execution
const finals: ReadonlyArray<World.Event["_tag"]> = [
  "Confirmed",
  "Failed",
  "SequenceTaken",
  "Rejected",
  "Cancelled",
  "Abandoned"
]

export const make = Effect.fnUntraced(function*(options?: World.Options) {
  const world = yield* World.World
  const session = yield* world.open(options)
  const { atTheEnd, need, step, steps } = yield* Core.make(world)

  // the hashes of the attempts a step named
  const observed = new Set<string>()
  // the keys whose outcome a step asserted
  const asserted = new Set<string>()
  // how many `Included` events of a key the story has waited for
  const inclusions = new Map<string, number>()
  let answer: { readonly key: string; readonly answer: World.Answer } | undefined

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
  // the sequence of the first attempt of the key, on a chain that has sequences
  const sequenceOf = (key: string) => {
    const { sequence } = first(key)
    if (sequence === undefined) throw new Error(`the attempt of ${key} carries no sequence`)
    return sequence
  }
  const observe = (attempt: World.Attempt) => {
    observed.add(attempt.hash)
    return attempt
  }
  const tags = (key: string) => session.events(key).map((event) => event._tag)
  const count = (key: string, tag: World.Event["_tag"]) => tags(key).filter((each) => each === tag).length
  const told = (key: string, tag: World.Event["_tag"], times = 1) =>
    session.until(`the ${tag} event of ${key}`, Effect.sync(() => count(key, tag) >= times))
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
  const outcomeOf = Effect.fnUntraced(function*(key: string) {
    const outcome = yield* session.outcome(key)
    asserted.add(key)
    return outcome
  })

  const given = {
    aTransactionPendingInThePool: (key: string) =>
      step(
        "given",
        `a transaction of ${key} pending in the pool`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          yield* need("ManualBlocks")
          yield* session.start(key)
          yield* pending(key)
        })
      ),
    // read once: on a node that shows no pool, a transaction it holds reads as unknown
    aTransactionSentToTheNode: (key: string) =>
      step(
        "given",
        `a transaction of ${key} sent to the node, and in no block`,
        Effect.gen(function*() {
          yield* need("ManualBlocks")
          yield* session.start(key)
          yield* told(key, "Broadcast")
          expect(["Pending", "NotFound"]).toContain(yield* session.statusOf(observe(first(key))))
        })
      ),
    aTransactionIncludedInABlock: (key: string) =>
      step(
        "given",
        `a transaction of ${key} included in a block that is not confirmed yet`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          yield* need("ManualBlocks")
          yield* session.start(key)
          yield* pending(key)
          yield* session.produceBlock
          inclusions.set(key, 1)
          yield* told(key, "Included")
        })
      ),
    anExecutionHeldBeforeItsBroadcast: (key: string) =>
      step(
        "given",
        `an execution of ${key} that has signed its transaction and not sent it`,
        Effect.gen(function*() {
          yield* session.start(key, { holdBeforeBroadcast: true })
          expect(yield* session.statusOf(observe(first(key)))).toBe("NotFound")
        })
      ),
    aRivalTransactionOutbiddingIt: (key: string, percent: number) =>
      step(
        "given",
        `a rival transaction at the sequence of ${key} that pays ${percent}% of its fee`,
        Effect.gen(function*() {
          yield* need("ReplaceByFee")
          const replaced = last(key)
          yield* session.outbid(key, percent)
          // the rival took the place of the attempt in the pool
          yield* status(replaced, "NotFound")
        })
      ),
    // the workflow is told its broadcast succeeded, and the node never receives the first attempt
    aTransactionThatNeverReachesTheNode: (key: string) =>
      step(
        "given",
        `a transaction of ${key} whose broadcasts never reach the node`,
        Effect.gen(function*() {
          yield* need("WithholdBroadcast")
          yield* session.withhold(key, 1)
          yield* session.start(key)
          yield* told(key, "Broadcast")
          expect(yield* session.statusOf(observe(first(key)))).toBe("NotFound")
        })
      ),
    theBroadcastsOfAnAttemptNeverReachTheNode: (key: string, attempt: number) =>
      step(
        "given",
        `the broadcasts of attempt ${attempt} of ${key} never reach the node`,
        Effect.andThen(need("WithholdBroadcast"), session.withhold(key, attempt))
      ),
    // the workflow is told that these broadcasts succeeded: only a rebroadcast brings the transaction to the node
    theNextBroadcastsAreLostOnTheirWay: (broadcasts: number) =>
      step(
        "given",
        `a network that loses the next ${broadcasts} broadcasts on their way to the node`,
        Effect.andThen(need("WithholdBroadcast"), session.refuseBroadcasts(broadcasts, "Swallowed"))
      ),
    theNodeRefusesTheNextBroadcasts: (broadcasts: number) =>
      step(
        "given",
        `a node that refuses the next ${broadcasts} broadcasts with an error that is not final`,
        Effect.andThen(need("RefuseBroadcast"), session.refuseBroadcasts(broadcasts, "Retryable"))
      ),
    theNodeLosesTheAnswerOfTheNextBroadcasts: (broadcasts: number) =>
      step(
        "given",
        `a node that takes the next ${broadcasts} broadcasts and whose answers are lost`,
        Effect.andThen(need("RefuseBroadcast"), session.refuseBroadcasts(broadcasts, "AnswerLost"))
      ),
    theNodeRefusesTheNextBroadcastForGood: () =>
      step(
        "given",
        "a node that refuses the next broadcast with a final error",
        Effect.andThen(need("RefuseBroadcastForGood"), session.refuseBroadcasts(1, "Final"))
      )
  }

  const when = {
    aTransactionIsSubmitted: (key: string) => step("when", `a transaction is submitted for ${key}`, session.start(key)),
    aTransactionIsSubmittedAgain: (key: string) =>
      step("when", `a transaction is submitted again for ${key}`, session.start(key)),
    aTransactionThatFailsInItsBlockIsSubmitted: (key: string) =>
      step(
        "when",
        `a transaction that fails in its block is submitted for ${key}`,
        Effect.andThen(need("FailInBlock"), session.start(key, { intent: "FailsInBlock" }))
      ),
    aTransactionThatCannotBePreparedIsSubmitted: (key: string) =>
      step(
        "when",
        `a transaction that fails at prepare is submitted for ${key}`,
        Effect.andThen(need("FailAtPrepare"), session.start(key, { intent: "FailsAtPrepare" }))
      ),
    aBlockIsProduced: () => step("when", "a block is produced", session.produceBlock),
    blocksAreProduced: (blocks: number) => step("when", `${blocks} blocks are produced`, produce(blocks)),
    theFeeIsBumped: (key: string) =>
      step(
        "when",
        `the fee of ${key} is bumped`,
        Effect.suspend(() => session.bump(key, session.attempts(key).length))
      ),
    // An execution that observes its attempts reads the signal at once and starts its next activity, which this step
    // waits for: what the chain does next then meets a cancelled execution. Any other execution reads the signal
    // before its next step
    theExecutionIsCancelled: (key: string) =>
      step(
        "when",
        `the execution of ${key} is cancelled`,
        Effect.gen(function*() {
          const observing = tags(key).includes("Broadcast") && !tags(key).some((tag) => finals.includes(tag))
          const activities = session.activities.names().length
          yield* session.cancel(key)
          if (observing) {
            yield* session.until(
              `the cancel of ${key} to be read`,
              Effect.sync(() => session.activities.names().length > activities)
            )
          }
        })
      ),
    theHeldExecutionIsReleased: (key: string) =>
      step("when", `the execution of ${key} is no longer held`, session.release(key)),
    theNodeDropsTheTransaction: (key: string) =>
      step(
        "when",
        `the node drops the transaction of ${key} from its pool`,
        Effect.andThen(need("DropFromPool"), Effect.suspend(() => session.dropFromPool(last(key))))
      ),
    theNodeRaisesItsMinimumFee: (percent: number) =>
      step(
        "when",
        `the node raises its minimum fee to ${percent}% of the fee paid so far`,
        Effect.andThen(need("RaiseMinimumFee"), session.raiseMinimumFee(percent))
      ),
    theLastBlockIsReorganisedAway: () =>
      step("when", "the last block leaves the chain", Effect.andThen(need("Reorganise"), session.reorganise)),
    theSameAttemptIsBroadcastAgain: (key: string) =>
      step(
        "when",
        `the attempt of ${key} is broadcast a second time`,
        Effect.gen(function*() {
          answer = { key, answer: yield* session.broadcastAgain(last(key)) }
        })
      ),
    // no attempt signed so far for the key can land after this step, and none did
    theChainPassesTheValidityOf: (key: string) =>
      step(
        "when",
        `the chain passes the validity of the attempts of ${key}`,
        Effect.andThen(need("Expiry"), session.passValidity(key))
      ),
    theWithheldBroadcastsReachTheNode: (key: string) =>
      step(
        "when",
        `the broadcasts of ${key} reach the node after all`,
        Effect.andThen(need("WithholdBroadcast"), session.deliver(key))
      ),
    anotherTransactionUsesTheSequenceOf: (key: string) =>
      step(
        "when",
        `another transaction of the account lands at the sequence of ${key}`,
        Effect.andThen(need("ForeignTransaction"), session.useSequence(key))
      )
  }

  const then = {
    theOutcomeIs: (key: string, expected: Partial<World.Outcome>) =>
      step(
        "then",
        `the outcome of ${key} is ${expected._tag ?? "as expected"}`,
        Effect.gen(function*() {
          expect(yield* outcomeOf(key)).toMatchObject(expected)
        })
      ),
    // the last attempt landed, and the outcome names it
    theReplacementIsMined: (key: string) => step("then", `the replacement of ${key} is mined`, lastIsMined(key)),
    // the same after an expiry, where the last attempt replaces none: the ones before it could no longer land
    theLastAttemptIsMined: (key: string) =>
      step("then", `the last attempt signed for ${key} is mined`, lastIsMined(key)),
    // the first attempt landed, the only one signed
    theOriginalIsMined: (key: string) =>
      step(
        "then",
        `the only transaction signed for ${key} is mined`,
        Effect.gen(function*() {
          const outcome = yield* outcomeOf(key)
          const original = observe(first(key))
          expect(outcome).toStrictEqual({
            _tag: "Confirmed",
            hash: original.hash,
            block: expect.any(BigInt),
            attempts: [original]
          })
        })
      ),
    // the first attempt landed although the workflow signed a replacement, and the outcome names it
    theOriginalIsMinedDespiteItsReplacement: (key: string) =>
      step(
        "then",
        `the original transaction of ${key} is mined, and not its replacement`,
        Effect.gen(function*() {
          const outcome = yield* outcomeOf(key)
          const attempts = session.attempts(key).map(observe)
          expect(attempts.length).toBeGreaterThan(1)
          expect(outcome).toStrictEqual({
            _tag: "Confirmed",
            hash: first(key).hash,
            block: expect.any(BigInt),
            attempts
          })
        })
      ),
    // Bounded on a real node: another transaction is confirmed at the sequence, and the original is in no block
    theOriginalIsNeverMined: (key: string) =>
      step(
        "then",
        `the original transaction of ${key} is never mined`,
        Effect.andThen(need("Sequences"), Effect.suspend(() => status(observe(first(key)), "SequenceTaken")))
      ),
    // the attempts share one sequence, one of them or the filler is in a block, and the account moved by one
    oneHashPerSequenceIsStored: (key: string) =>
      step(
        "then",
        `the chain stores one transaction at the sequence of ${key}`,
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
        "then",
        `the hooks were told ${expected.join(", ")} for ${key}`,
        Effect.sync(() => expect(tags(key)).toStrictEqual(expected))
      ),
    // for a story that also runs where blocks come by themselves: such a node may show a block before it is confirmed
    theHooksWereToldBesideInclusions: (key: string, expected: ReadonlyArray<World.Event["_tag"]>) =>
      step(
        "then",
        `the hooks were told ${expected.join(", ")} for ${key}, beside the blocks that included it`,
        Effect.sync(() => expect(tags(key).filter((tag) => tag !== "Included")).toStrictEqual(expected))
      ),
    // waits for one more `Included` event than the story has seen for the key
    itIsIncluded: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is included in a block that is not confirmed yet`,
        Effect.suspend(() => {
          const count = (inclusions.get(key) ?? 0) + 1
          inclusions.set(key, count)
          return told(key, "Included", count)
        })
      ),
    theHooksAreToldOfTheReorganisation: (key: string) =>
      step(
        "then",
        `the hooks are told that the transaction of ${key} left its block`,
        Effect.gen(function*() {
          yield* told(key, "Reorganized")
          const event = session.events(key).find((each) => each._tag === "Reorganized")
          expect(event?.hash).toBe(first(key).hash)
        })
      ),
    // the workflow announced the last attempt signed for the key
    itIsSentToTheNode: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is sent to the node`,
        Effect.gen(function*() {
          yield* told(key, "Broadcast")
          const event = session.events(key).find((each) => each._tag === "Broadcast")
          expect(event?.hash).toBe(observe(last(key)).hash)
        })
      ),
    itIsPendingInThePool: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is pending in the pool`,
        Effect.andThen(need("VisiblePool"), Effect.suspend(() => status(observe(last(key)), "Pending")))
      ),
    // read once, right after the step that removed it: the workflow has not had the time to send it again
    theNodeNoLongerKnowsIt: (key: string) =>
      step(
        "then",
        `the node no longer knows the transaction of ${key}`,
        Effect.gen(function*() {
          expect(yield* session.statusOf(observe(last(key)))).toBe("NotFound")
        })
      ),
    // read once after a block: the transaction is still outside every block
    itIsNotMined: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is in no block`,
        Effect.gen(function*() {
          expect(["Pending", "NotFound"]).toContain(yield* session.statusOf(observe(last(key))))
        })
      ),
    // the workflow announced a replacement, which took the place of the attempt before it in the pool
    aReplacementIsPendingInThePool: (key: string) =>
      step(
        "then",
        `a replacement of ${key} that pays more is pending in the pool`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          yield* status(yield* replacement(key), "Pending")
        })
      ),
    // the workflow announced a replacement at the same sequence, on a node that may show no pool
    aReplacementIsSent: (key: string) =>
      step("then", `a replacement of ${key} that pays more is sent to the node`, Effect.asVoid(replacement(key))),
    // the workflow signed attempt number `number`, and the node refuses it as it refused the workflow
    theNodeRefusesTheReplacement: (key: string, number: number, expected: Exclude<World.Answer, "Accepted">) =>
      step(
        "then",
        `the node refuses attempt ${number} of ${key}: ${expected}`,
        Effect.gen(function*() {
          yield* session.until(
            `attempt ${number} of ${key}`,
            Effect.sync(() => session.attempts(key).length >= number)
          )
          const refused = observe(session.attempts(key)[number - 1]!)
          expect(session.attempts(key)).toHaveLength(number)
          expect(yield* session.broadcastAgain(refused)).toBe(expected)
          expect(yield* session.statusOf(refused)).toBe("NotFound")
          expect(count(key, "Replaced")).toBe(0)
        })
      ),
    theNodeAnswer: (expected: World.Answer) =>
      step(
        "then",
        `the second broadcast answers ${expected}`,
        Effect.sync(() => expect(answer?.answer).toBe(expected))
      ),
    noReplacementWasSigned: (key: string) =>
      step(
        "then",
        `no replacement was signed for ${key}`,
        Effect.sync(() => expect(session.attempts(key)).toHaveLength(1))
      ),
    // `replace` of the chain was called and answered `NotReplaceableYet`: nothing is signed and nothing is told
    noReplacementIsSignedYet: (key: string) =>
      step(
        "then",
        `the chain signs no replacement for ${key} while its attempt can still land`,
        Effect.gen(function*() {
          yield* session.until(
            `the replace activity of ${key}`,
            Effect.sync(() => session.activities.names().some((name) => name.startsWith("replace/")))
          )
          expect(session.attempts(key)).toHaveLength(1)
          expect(tags(key).filter((tag) => tag === "Stuck" || tag === "Replaced")).toStrictEqual([])
        })
      ),
    theHooksAreToldItIsStuck: (key: string, reason: "FeeCapReached" | "MaxAttempts") =>
      step(
        "then",
        `the hooks are told that ${key} is stuck: ${reason}`,
        Effect.gen(function*() {
          yield* told(key, "Stuck")
          expect(session.events(key).find((each) => each._tag === "Stuck")).toMatchObject({ reason })
        })
      ),
    theHooksAreToldItExpired: (key: string) =>
      step(
        "then",
        `the hooks are told that every attempt of ${key} expired`,
        Effect.andThen(need("Expiry"), told(key, "Expired"))
      ),
    // Each attempt is past the last block that could hold it, and in none. For a story that signs nothing after the
    // expiry: on a chain with sequences, an attempt reads as `SequenceTaken` once a later one used its sequence
    itsAttemptsAreExpired: (key: string) =>
      step(
        "then",
        `the node proves that no attempt of ${key} can land: each one is expired`,
        Effect.gen(function*() {
          yield* need("Expiry")
          const attempts = session.attempts(key).map(observe)
          expect(attempts.length).toBeGreaterThan(0)
          expect(yield* Effect.forEach(attempts, session.statusOf)).toStrictEqual(attempts.map(() => "Expired"))
        })
      ),
    // after an expiry the workflow signs again: a new transaction at the sequence of the expired ones
    aNewAttemptIsSent: (key: string) =>
      step(
        "then",
        `a new attempt of ${key} is signed at the same sequence and sent to the node`,
        Effect.gen(function*() {
          yield* told(key, "Broadcast", 2)
          const attempts = session.attempts(key)
          const attempt = observe(last(key))
          expect(attempts).toHaveLength(2)
          expect(attempt.hash).not.toBe(first(key).hash)
          expect(attempt.sequence).toBe(first(key).sequence)
          const event = [...session.events(key)].reverse().find((each) => each._tag === "Broadcast")
          expect(event).toMatchObject({ hash: attempt.hash, attempt: 2 })
        })
      ),
    // every attempt of the key is signed and unknown to the node
    nothingWasBroadcast: (key: string) =>
      step(
        "then",
        `no transaction of ${key} reached the node`,
        Effect.gen(function*() {
          const attempts = session.attempts(key).map(observe)
          expect(attempts.length).toBeGreaterThan(0)
          expect(yield* Effect.forEach(attempts, session.statusOf)).toStrictEqual(attempts.map(() => "NotFound"))
          expect(tags(key)).not.toContain("Broadcast")
        })
      ),
    aFillerIsPendingInThePool: (key: string) =>
      step(
        "then",
        `a transaction that only uses the sequence of ${key} is pending in the pool`,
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
        "then",
        `${key} ends cancelled, its sequence used by the filler`,
        Effect.gen(function*() {
          expect(yield* outcomeOf(key)).toStrictEqual({
            _tag: "Cancelled",
            attempts: session.attempts(key),
            sequence: "Filled",
            filler: session.filler(key)
          })
          expect(yield* session.statusOf(session.filler(key)!)).toBe("Confirmed")
        })
      ),
    // No attempt landed and no transaction took their place. `sequence` is what became of the sequence: `Released`
    // on a chain with sequences, `None` on a chain without
    itEndsCancelledWithoutAFiller: (key: string, sequence: "Released" | "None") =>
      step(
        "then",
        `${key} ends cancelled without a filler, its sequence ${sequence}`,
        Effect.gen(function*() {
          expect(yield* outcomeOf(key)).toStrictEqual({
            _tag: "Cancelled",
            attempts: session.attempts(key).map(observe),
            sequence,
            filler: undefined
          })
        })
      ),
    itIsAbandoned: (
      key: string,
      cause: Extract<World.Outcome, { _tag: "Abandoned" }>["cause"],
      sequence: "Released" | "None"
    ) =>
      step(
        "then",
        `${key} is abandoned for ${
          cause._tag === "Expired" ? "its expiry" : `its ${cause.step}`
        }, its sequence ${sequence}`,
        Effect.gen(function*() {
          expect(yield* outcomeOf(key)).toStrictEqual({
            _tag: "Abandoned",
            cause,
            attempts: session.attempts(key).map(observe),
            sequence,
            filler: undefined
          })
        })
      ),
    itFailedInItsBlock: (key: string) =>
      step(
        "then",
        `the only transaction signed for ${key} failed in its block`,
        Effect.gen(function*() {
          const outcome = yield* outcomeOf(key)
          const original = observe(first(key))
          expect(outcome).toStrictEqual({
            _tag: "Failed",
            hash: original.hash,
            block: expect.any(BigInt),
            attempts: [original]
          })
          expect(yield* session.statusOf(original)).toBe("Failed")
        })
      ),
    itIsRejectedBeforeAnySignature: (key: string) =>
      step(
        "then",
        `${key} is rejected, and nothing was signed for it`,
        Effect.gen(function*() {
          expect(yield* outcomeOf(key)).toStrictEqual({ _tag: "Rejected" })
          expect(session.attempts(key)).toStrictEqual([])
          expect(tags(key)).toStrictEqual(["Rejected"])
        })
      ),
    itEndsWithItsSequenceTaken: (key: string) =>
      step(
        "then",
        `${key} ends with its sequence taken by a transaction that is none of its attempts`,
        Effect.gen(function*() {
          expect(yield* outcomeOf(key)).toStrictEqual({
            _tag: "SequenceTaken",
            block: expect.any(BigInt),
            attempts: [first(key)]
          })
        })
      ),
    noFillerWasSigned: (key: string) =>
      step(
        "then",
        `no transaction was signed to use the sequence of ${key}`,
        Effect.sync(() => expect(session.filler(key)).toBeUndefined())
      ),
    // the account is leased to another execution: this one is prepared and has no sequence yet
    itWaitsForTheAccount: (key: string) =>
      step(
        "then",
        `the execution of ${key} waits for the account, and signs nothing`,
        Effect.gen(function*() {
          yield* need("LeaseLane")
          yield* told(key, "Prepared")
          expect(tags(key)).toStrictEqual(["Prepared"])
          expect(session.attempts(key)).toStrictEqual([])
        })
      ),
    itWasSignedOnlyAfterTheEndOf: (later: string, earlier: string) =>
      step(
        "then",
        `${later} was signed only after ${earlier} ended`,
        Effect.sync(() => {
          const end = session.events(earlier).find((event) => finals.includes(event._tag))
          const signed = session.events(later).find((event) => event._tag === "Signed")
          expect(end).toBeDefined()
          expect(signed?.order).toBeGreaterThan(end?.order ?? Infinity)
        })
      ),
    // The broadcast activity ended without an answer of the node, and the workflow observes the attempt: no
    // `Broadcast` event was emitted
    theBroadcastGaveUp: (key: string) =>
      step(
        "then",
        `the workflow gets no answer to the broadcasts of ${key}, and observes its transaction`,
        Effect.gen(function*() {
          yield* session.until(
            `the first observation of ${key}`,
            Effect.sync(() => session.activities.names().some((name) => name.startsWith("observe/")))
          )
          observe(first(key))
          expect(tags(key)).toStrictEqual(["Prepared", "Signed"])
        })
      ),
    // A rebroadcast activity ran and ended, as the workflow started the activity after it: the one attempt of the
    // key was sent again `rebroadcastAfter` after a broadcast that failed or that the node does not know
    itIsSentAgainAfterRebroadcastAfter: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is sent again after rebroadcastAfter`,
        Effect.gen(function*() {
          yield* session.until(
            `the rebroadcast of ${key}`,
            Effect.sync(() => {
              const names = session.activities.names()
              const sent = names.map((name) => name.startsWith("rebroadcast/")).lastIndexOf(true)
              return sent >= 0 && sent < names.length - 1
            })
          )
          expect(session.attempts(key)).toHaveLength(1)
        })
      ),
    theSequenceIsUsedAgainBy: (released: string, key: string) =>
      step(
        "then",
        `${key} uses the sequence ${released} gave back`,
        Effect.sync(() => expect(sequenceOf(key)).toBe(sequenceOf(released)))
      ),
    theyUseConsecutiveSequences: (earlier: string, later: string) =>
      step(
        "then",
        `${later} holds the sequence after the one of ${earlier}`,
        Effect.sync(() => expect(sequenceOf(later)).toBe(sequenceOf(earlier) + BigInt(1)))
      ),
    theAccountMovedPast: (key: string) =>
      step(
        "then",
        `the next sequence of the account is the one after ${key}`,
        Effect.gen(function*() {
          expect(yield* session.nextSequence).toBe(sequenceOf(key) + BigInt(1))
        })
      )
  }

  const lastIsMined = Effect.fnUntraced(function*(key: string) {
    const outcome = yield* outcomeOf(key)
    const attempts = session.attempts(key)
    expect(attempts.length).toBeGreaterThan(1)
    expect(outcome).toStrictEqual({
      _tag: "Confirmed",
      hash: last(key).hash,
      block: expect.any(BigInt),
      attempts
    })
  })

  // waits for one more `Replaced` event of the key, and answers the replacement it announces
  const replacement = Effect.fnUntraced(function*(key: string) {
    yield* need("ReplaceByFee")
    const before = session.attempts(key).length
    yield* told(key, "Replaced", count(key, "Replaced") + 1)
    const attempts = session.attempts(key)
    const replacement = observe(last(key))
    const replaced = attempts[attempts.length - 2]
    expect(attempts.length).toBeGreaterThanOrEqual(Math.max(before, 2))
    expect(replacement.sequence).toBe(replaced?.sequence)
    expect(replacement.fee).toBeGreaterThan(replaced?.fee ?? BigInt(0))
    const event = [...session.events(key)].reverse().find((each) => each._tag === "Replaced")
    expect(event).toMatchObject({ hash: replacement.hash, replaced: replaced?.hash, attempt: attempts.length })
    return replacement
  })

  // the end check: what the story left unsettled or did not account for
  atTheEnd(() => {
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
  })

  return {
    given,
    when,
    // an object of steps, not a function: the cursor is no thenable
    // oxlint-disable-next-line unicorn/no-thenable
    then,
    world,
    // the sentences of the steps run so far, in order
    steps
  }
})
