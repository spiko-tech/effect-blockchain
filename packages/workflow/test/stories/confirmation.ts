// Stories of a transaction that lands, whatever the node does to it on the way.
import * as Effect from "effect/Effect"
import * as Story from "./Story.ts"

export const confirmsATransaction = Story.story(
  "confirms a transaction and tells each step to the hooks",
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ confirmations: 1 })
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itIsIncluded("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Included", "Confirmed"])
    yield* then.oneHashPerSequenceIsStored("payment-1")
  })
)

export const rebroadcastsADroppedAttempt = Story.story(
  "rebroadcasts an attempt the node dropped",
  { requires: ["ManualBlocks", "VisiblePool", "DropFromPool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ policy: { rebroadcastAfter: "400 millis" } })
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theNodeDropsTheTransaction("payment-1")
    yield* then.theNodeNoLongerKnowsIt("payment-1")
    yield* then.itIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const treatsADuplicateBroadcastAsSuccess = Story.story(
  "treats a second broadcast of the same attempt, which the node already knows, as a success",
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Accepted")
    yield* then.itIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    // a transaction in a block is refused for its sequence, and the adapter still knows it as sent
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Accepted")
    yield* then.oneHashPerSequenceIsStored("payment-1")
  })
)

export const observesAgainAfterAReorganisation = Story.story(
  "observes again a transaction that leaves its block in a reorganisation, and ends confirmed",
  { requires: ["ManualBlocks", "VisiblePool", "Reorganise"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ confirmations: 2, policy: { rebroadcastAfter: "400 millis" } })
    yield* given.aTransactionIncludedInABlock("payment-1")
    yield* when.theLastBlockIsReorganisedAway()
    yield* then.theHooksAreToldOfTheReorganisation("payment-1")
    yield* then.itIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itIsIncluded("payment-1")
    yield* when.blocksAreProduced(2)
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereTold("payment-1", [
      "Prepared",
      "Signed",
      "Broadcast",
      "Included",
      "Reorganized",
      "Included",
      "Confirmed"
    ])
  })
)

export const confirmsOnAnyNode = Story.story(
  "confirms a transaction on any node, read through its outcome and the hooks alone",
  {},
  Effect.gen(function*() {
    const { then, when } = yield* Story.make()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const rebroadcastsATransactionLostOnItsWay = Story.story(
  "broadcasts again a transaction that never reached the node, although its broadcast succeeded",
  { requires: ["WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ policy: { rebroadcastAfter: "400 millis" } })
    yield* given.theNextBroadcastsAreLostOnTheirWay(1)
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* then.itIsSentAgainAfterRebroadcastAfter("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const runsOneExecutionPerKey = Story.story(
  "runs one execution for two submissions with the same business key",
  {},
  Effect.gen(function*() {
    const { then, when } = yield* Story.make()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* when.aTransactionIsSubmittedAgain("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    // both submissions answer the same outcome, with the one transaction signed
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const stories: ReadonlyArray<Story.Story> = [
  confirmsATransaction,
  rebroadcastsADroppedAttempt,
  treatsADuplicateBroadcastAsSuccess,
  observesAgainAfterAReorganisation,
  confirmsOnAnyNode,
  rebroadcastsATransactionLostOnItsWay,
  runsOneExecutionPerKey
]
