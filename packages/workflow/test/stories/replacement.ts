// Stories of a transaction replaced by one that pays more at the same sequence.
import * as Effect from "effect/Effect"
import * as Story from "./Story.ts"

export const replacesByAFeeBump = Story.story(
  "replaces a pending transaction by a fee bump: the replacement is mined and the original never is",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.oneHashPerSequenceIsStored("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
  })
)

export const raisesAgainAfterAnUnderpricedReplacement = Story.story(
  "raises again when the node refuses a replacement as underpriced",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionPendingInThePool("payment-1")
    // the policy raises by 25%: the first replacement pays less than the rival, the second one 10% more than it
    yield* given.aRivalTransactionOutbiddingIt("payment-1", 130)
    yield* when.theFeeIsBumped("payment-1")
    yield* then.theNodeRefusesTheReplacement("payment-1", 2, "ReplacementUnderpriced")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.oneHashPerSequenceIsStored("payment-1")
    yield* then.theHooksWereTold("payment-1", [
      "Prepared",
      "Signed",
      "Broadcast",
      "Signed",
      "Signed",
      "Replaced",
      "Confirmed"
    ])
  })
)

export const stopsAtTheFeeCap = Story.story(
  "stops replacing at the fee cap, and keeps observing the attempt",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee"] },
  Effect.gen(function*() {
    // a replacement pays 125% of the attempt, above the cap
    const { given, then, when } = yield* Story.make({ policy: { feeCapPercent: 110 } })
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.theHooksAreToldItIsStuck("payment-1", "FeeCapReached")
    yield* then.noReplacementWasSigned("payment-1")
    yield* then.itIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Stuck", "Confirmed"])
  })
)

export const replacesATransactionUnderTheMinimumFee = Story.story(
  "replaces a transaction the node no longer mines for its fee",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee", "RaiseMinimumFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theNodeRaisesItsMinimumFee(120)
    yield* when.aBlockIsProduced()
    yield* then.itIsNotMined("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
  })
)

export const replacesAfterReplaceAfter = Story.story(
  "replaces by itself a transaction that stays out of the blocks for replaceAfter",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ policy: { replaceAfter: "2 seconds" } })
    yield* given.aTransactionPendingInThePool("payment-1")
    // no step asks for it: the timer of the policy does
    yield* then.aReplacementIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.oneHashPerSequenceIsStored("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
  })
)

export const stopsAtMaxAttempts = Story.story(
  "stops replacing at maxAttempts, and keeps observing the attempts",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ policy: { maxAttempts: 2 } })
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsPendingInThePool("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.theHooksAreToldItIsStuck("payment-1", "MaxAttempts")
    yield* then.itIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theHooksWereTold("payment-1", [
      "Prepared",
      "Signed",
      "Broadcast",
      "Signed",
      "Replaced",
      "Stuck",
      "Confirmed"
    ])
  })
)

export const namesTheOlderAttemptThatLands = Story.story(
  "names the older attempt when it lands after its replacement was signed",
  { requires: ["ManualBlocks", "ReplaceByFee", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionSentToTheNode("payment-1")
    // the workflow believes the replacement took the place of the original, which a block producer still holds
    yield* given.theBroadcastsOfAnAttemptNeverReachTheNode("payment-1", 2)
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMinedDespiteItsReplacement("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
  })
)

export const replacesATransactionTheNodeNeverReceived = Story.story(
  "replaces a transaction that never reached the node: the replacement lands alone",
  { requires: ["Sequences", "ReplaceByFee", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theAccountMovedPast("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", [
      "Prepared",
      "Signed",
      "Broadcast",
      "Signed",
      "Replaced",
      "Confirmed"
    ])
  })
)

export const stories: ReadonlyArray<Story.Story> = [
  replacesByAFeeBump,
  raisesAgainAfterAnUnderpricedReplacement,
  stopsAtTheFeeCap,
  replacesATransactionUnderTheMinimumFee,
  replacesAfterReplaceAfter,
  stopsAtMaxAttempts,
  namesTheOlderAttemptThatLands,
  replacesATransactionTheNodeNeverReceived
]
