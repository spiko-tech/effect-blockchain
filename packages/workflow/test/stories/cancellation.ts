// Stories of an execution stopped by the `cancel` signal, and of what becomes of its sequence.
import * as Effect from "effect/Effect"
import * as Story from "./Story.ts"

export const cancelsBeforeTheBroadcast = Story.story(
  "cancels before the broadcast: nothing reaches the node and the sequence is given back",
  { requires: ["VisiblePool"] },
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
  { requires: ["VisiblePool", "ReplaceByFee", "FillSequence"] },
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
  { requires: ["VisiblePool", "FillSequence"] },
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

export const stories: ReadonlyArray<Story.Story> = [
  cancelsBeforeTheBroadcast,
  cancelsWhilePending,
  fillsTheGapOfACancelledExecution
]
