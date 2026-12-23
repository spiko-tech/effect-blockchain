// The stories only a Solana node can tell, with the shared steps of the workflow package and the ones of `steps.ts`:
// what follows from a transaction that carries a recent blockhash and no sequence, from the status cache of a node,
// and from a node whose ledger holds a part of the chain only.
import * as Effect from "effect/Effect"
import * as Steps from "./steps.ts"
import type * as Worlds from "./worlds.ts"

export const replacesOnceTheAttemptExpired = Steps.story(
  "replaces an expired attempt on a bump: a new blockhash, a higher compute unit price, and the original never lands",
  { requires: ["NoneLane", "Expiry", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Steps.make()
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    // the workflow does not read the expiry itself: only `replace` does, when the bump asks for it
    yield* given.anEndpointThatAnswersNoStatusRead()
    yield* when.theChainPassesTheValidityOf("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementWithANewBlockhashIsSent("payment-1")
    yield* when.theEndpointAnswersAgain()
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theOriginalNeverLands("payment-1", 1)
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

export const signsNothingMoreWhileAnAttemptCanLand = Steps.story(
  "signs nothing more while its attempt can still land, nor once it landed",
  { requires: ["NoneLane", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Steps.make()
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    // two transactions of the same transfer with two blockhashes could both land
    yield* then.theAdapterSignsNothingMore("payment-1", "NotFound")
    yield* when.theWithheldBroadcastsReachTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theAdapterSignsNothingMore("payment-1", "Confirmed")
    yield* then.exactlyOneTransferWasPaid("payment-1")
  })
)

export const treatsABroadcastOfALandedTransactionAsSuccess = Steps.story(
  "treats a broadcast of a landed transaction as a success: in its window, once expired, and out of the status cache",
  {},
  Effect.gen(function*() {
    const { then, when } = yield* Steps.make()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theStatusCacheKnowsIt("payment-1")
    yield* then.thePreflightAnswers("payment-1", "AlreadyProcessed")
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Accepted")
    // the node checks the blockhash before its status cache
    yield* when.theBlockhashOfItsAttemptExpires("payment-1")
    yield* then.thePreflightAnswers("payment-1", "BlockhashNotFound")
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Accepted")
    yield* when.theStatusCacheForgetsIt("payment-1")
    yield* then.itIsFoundInTheHistoryAlone("payment-1")
    yield* then.thePreflightAnswers("payment-1", "BlockhashNotFound")
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Accepted")
    yield* then.exactlyOneTransferWasPaid("payment-1")
  })
)

export const abandonsATransactionTheNodeTookAndDropped = Steps.story(
  "abandons a transaction the node took and put in no block, once it expired",
  { requires: ["NoneLane", "Expiry", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Steps.make({ policy: { maxAttempts: 1 } })
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* given.aFeePayerLeftWithoutFunds()
    // the node answers the signature, and the leader drops a transaction whose fee nobody can pay
    yield* when.theNodeTakesItWithoutAPreflight("payment-1")
    // the same bytes with the preflight of the adapter are refused, which is not final
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Refused")
    yield* then.theNodeDoesNotKnowIt("payment-1")
    yield* when.theChainPassesTheValidityOf("payment-1")
    yield* then.theHooksAreToldItExpired("payment-1")
    yield* then.itIsAbandoned("payment-1", { _tag: "Expired" }, "None")
    yield* then.itsAttemptsAreExpired("payment-1")
    yield* then.theOriginalNeverLands("payment-1", 0)
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Expired", "Abandoned"])
  })
)

export const tellsIncludedBeforeTheBlockIsFinalized = Steps.story(
  "tells Included for a block that is confirmed and not finalized, and Confirmed once it is finalized",
  { requires: ["ConfirmedBeforeFinalized"] },
  Effect.gen(function*() {
    const { then, when } = yield* Steps.make()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* then.itIsIncluded("payment-1")
    yield* then.itsBlockIsNotFinalizedYet("payment-1")
    yield* then.theOriginalIsMined("payment-1")
    yield* then.itsBlockIsFinalized("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Included", "Confirmed"])
  })
)

export const doesNotReadALandedTransactionAsExpiredOnAPartialLedger = Steps.story(
  "reads no expiry from a node whose ledger starts after the transaction landed, and one from a node that holds it",
  { requires: ["PartialLedgerNode"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Steps.make()
    yield* given.aTransferThatLandedBeforeTheLedgerOfTheSecondNode()
    yield* when.anAttemptIsSignedOnTheSecondNodeAndNeverSent()
    yield* when.theSecondNodeNoLongerKnowsIt()
    yield* then.theSecondNodeDoesNotProveItExpired()
    yield* then.theValidatorReadsItAsConfirmed()
    yield* then.theSecondNodeProvesTheUnsentAttemptExpired()
  })
)

export const readsNotFoundOnANodeBehindTheChain = Steps.story(
  "reads a finalized transaction as NotFound on a node behind the chain, and as Confirmed once the node caught up",
  { requires: ["PausableNode"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Steps.make()
    yield* given.theSecondNodeStoppedWhileTheChainGoesOn()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* when.theSecondNodeRunsAgainWithReadsWaiting("payment-1")
    yield* then.theSecondNodeBehindTheChainReadNotFound("payment-1")
    yield* then.theSecondNodeReadsItAsConfirmed("payment-1")
  })
)

// the stories of the validator alone
export const stories: ReadonlyArray<Worlds.Story> = [
  replacesOnceTheAttemptExpired,
  signsNothingMoreWhileAnAttemptCanLand,
  treatsABroadcastOfALandedTransactionAsSuccess,
  abandonsATransactionTheNodeTookAndDropped,
  tellsIncludedBeforeTheBlockIsFinalized
]

// the stories that read the second node
export const secondNodeStories: ReadonlyArray<Worlds.Story> = [
  doesNotReadALandedTransactionAsExpiredOnAPartialLedger,
  readsNotFoundOnANodeBehindTheChain
]
