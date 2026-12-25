// The vocabulary of the stories of the transaction workflow, on the story core of `core/Story.ts`: `make` opens a
// session of the `World` and gives the steps, grouped as `given`, `when` and `then`, that a story yields.
//
// A story is the full account of what the workflow did. Its end check fails on an execution still running, an outcome
// no step asserted, an attempt no step observed and an activity name used twice.
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import * as Core from "./core/Story.ts"
import type * as FaultProxy from "./FaultProxy.ts"
import * as World from "./World.ts"

export type Story = Core.Story<World.Capability, World.World>

export const story: (
  name: string,
  options: {
    readonly requires?: ReadonlyArray<World.Capability> | undefined
    readonly knownFailure?: Core.KnownFailure<World.Capability> | undefined
  },
  run: Effect.Effect<void, never, World.World | Scope.Scope>
) => Story = Core.story

export const unmet: (
  story: Pick<Story, "requires">,
  world: Core.Capabilities<World.Capability>
) => ReadonlyArray<string> = Core.unmet

export const Reporter = Core.Reporter

export type Steps = Effect.Success<ReturnType<typeof make>>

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
  // how many `Replaced` events of a key a step has asserted
  const replacements = new Map<string, number>()
  // how many `replace` activities of a key a step has read the answer of
  const replaces = new Map<string, number>()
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
  // The activities of the key whose journal name starts with `prefix`, in the order the workflow started them. A step
  // that depends on what an activity did waits for its end, and reads its result
  const activities = (key: string, prefix: string) =>
    session.activities.of(key).filter(({ name }) => name.startsWith(prefix))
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
          // the attempt and its rival wait in the pool
          yield* need("ManualBlocks")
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
      ),
    // The node takes the transaction and the workflow gets no answer: the connection closes, or nothing comes back
    // before the timeout of the request
    aProviderThatLosesTheAnswerOfTheNextBroadcast: (how: "Close" | "Hang") =>
      step(
        "given",
        `a provider that sends the next broadcast to the node and ${
          how === "Close" ? "closes the connection before the answer" : "never answers it"
        }`,
        Effect.andThen(
          need("ProviderFaults"),
          session.provider.fail("Broadcast", { _tag: "LoseAnswer", how }, { times: 1 })
        )
      ),
    aProviderThatNeverForwardsTheNextBroadcast: () =>
      step(
        "given",
        "a provider that lets the next broadcast time out and never sends it to the node",
        Effect.andThen(
          need("ProviderFaults"),
          session.provider.fail("Broadcast", { _tag: "Drop", how: "Hang" }, { times: 1 })
        )
      ),
    // `ForOneCall`: as many requests as one call of the chain layer sends before it gives up, so that only a retry of
    // the workflow gets through
    aProviderThatAnswers: (status: number, role: World.ProviderRole, requests: number | "ForOneCall") =>
      step(
        "given",
        `a provider that answers HTTP ${status} to the next ${
          requests === "ForOneCall" ? "requests of one call, retries included," : requests
        } of ${role}`,
        Effect.andThen(
          need("ProviderFaults"),
          Effect.suspend(() =>
            session.provider.fail(role, { _tag: "Status", status }, {
              times: requests === "ForOneCall" ? session.provider.requestsPerCall : requests
            })
          )
        )
      ),
    // The fault starts when the sequencer is asked for the sequence of the next execution. A read of the sequence that
    // `prepare` makes, as the one of a fee estimate, is answered before it
    aProviderThatFailsTheReadsOfTheSequenceFromTheNextAllocation: (status: number) =>
      step(
        "given",
        `a provider that answers HTTP ${status} to the reads of the sequence of one call, retries included, once the` +
          " sequencer is asked for the next sequence",
        Effect.andThen(
          need("ProviderFaults"),
          session.beforeNextAllocation(Effect.suspend(() =>
            session.provider.fail("Sequence", { _tag: "Status", status }, { times: session.provider.requestsPerCall })
          ))
        )
      ),
    // a JSON-RPC error object as a provider words it, in a reply of the HTTP status it uses
    aProviderThatAnswersAnError: (
      role: World.ProviderRole,
      error: FaultProxy.ErrorObject,
      options: { readonly status?: number | undefined; readonly requests: number }
    ) =>
      step(
        "given",
        `a provider that answers the JSON-RPC error ${error.code} (${error.message})${
          options.status === undefined ? "" : ` with HTTP ${options.status}`
        } to the next ${options.requests} of ${role}`,
        Effect.andThen(
          need("ProviderFaults"),
          session.provider.fail(role, { _tag: "Error", error, status: options.status }, { times: options.requests })
        )
      ),
    aProviderThatLagsBehindTheNode: () =>
      step(
        "given",
        "a provider that lags behind the node: it answers the head, the sequence and the transactions it knew",
        Effect.andThen(need("StaleProvider"), session.provider.lag())
      ),
    // two nodes behind one URL: the head and the sequence come from the node, and the transactions from a node that
    // lags, which is the worst a load balancer can do to an adapter that reads them in separate requests
    aProviderWhoseTransactionReadsLagBehindItsHead: () =>
      step(
        "given",
        "a load-balanced provider that reads the head and the sequence on the node, and the transactions on a node" +
          " that lags",
        Effect.andThen(need("StaleProvider"), session.provider.lag("Transaction"))
      ),
    aLoadBalancedProviderWithAStaleNode: (first: "Live" | "Stale") =>
      step(
        "given",
        `a load-balanced provider whose reads alternate between the node and a node that lags, the ${
          first === "Live" ? "node" : "lagging one"
        } first`,
        Effect.andThen(need("StaleProvider"), session.provider.alternate(first))
      ),
    twoEndpointsWhereTheFirstIsDown: (how: "Close" | 503) =>
      step(
        "given",
        `two endpoints where the first ${how === "Close" ? "closes every connection" : "answers HTTP 503"}`,
        Effect.andThen(
          need("TwoEndpoints"),
          session.provider.fail(
            "Any",
            how === "Close" ? { _tag: "Drop", how: "Close" } : { _tag: "Status", status: 503 },
            { endpoint: 0 }
          )
        )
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
        Effect.andThen(need("FailInBlock"), session.start(key, { payload: "FailsInBlock" }))
      ),
    aTransactionThatCannotBePreparedIsSubmitted: (key: string) =>
      step(
        "when",
        `a transaction that fails at prepare is submitted for ${key}`,
        Effect.andThen(need("FailAtPrepare"), session.start(key, { payload: "FailsAtPrepare" }))
      ),
    aBlockIsProduced: () => step("when", "a block is produced", session.produceBlock),
    blocksAreProduced: (blocks: number) => step("when", `${blocks} blocks are produced`, produce(blocks)),
    theFeeIsBumped: (key: string) =>
      step(
        "when",
        `the fee of ${key} is bumped`,
        Effect.suspend(() => session.bump(key, session.attempts(key).length))
      ),
    // `Session.cancel` returns once the execution took the signal into account, so that what the chain does next
    // meets a cancelled execution. An execution that is not started or that is held reads the signal later
    theExecutionIsCancelled: (key: string) => step("when", `the execution of ${key} is cancelled`, session.cancel(key)),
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
    theProviderCatchesUp: () =>
      step(
        "when",
        "the provider catches up with the node",
        Effect.andThen(need("StaleProvider"), session.provider.recover)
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
        Effect.gen(function*() {
          yield* need("VisiblePool")
          // without it the transaction leaves the pool for a block by itself
          yield* need("ManualBlocks")
          yield* status(observe(last(key)), "Pending")
        })
      ),
    // read once, right after the step that removed it: the workflow has not had the time to send it again
    theNodeNoLongerKnowsIt: (key: string) =>
      step(
        "then",
        `the node no longer knows the transaction of ${key}`,
        Effect.gen(function*() {
          yield* need("ManualBlocks")
          expect(yield* session.statusOf(observe(last(key)))).toBe("NotFound")
        })
      ),
    // read once after a block: the transaction is still outside every block
    itIsNotMined: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is in no block`,
        Effect.gen(function*() {
          yield* need("ManualBlocks")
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
          yield* need("ManualBlocks")
          yield* status(yield* replacement(key), "Pending")
        })
      ),
    // the workflow announced a replacement at the same sequence, on a node that may show no pool
    aReplacementIsSent: (key: string) =>
      step("then", `a replacement of ${key} that pays more is sent to the node`, Effect.asVoid(replacement(key))),
    // The workflow signed attempt number `number` and its broadcast ended without success, the retries included: the
    // node refuses it as it refused the workflow
    theNodeRefusesTheReplacement: (key: string, number: number, expected: Exclude<World.Answer, "Accepted">) =>
      step(
        "then",
        `the node refuses attempt ${number} of ${key}: ${expected}`,
        Effect.gen(function*() {
          yield* session.until(
            `attempt ${number} of ${key}`,
            Effect.sync(() => session.attempts(key).length >= number)
          )
          yield* session.until(
            `the end of the broadcast of attempt ${number} of ${key}`,
            Effect.sync(() => activities(key, `broadcast/${number}/`).some(({ ended }) => ended))
          )
          const refused = observe(session.attempts(key)[number - 1]!)
          expect(session.attempts(key)).toHaveLength(number)
          expect(activities(key, `broadcast/${number}/`).map(({ result }) => result)).toMatchObject([
            { _tag: "StepFailed" }
          ])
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
    // The next `replace` activity of the key no step has read ended, and it answered `NotReplaceableYet`: nothing is
    // signed and nothing is told. Its end is waited for, so that the chain moves on only once the replacement is
    // decided
    noReplacementIsSignedYet: (key: string) =>
      step(
        "then",
        `the chain signs no replacement for ${key} while its attempt can still land`,
        Effect.gen(function*() {
          const read = replaces.get(key) ?? 0
          replaces.set(key, read + 1)
          yield* session.until(
            `the end of replace activity ${read + 1} of ${key}`,
            Effect.sync(() => activities(key, "replace/")[read]?.ended === true)
          )
          expect(activities(key, "replace/")[read]?.result).toMatchObject({
            _tag: "Unreplaceable",
            reason: "NotReplaceableYet"
          })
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
          yield* need("ManualBlocks")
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
          const outcome = yield* outcomeOf(key)
          const { usedBy, ...rest } = outcome._tag === "SequenceTaken" ? outcome : { ...outcome, usedBy: undefined }
          expect(rest).toStrictEqual({ _tag: "SequenceTaken", block: expect.any(BigInt), attempts: [first(key)] })
          // the transaction the outcome names, on a chain whose adapter names it, is none of the attempts
          expect(session.attempts(key).map((attempt) => attempt.hash)).not.toContain(usedBy)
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
          // the activity that asks the sequencer started, and does not end while the account is leased
          yield* session.until(
            `the wait of ${key} for the account`,
            Effect.sync(() => activities(key, "sequence/").length > 0)
          )
          expect(activities(key, "sequence/").map(({ ended }) => ended)).toStrictEqual([false])
          expect(session.allocations(key)).toStrictEqual([])
          expect(tags(key)).toStrictEqual(["Prepared"])
          expect(session.attempts(key)).toStrictEqual([])
        })
      ),
    // The lease is what orders two executions of one account: the later one was given the account after the earlier
    // one gave it back, and signed after that. The final hook event of the earlier one is not read: the workflow
    // releases the lease before it emits it
    itWasSignedOnlyAfterTheReleaseOf: (later: string, earlier: string) =>
      step(
        "then",
        `${later} was given the account, and signed, only after ${earlier} gave it back`,
        Effect.gen(function*() {
          yield* need("LeaseLane")
          const end = session.allocations(earlier).find(({ _tag }) => _tag !== "Allocated")
          const given = session.allocations(later).find(({ _tag }) => _tag === "Allocated")
          const signed = session.events(later).find((event) => event._tag === "Signed")
          expect(end).toBeDefined()
          expect(given?.order).toBeGreaterThan(end?.order ?? Infinity)
          expect(signed?.order).toBeGreaterThan(given?.order ?? Infinity)
        })
      ),
    // The broadcast activity of the first attempt ended without an answer of the node, and the workflow observes the
    // attempt: no `Broadcast` event was emitted. The node may hold the transaction, and a block may already have
    // taken it where blocks come by themselves: the events after `Signed` are not read here
    theBroadcastGaveUp: (key: string) =>
      step(
        "then",
        `the workflow gets no answer to the broadcasts of ${key}, and observes its transaction`,
        Effect.gen(function*() {
          yield* session.until(
            `the first observation of ${key}`,
            Effect.sync(() => activities(key, "observe/").length > 0)
          )
          observe(first(key))
          expect(activities(key, "broadcast/1/")).toMatchObject([{ ended: true, result: { _tag: "StepFailed" } }])
          expect(tags(key).slice(0, 2)).toStrictEqual(["Prepared", "Signed"])
          expect(tags(key)).not.toContain("Broadcast")
        })
      ),
    // A rebroadcast activity of the key ended with a broadcast that succeeded: the one attempt of the key was sent
    // again `rebroadcastAfter` after a broadcast that failed or that the node does not know
    itIsSentAgainAfterRebroadcastAfter: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is sent again after rebroadcastAfter`,
        Effect.gen(function*() {
          yield* session.until(
            `the rebroadcast of ${key}`,
            Effect.sync(() =>
              activities(key, "rebroadcast/").some(({ ended, result }) => ended && Predicate.isTagged(result, "Done"))
            )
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
    // The invariants of a submission that ended `Confirmed`, read on the node itself: one transaction among the
    // attempts and the filler is in a confirmed block, the outcome names it, none of the others can be told apart
    // from a transaction that never landed, and the account moved by one sequence
    exactlyOneTransactionIsOnChain: (key: string) =>
      step(
        "then",
        `exactly one transaction of ${key} is on the node, the outcome names it, and no sequence is left unused`,
        Effect.gen(function*() {
          const outcome = yield* outcomeOf(key)
          const filler = session.filler(key)
          const all = [...session.attempts(key), ...(filler === undefined ? [] : [filler])].map(observe)
          const statuses = yield* Effect.forEach(all, session.statusOf)
          const landed = all.filter((_, index) => statuses[index] === "Confirmed")
          expect(outcome).toMatchObject({ _tag: "Confirmed", hash: landed[0]?.hash })
          expect(landed).toHaveLength(1)
          for (const status of statuses.filter((each) => each !== "Confirmed")) {
            expect(["SequenceTaken", "NotFound", "Expired"]).toContain(status)
          }
          const { sequence } = first(key)
          if (sequence !== undefined) expect(yield* session.nextSequence).toBe(sequence + BigInt(1))
        })
      ),
    // what the provider received of a role, and what it sent on to the node
    theProviderReceived: (
      role: World.ProviderRole,
      expected: { readonly requests: number; readonly forwarded: number; readonly endpoint?: number | undefined }
    ) =>
      step(
        "then",
        `the provider received ${expected.requests} of ${role}, and the node ${expected.forwarded} of them`,
        Effect.gen(function*() {
          yield* need("ProviderFaults")
          const received = session.provider.received(role, expected.endpoint)
          expect({ requests: received.length, forwarded: received.filter(({ forwarded }) => forwarded).length })
            .toStrictEqual({ requests: expected.requests, forwarded: expected.forwarded })
        })
      ),
    theProviderFailed: (role: World.ProviderRole, requests: number) =>
      step(
        "then",
        `the provider failed ${requests} of ${role}`,
        Effect.gen(function*() {
          yield* need("ProviderFaults")
          expect(session.provider.received(role).filter(({ fault }) => fault !== undefined)).toHaveLength(requests)
        })
      ),
    // The first broadcast the provider received reached the node, its answer did not reach the workflow, and the
    // broadcast activity of the first attempt ended: a block now finds the transaction in the node
    theNodeTookTheBroadcastWhoseAnswerWasLost: (key: string) =>
      step(
        "then",
        `the node took the first broadcast of ${key}, whose answer the workflow never got`,
        Effect.gen(function*() {
          yield* need("ProviderFaults")
          yield* session.until(
            `the end of the broadcast of ${key}`,
            Effect.sync(() => activities(key, "broadcast/1/").some(({ ended }) => ended))
          )
          expect(session.provider.received("Broadcast")[0]).toMatchObject({ forwarded: true, answered: false })
        })
      ),
    theNodeNeverGotTheFirstBroadcast: () =>
      step(
        "then",
        "the node never got the first broadcast",
        Effect.gen(function*() {
          yield* need("ProviderFaults")
          expect(session.provider.received("Broadcast")[0]).toMatchObject({ forwarded: false, answered: false })
        })
      ),
    // the first endpoint sent nothing to the node, and the second one sent it the broadcast
    itWentThroughTheSecondEndpoint: () =>
      step(
        "then",
        "the node got nothing from the first endpoint, and the broadcast from the second",
        Effect.gen(function*() {
          yield* need("TwoEndpoints")
          expect(session.provider.received("Any", 0).length).toBeGreaterThan(0)
          expect(session.provider.received("Any", 0).filter(({ forwarded }) => forwarded)).toStrictEqual([])
          expect(session.provider.received("Broadcast", 1).filter(({ forwarded }) => forwarded).length)
            .toBeGreaterThan(0)
        })
      ),
    // The transaction of the key is in a confirmed block of the node, which the provider does not show. The workflow
    // reads the provider `reads` more times, and sends the attempt again when the story gave a `rebroadcastAfter`:
    // it ends nothing, signs nothing and tells its hooks nothing new. With `orConfirms`, the provider shows the blocks
    // of the node: an adapter that reads the transaction there may confirm it, and nothing else
    itConcludesNothingWhileTheProviderLags: (
      key: string,
      options: { readonly rebroadcast: boolean; readonly orConfirms?: boolean }
    ) =>
      step(
        "then",
        `the node confirms the transaction of ${key}, and the workflow concludes nothing from the lagging provider${
          options.rebroadcast ? ", which it sends the transaction again" : ""
        }`,
        Effect.gen(function*() {
          yield* need("StaleProvider")
          const attempt = observe(first(key))
          yield* status(attempt, "Confirmed")
          const lagging = () => session.provider.received("Any").filter(({ view }) => view === "Stale").length
          const rebroadcasts = () => activities(key, "rebroadcast/").filter(({ ended }) => ended).length
          const before = { reads: lagging(), rebroadcasts: rebroadcasts() }
          const execution = () => session.executions().find((each) => each.key === key)
          // An execution that ended stops reading: the wait ends there, for the assertion below to say what it concluded
          yield* session.until(
            `ten more reads of the lagging provider for ${key}`,
            Effect.sync(() =>
              execution()?.ended === true ||
              (lagging() >= before.reads + 10 && (!options.rebroadcast || rebroadcasts() > before.rebroadcasts))
            )
          )
          expect(session.attempts(key)).toStrictEqual([attempt])
          if (options.orConfirms === true && execution()?.ended === true) {
            expect(yield* session.outcome(key)).toMatchObject({ _tag: "Confirmed", hash: attempt.hash })
            return
          }
          expect(execution()?.ended === true ? yield* session.outcome(key) : "no conclusion").toBe("no conclusion")
          expect(tags(key)).toStrictEqual(["Prepared", "Signed", "Broadcast"])
        })
      ),
    // The transaction of the key is in a block that is not confirmed yet, and the workflow reads the lagging node of
    // the provider ten more times: each of those reads knows nothing of the transaction
    itStaysIncludedThroughTheLaggingReads: (key: string) =>
      step(
        "then",
        `the workflow reads the lagging node ten more times while the transaction of ${key} waits for its confirmations`,
        Effect.gen(function*() {
          yield* need("StaleProvider")
          expect(yield* session.statusOf(observe(first(key)))).toBe("Included")
          const lagging = () => session.provider.received("Any").filter(({ view }) => view === "Stale").length
          const before = lagging()
          yield* session.until(
            `ten more reads of the lagging node for ${key}`,
            Effect.sync(() => lagging() >= before + 10)
          )
          expect(yield* session.statusOf(first(key))).toBe("Included")
        })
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

  // Waits for the next `Replaced` event of the key no step has asserted, which may be told already, and answers the
  // replacement it announces
  const replacement = Effect.fnUntraced(function*(key: string) {
    yield* need("ReplaceByFee")
    const asserted = replacements.get(key) ?? 0
    replacements.set(key, asserted + 1)
    yield* told(key, "Replaced", asserted + 1)
    const event = session.events(key).filter((each) => each._tag === "Replaced")[asserted]
    const attempts = session.attempts(key)
    // the event carries the number of attempts signed when it was emitted: the replacement is the last of them
    const number = event?.attempt ?? 0
    const replacement = attempts[number - 1]
    const replaced = attempts[number - 2]
    if (replacement === undefined || replaced === undefined) {
      throw new Error(`the Replaced event of ${key} names attempt ${number} of ${attempts.length}`)
    }
    observe(replacement)
    expect(replacement.sequence).toBe(replaced.sequence)
    expect(replacement.fee).toBeGreaterThan(replaced.fee)
    expect(event).toMatchObject({ hash: replacement.hash, replaced: replaced.hash })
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
    steps,
    // For the steps a chain adds in its own package, as `README.md` tells: the session of the story, the step builder
    // and the capability check of the core, and what tells the end check that a step observed an attempt
    extension: { session, step, need, observe }
  }
})
