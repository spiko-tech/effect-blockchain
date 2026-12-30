// Stories of what a Stellar node answers to a transaction it does not queue: one that is in a ledger, one that is
// past its `maxLedger`, and one it refuses for one of its operations.
import { theNextTransactionLands } from "@effect-blockchain/workflow/test/stories/common"
import * as Effect from "effect/Effect"
import * as StellarStory from "./StellarStory.ts"

// What the node answers once the ban is over, for the sequence number the transaction used. A fee bump answers for
// the transaction it wraps, and counts as one more operation
const USED = {
  OwnFees: { status: "ERROR", code: "txBadSeq", feeCharged: BigInt(1_100) },
  FeePayer: { status: "ERROR", code: "txFeeBumpInnerFailed", feeCharged: BigInt(1_200) }
} as const

const treatsASecondBroadcastOfAnAppliedTransactionAsSuccess = (fees: "OwnFees" | "FeePayer") =>
  StellarStory.story(
    fees === "OwnFees"
      ? "treats a second broadcast of a transaction that is in a ledger as a success, whatever the node answers"
      : "treats a second broadcast of a fee bump that is in a ledger as a success, whatever the node answers",
    { requires: [fees] },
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
      yield* when.theNodeComesToAnswer("payment-1", 1, USED[fees])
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

// A validator checks each operation when it receives a transaction, and answers `txFailed` with the code of the
// first one it refuses. `createAccountMalformed` comes from the bytes of the operation alone: no ledger changes it
const abandonsATransactionWithAMalformedOperation = (fees: "OwnFees" | "FeePayer") =>
  StellarStory.story(
    fees === "OwnFees"
      ? "abandons at once a transaction the node refuses for a malformed operation, and the account goes on"
      : "abandons at once a fee bump whose transaction the node refuses for a malformed operation, and the account goes on",
    { requires: ["LeaseLane", fees] },
    Effect.gen(function*() {
      const steps = yield* StellarStory.make()
      const { given, then, when } = steps
      yield* given.aTransactionWithAMalformedOperation("payment-1")
      yield* when.aTransactionIsSubmitted("payment-1")
      yield* then.itIsAbandoned("payment-1", { _tag: "StepFailed", step: "broadcast" }, "Released")
      // The fee is not charged: `feeCharged` is what the envelope would pay, for 11 operations or for the 12 of a fee
      // bump. A fee bump answers `txFeeBumpInnerFailed`, and the adapter reads the code of the transaction it wraps
      yield* then.theNodeRefusedItsOnlyBroadcastForGood(
        "payment-1",
        1,
        {
          _tag: "Refused",
          code: "txFailed",
          operations: StellarStory.operationsAround("createAccountMalformed"),
          ...(fees === "OwnFees" ? {} : { inner: true })
        },
        fees === "OwnFees"
          ? { status: "ERROR", code: "txFailed", feeCharged: BigInt(1_100) }
          : { status: "ERROR", code: "txFeeBumpInnerFailed", feeCharged: BigInt(1_200) }
      )
      yield* then.nothingWasBroadcast("payment-1")
      yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Abandoned"])
      yield* theNextTransactionLands(steps, "payment-2")
      yield* then.theSequenceIsUsedAgainBy("payment-1", "payment-2")
    })
  )

// `opBadAuth` depends on the signers of an account, which a ledger changes: the same envelope is refused, then taken
export const keepsATransactionRefusedForAnAuthorizationALedgerGives = StellarStory.story(
  "keeps a transaction the node refuses with opBadAuth, and it lands once a ledger gives the authorization",
  {},
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make({ policy: { rebroadcastAfter: "1 second" } })
    yield* given.aTransactionWithAnOperationAnotherAccountMustAuthorize("payment-1")
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.theNodeRefusesItsBroadcast("payment-1", 1, {
      _tag: "Refused",
      code: "txFailed",
      operations: StellarStory.operationsAround("opBadAuth")
    })
    yield* when.theOtherAccountAuthorizesTheSigner()
    yield* then.itIsSentAgainAfterRebroadcastAfter("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const stopsAtTheFeeCapThenSignsAgainAfterTheExpiry = StellarStory.story(
  "stops replacing at the fee cap, then signs again at the same fee once the attempt expired",
  { requires: ["Expiry", "WithholdBroadcast", "ReplaceByFee"] },
  Effect.gen(function*() {
    // The fee bump offers 12 000 stroops. The cap is 9.99 times the first attempt: 10 989 stroops for the 1 100 of
    // a transaction, and 11 988 for the 1 200 a fee payer offers
    const { given, then, when } = yield* StellarStory.make({ policy: { feeCapPercent: 999 } })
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
  treatsASecondBroadcastOfAnAppliedTransactionAsSuccess("OwnFees"),
  treatsASecondBroadcastOfAnAppliedTransactionAsSuccess("FeePayer"),
  signsAgainAfterABroadcastRefusedAsTooLate,
  abandonsATransactionWithAMalformedOperation("OwnFees"),
  abandonsATransactionWithAMalformedOperation("FeePayer"),
  keepsATransactionRefusedForAnAuthorizationALedgerGives,
  stopsAtTheFeeCapThenSignsAgainAfterTheExpiry
]
