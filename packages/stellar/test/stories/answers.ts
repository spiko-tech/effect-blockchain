// Stories of what a Stellar node answers to a transaction it does not queue: one that is in a ledger, and one that
// is past its `maxLedger`.
import * as Effect from "effect/Effect"
import * as StellarStory from "./StellarStory.ts"

export const treatsASecondBroadcastOfAnAppliedTransactionAsSuccess = StellarStory.story(
  "treats a second broadcast of a transaction that is in a ledger as a success, whatever the node answers",
  {},
  Effect.gen(function*() {
    // The ban of an applied hash lasts 10 ledgers, and the node checks `maxLedger` before the sequence number: with
    // the default validity, `txBadSeq` could be read in one or two ledgers only, before `txTooLate` hides it
    const { then, when } = yield* StellarStory.make({ validity: 40 })
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    // the validator bans the hash of a transaction it applied, as it bans the one it dropped
    yield* then.theNodeAnswersToTheAttempt("payment-1", 1, { status: "TRY_AGAIN_LATER" })
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Accepted")
    // once the ban is over, the node checks the transaction again: its sequence number is used
    yield* when.theNodeComesToAnswer("payment-1", 1, { status: "ERROR", code: "txBadSeq", feeCharged: BigInt(1_100) })
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Accepted")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const signsAgainAfterABroadcastRefusedAsTooLate = StellarStory.story(
  "signs again with a later bound when the node refuses its only broadcast with txTooLate",
  { requires: ["Expiry"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* when.theChainPassesTheValidityOf("payment-1")
    yield* when.theHeldExecutionIsReleased("payment-1")
    yield* then.theNodeRefusesItsBroadcast("payment-1", 1, { _tag: "Refused", code: "txTooLate" })
    yield* then.theHooksAreToldItExpired("payment-1")
    yield* then.aNewAttemptWithALaterBoundIsSent("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theLastAttemptIsMined("payment-1")
    yield* then.theAttemptsOfferTheSameFee("payment-1")
    // the first attempt was never announced: no broadcast of it succeeded
    yield* then.theHooksWereToldBesideInclusions("payment-1", [
      "Prepared",
      "Signed",
      "Expired",
      "Signed",
      "Broadcast",
      "Confirmed"
    ])
  })
)

export const stopsAtTheFeeCapThenSignsAgainAfterTheExpiry = StellarStory.story(
  "stops replacing at the fee cap, then signs again at the same fee once the attempt expired",
  { requires: ["Expiry", "WithholdBroadcast", "ReplaceByFee"] },
  Effect.gen(function*() {
    // the first attempt offers 1 100 stroops and its fee bump 12 000: the cap is 11 000
    const { given, then, when } = yield* StellarStory.make({ policy: { feeCapPercent: 1_000 } })
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.theHooksAreToldItIsStuck("payment-1", "FeeCapReached")
    yield* then.noReplacementWasSigned("payment-1")
    yield* when.theChainPassesTheValidityOf("payment-1")
    yield* then.theHooksAreToldItExpired("payment-1")
    yield* then.aNewAttemptIsSent("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theLastAttemptIsMined("payment-1")
    yield* then.theAttemptsOfferTheSameFee("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", [
      "Prepared",
      "Signed",
      "Broadcast",
      "Stuck",
      "Expired",
      "Signed",
      "Broadcast",
      "Confirmed"
    ])
  })
)

export const stories: ReadonlyArray<StellarStory.StellarStory> = [
  treatsASecondBroadcastOfAnAppliedTransactionAsSuccess,
  signsAgainAfterABroadcastRefusedAsTooLate,
  stopsAtTheFeeCapThenSignsAgainAfterTheExpiry
]
