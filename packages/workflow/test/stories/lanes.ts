// Stories of several executions on one account, which differ by the lane of the chain: a `Counter` lane gives each
// its sequence, a `Lease` lane runs one at a time, and a `None` lane orders nothing.
import * as Effect from "effect/Effect"
import { theNextTransactionLands } from "./common.ts"
import * as Story from "./Story.ts"

export const givesConsecutiveSequences = Story.story(
  "gives consecutive sequences to two executions of one account, both in flight at once",
  { requires: ["CounterLane", "ManualBlocks"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionSentToTheNode("payment-1")
    // submitted while the first one is in no block yet
    yield* given.aTransactionSentToTheNode("payment-2")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theOriginalIsMined("payment-2")
    yield* then.theAccountMovedPast("payment-2")
  })
)

export const runsOneExecutionAtATime = Story.story(
  "runs the executions of one account one at a time: the second waits for the lease",
  { requires: ["LeaseLane", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* when.aTransactionIsSubmitted("payment-2")
    yield* then.itWaitsForTheAccount("payment-2")
    yield* when.theWithheldBroadcastsReachTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    // the lease is given back once the first execution has its outcome
    yield* then.itIsSentToTheNode("payment-2")
    yield* then.itWasSignedOnlyAfterTheReleaseOf("payment-2", "payment-1")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-2")
    yield* then.theAccountMovedPast("payment-2")
  })
)

export const endsTheWaitForTheLeaseOnACancel = Story.story(
  "ends the wait for the lease on a cancel, and leaves the account to the others",
  { requires: ["LeaseLane", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    const { given, then, when } = steps
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* when.aTransactionIsSubmitted("payment-2")
    yield* then.itWaitsForTheAccount("payment-2")
    yield* when.theExecutionIsCancelled("payment-2")
    yield* then.itEndsCancelledWithoutAFiller("payment-2", "Released")
    yield* then.theHooksWereTold("payment-2", ["Prepared", "Cancelled"])
    yield* when.theWithheldBroadcastsReachTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* theNextTransactionLands(steps, "payment-3")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-3")
  })
)

export const keepsTwoExecutionsInFlight = Story.story(
  "keeps two executions of one account in flight at once, without a sequence",
  { requires: ["NoneLane", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    // the second one neither waits for the first nor depends on it
    yield* when.aTransactionIsSubmitted("payment-2")
    yield* then.itIsSentToTheNode("payment-2")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-2")
    yield* when.theWithheldBroadcastsReachTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
  })
)

export const stories: ReadonlyArray<Story.Story> = [
  givesConsecutiveSequences,
  runsOneExecutionAtATime,
  endsTheWaitForTheLeaseOnACancel,
  keepsTwoExecutionsInFlight
]
