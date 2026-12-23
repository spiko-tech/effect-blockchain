// Stories of an execution stopped by the `cancel` signal, and of what becomes of its sequence.
import * as Effect from "effect/Effect"
import { lanesWithoutFill, theNextTransactionLands } from "./common.ts"
import * as Story from "./Story.ts"

export const cancelsBeforeTheBroadcast = Story.story(
  "cancels before the broadcast: nothing reaches the node and the sequence is given back",
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    // the signal is stored until the execution reads it
    yield* when.theExecutionIsCancelled("payment-1")
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.theOutcomeIs("payment-1", { _tag: "Cancelled", sequence: "Released", filler: undefined })
    yield* then.nothingWasBroadcast("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Cancelled"])
    yield* given.aTransactionPendingInThePool("payment-2")
    yield* then.theSequenceIsUsedAgainBy("payment-1", "payment-2")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-2")
  })
)

export const cancelsWhilePending = Story.story(
  "cancels while pending: a filler takes the sequence and the original is never mined",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee", "FillSequence"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* then.aFillerIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theSequenceIsFilled("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.oneHashPerSequenceIsStored("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Signed", "Cancelled"])
  })
)

export const fillsTheGapOfACancelledExecution = Story.story(
  "fills the sequence gap a cancelled execution leaves, so that later transactions land",
  { requires: ["ManualBlocks", "VisiblePool", "FillSequence"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* given.aTransactionPendingInThePool("payment-2")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
    // the sequence before it is unused: no block can take the later transaction
    yield* when.aBlockIsProduced()
    yield* then.itIsNotMined("payment-2")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* when.theHeldExecutionIsReleased("payment-1")
    yield* then.aFillerIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theSequenceIsFilled("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Signed", "Cancelled"])
    // a node may promote the later transaction only after the block of the filler
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-2")
  })
)

export const resendsAFillerWhoseBroadcastFailed = Story.story(
  "sends a filler again when its broadcast failed while the original is pending",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee", "FillSequence", "RefuseBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ policy: { rebroadcastAfter: "400 millis" } })
    yield* given.aTransactionPendingInThePool("payment-1")
    // the broadcast of the filler and its two retries
    yield* given.theNodeRefusesTheNextBroadcasts(3)
    yield* when.theExecutionIsCancelled("payment-1")
    yield* then.aFillerIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theSequenceIsFilled("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Signed", "Cancelled"])
  })
)

export const cancelsBeforeTheBroadcastWithoutFill = lanesWithoutFill.map(({ lane, requires, sequence }) =>
  Story.story(
    `cancels before the broadcast on a ${lane} lane: nothing reaches the node and the account goes on`,
    { requires: [requires] },
    Effect.gen(function*() {
      const steps = yield* Story.make()
      const { given, then, when } = steps
      yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
      yield* when.theExecutionIsCancelled("payment-1")
      yield* when.theHeldExecutionIsReleased("payment-1")
      yield* then.itEndsCancelledWithoutAFiller("payment-1", sequence)
      yield* then.nothingWasBroadcast("payment-1")
      yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Cancelled"])
      yield* theNextTransactionLands(steps, "payment-2")
    })
  )
)

export const cancelsAnAttemptThatThenExpires = lanesWithoutFill.map(({ lane, requires, sequence }) =>
  Story.story(
    `cancels on a ${lane} lane while an attempt can still land: it is observed until it expires, and nothing is signed`,
    { requires: [requires, "Expiry", "WithholdBroadcast"] },
    Effect.gen(function*() {
      const steps = yield* Story.make()
      const { given, then, when } = steps
      yield* given.aTransactionThatNeverReachesTheNode("payment-1")
      yield* when.theExecutionIsCancelled("payment-1")
      yield* when.theChainPassesTheValidityOf("payment-1")
      yield* then.theHooksAreToldItExpired("payment-1")
      yield* then.itEndsCancelledWithoutAFiller("payment-1", sequence)
      yield* then.itsAttemptsAreExpired("payment-1")
      yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Expired", "Cancelled"])
      yield* theNextTransactionLands(steps, "payment-2")
    })
  )
)

export const reportsTheAttemptThatLandsAfterACancel = lanesWithoutFill.map(({ lane, requires }) =>
  Story.story(
    `cancels on a ${lane} lane while an attempt can still land: the attempt lands, and the outcome names it`,
    { requires: [requires, "WithholdBroadcast"] },
    Effect.gen(function*() {
      const { given, then, when } = yield* Story.make()
      yield* given.aTransactionThatNeverReachesTheNode("payment-1")
      yield* when.theExecutionIsCancelled("payment-1")
      // the network carries the transaction after the cancel: no filler can take its place on this lane
      yield* when.theWithheldBroadcastsReachTheNode("payment-1")
      yield* when.aBlockIsProduced()
      yield* then.theOriginalIsMined("payment-1")
      yield* then.noFillerWasSigned("payment-1")
      yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
    })
  )
)

// found by the exploration: without a filler, only an attempt can use the sequence, which holds the later ones back
export const sendsTheAttemptAgainWhenTheFeeCapLeavesNoFiller = Story.story(
  "sends its attempt again after a cancel when the fee cap leaves no filler: the attempt lands and uses the sequence",
  { requires: ["CounterLane", "FillSequence", "WithholdBroadcast"] },
  Effect.gen(function*() {
    // a filler pays more than the attempt it replaces, which this cap does not allow
    const { given, then, when } = yield* Story.make({ policy: { feeCapPercent: 100, rebroadcastAfter: "400 millis" } })
    yield* given.theNextBroadcastsAreLostOnTheirWay(1)
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* then.itIsSentAgainAfterRebroadcastAfter("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.noFillerWasSigned("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const stories: ReadonlyArray<Story.Story> = [
  cancelsBeforeTheBroadcast,
  cancelsWhilePending,
  fillsTheGapOfACancelledExecution,
  resendsAFillerWhoseBroadcastFailed,
  sendsTheAttemptAgainWhenTheFeeCapLeavesNoFiller,
  ...cancelsBeforeTheBroadcastWithoutFill,
  ...cancelsAnAttemptThatThenExpires,
  ...reportsTheAttemptThatLandsAfterACancel
]
