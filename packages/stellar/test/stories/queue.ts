// Stories of a transaction a validator queues and leaves out of its ledgers: what the node answers meanwhile, and
// how the workflow replaces the transaction, waits for it or sends it again. The validator queues one transaction
// per account, and takes in its place only a fee bump of the same transaction that offers 10 times its fee per
// operation, as the header of `StellarRelayer` tells.
import { theNextTransactionLands } from "@effect-blockchain/workflow/test/stories/common"
import * as Effect from "effect/Effect"
import * as StellarStory from "./StellarStory.ts"

// A first attempt offers 100 stroops for each of its 11 payments. A fee bump counts as one more operation: the
// first one offers 1 000 stroops for each of 12, and the next one 10 000
const FIRST_FEE_BUMP = BigInt(12_000)
const SECOND_FEE_BUMP = BigInt(120_000)

// A rival fee bump of 3 000 stroops per operation, 36 000 in total, and what a node asks for to replace it: 10 times
// that. 10 times the first fee bump of the workflow is 120 000, which the node would refuse again
const RIVAL_FEE = BigInt(3_000)
const FEE_ASKED_FOR = BigInt(360_000)

// The first fee bump of a transaction no validator queues: the 1.25 of the policy, 125 stroops for each of 12
const FEE_BUMP_OF_THE_POLICY = BigInt(1_500)

export const replacesAQueuedTransactionByAFeeBump = StellarStory.story(
  "replaces a transaction the ledgers leave out by a fee bump of 10 times its fee, which lands with it",
  { requires: ["HoldInQueue", "ReplaceByFee", "OwnFees"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itIsLeftOutOfTheLedger("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    yield* then.theFeeBumpOffers("payment-1", 2, FIRST_FEE_BUMP)
    // the validator holds the fee bump, and answers for the transaction it wraps as well
    yield* then.theValidatorQueuesIt("payment-1")
    yield* then.theNodeAnswersToTheAttempt("payment-1", 1, { status: "DUPLICATE" })
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theFeeBumpIsFoundUnderBothHashes("payment-1")
    yield* then.theAccountMovedPast("payment-1")
    // the node bans the hash of an envelope it applied, and refuses the transaction it wrapped for its sequence number
    yield* then.theNodeAnswersToTheAttempt("payment-1", 2, { status: "TRY_AGAIN_LATER" })
    yield* then.theNodeAnswersToTheAttempt("payment-1", 1, {
      status: "ERROR",
      code: "txBadSeq",
      feeCharged: BigInt(1_100)
    })
    yield* then.theAdapterReadsTheAttemptAsSent("payment-1", 2)
    yield* then.theAdapterReadsTheAttemptAsSent("payment-1", 1)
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

export const raisesAgainAfterAFeeBumpTheNodeRefuses = StellarStory.story(
  "raises again when the node refuses its fee bump with txInsufficientFee, up to the fee the node asked for",
  { requires: ["HoldInQueue", "ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    // the validator now queues a fee bump another account pays, which offers what the first one of the workflow will
    yield* given.aRivalFeeBumpQueuedInItsPlace("payment-1", BigInt(1_000))
    yield* when.theFeeIsBumped("payment-1")
    yield* then.theNodeRefusesTheReplacement("payment-1", 2, "FeeTooLow")
    yield* then.theFeeBumpOffers("payment-1", 2, FIRST_FEE_BUMP)
    // `feeCharged` is the lowest fee that replaces what the validator queues: 10 times the fee of the rival
    yield* then.theNodeAnswersToTheAttempt("payment-1", 2, {
      status: "ERROR",
      code: "txInsufficientFee",
      feeCharged: SECOND_FEE_BUMP
    })
    yield* then.theAdapterReadsARefusalThatIsNotFinal("payment-1", 2, { _tag: "Refused", code: "txInsufficientFee" })
    // `replace` offers the fee the node asked for, which is here 10 times the fee bump it refused
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    yield* then.theFeeBumpOffers("payment-1", 3, SECOND_FEE_BUMP)
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", [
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

export const offersTheFeeTheNodeAskedFor = StellarStory.story(
  "offers the fee the node asked for after it refused a fee bump, and the node takes that fee",
  { requires: ["HoldInQueue", "ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    // the validator now queues a fee bump another account pays, of 30 times the fee of the transaction
    yield* given.aRivalFeeBumpQueuedInItsPlace("payment-1", RIVAL_FEE)
    // 10 times the transaction a node took, which the rival outbids
    yield* when.theFeeIsBumped("payment-1")
    yield* then.theNodeRefusesTheReplacement("payment-1", 2, "FeeTooLow")
    yield* then.theFeeBumpOffers("payment-1", 2, FIRST_FEE_BUMP)
    yield* then.theNodeAnswersToTheAttempt("payment-1", 2, {
      status: "ERROR",
      code: "txInsufficientFee",
      feeCharged: FEE_ASKED_FOR
    })
    // the refused fee bump was never queued: 10 times its fee, 120 000 stroops, would be refused as well
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    yield* then.theFeeBumpOffers("payment-1", 3, FEE_ASKED_FOR)
    yield* then.theValidatorQueuesIt("payment-1")
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", [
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

export const keepsASecondTransactionOfTheAccountFromTheNode = StellarStory.story(
  "keeps a second transaction of the account from a node that would answer TRY_AGAIN_LATER to it",
  { requires: ["HoldInQueue", "LeaseLane"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* then.theValidatorQueuesIt("payment-1")
    yield* when.aTransactionIsSubmitted("payment-2")
    yield* then.itWaitsForTheAccount("payment-2")
    yield* then.theNodeTakesNoOtherTransactionOfTheAccount("payment-1")
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.itIsSentToTheNode("payment-2")
    yield* then.itWasSignedOnlyAfterTheReleaseOf("payment-2", "payment-1")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-2")
    yield* then.theAccountMovedPast("payment-2")
  })
)

export const treatsADuplicateOfAQueuedTransactionAsSuccess = StellarStory.story(
  "treats the DUPLICATE answer to a second broadcast of a queued transaction as a success",
  { requires: ["HoldInQueue"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* then.theNodeAnswersToTheAttempt("payment-1", 1, { status: "DUPLICATE" })
    yield* when.theSameAttemptIsBroadcastAgain("payment-1")
    yield* then.theNodeAnswer("Accepted")
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const sendsAFeeBumpForATransactionTheValidatorDropped = StellarStory.story(
  "replaces a transaction the validator dropped and banned by a fee bump, which the node takes at once",
  { requires: ["HoldInQueue", "ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.theValidatorDropsTheTransaction("payment-1")
    yield* then.theAdapterReadsARefusalThatIsNotFinal("payment-1", 1, { _tag: "TryAgainLater" })
    // the ban is on the hash of the envelope: the fee bump has another one
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    // the adapter read the refusal: no validator queues the transaction, so the fee bump has nothing to outbid
    yield* then.theFeeBumpOffers("payment-1", 2, FEE_BUMP_OF_THE_POLICY)
    yield* then.theValidatorQueuesIt("payment-1")
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theReplacementIsMined("payment-1")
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

// Measured on stellar-core v30.0.0 behind stellar-rpc v30.0.0: once the ban is over, the node answers `PENDING` to the
// envelope it dropped, and no ledger takes it. The answer is the one of the captive core of Stellar RPC, which queues
// the envelope for 4 more ledgers and bans it again. The validator receives nothing meanwhile: asked through its
// admin port 2 ledgers after the `PENDING`, it answers `PENDING` itself, and the next ledger includes the envelope
export const signsAgainWhenADroppedTransactionIsSentAgainInVain = StellarStory.story(
  "sends a transaction the validator dropped again until the node takes it, and signs again when no ledger does",
  { requires: ["HoldInQueue", "Expiry"] },
  Effect.gen(function*() {
    // the attempt outlives its 4 ledgers in the queue and the 10 ledgers of its ban
    const { given, then, when } = yield* StellarStory.make({ policy: { rebroadcastAfter: "1 second" }, validity: 20 })
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.theValidatorDropsTheTransaction("payment-1")
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theAdapterReadsARefusalThatIsNotFinal("payment-1", 1, { _tag: "TryAgainLater" })
    yield* then.itIsSentAgainUntilTheNodeTakesIt("payment-1")
    yield* then.theHooksAreToldItExpired("payment-1")
    yield* then.aNewAttemptIsSent("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theLastAttemptIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", [
      "Prepared",
      "Signed",
      "Broadcast",
      "Expired",
      "Signed",
      "Broadcast",
      "Confirmed"
    ])
  })
)

export const stopsAtTheFeeCapWhileTheValidatorQueuesTheAttempt = StellarStory.story(
  "stops at the fee cap when the fee bump would cost more, and the queued transaction lands as it is",
  { requires: ["HoldInQueue", "ReplaceByFee"] },
  Effect.gen(function*() {
    // The fee bump offers 12 000 stroops. The cap is 9.99 times the first attempt: 10 989 stroops for the 1 100 of
    // a transaction, and 11 988 for the 1 200 a fee payer offers
    const { given, then, when } = yield* StellarStory.make({ policy: { feeCapPercent: 999 } })
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.theHooksAreToldItIsStuck("payment-1", "FeeCapReached")
    yield* then.noReplacementWasSigned("payment-1")
    yield* then.theValidatorQueuesIt("payment-1")
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Stuck", "Confirmed"])
  })
)

export const reportsTheQueuedAttemptThatLandsAfterACancel = StellarStory.story(
  "cancels while the validator queues the attempt: no transaction takes its place, it lands, and the outcome names it",
  { requires: ["HoldInQueue", "LeaseLane"] },
  Effect.gen(function*() {
    const steps = yield* StellarStory.make()
    const { given, then, when } = steps
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* then.theValidatorQueuesIt("payment-1")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* then.noFillerWasSigned("payment-1")
    yield* then.theValidatorQueuesIt("payment-1")
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
    yield* theNextTransactionLands(steps, "payment-2")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
  })
)

export const stories: ReadonlyArray<StellarStory.StellarStory> = [
  replacesAQueuedTransactionByAFeeBump,
  raisesAgainAfterAFeeBumpTheNodeRefuses,
  offersTheFeeTheNodeAskedFor,
  keepsASecondTransactionOfTheAccountFromTheNode,
  treatsADuplicateOfAQueuedTransactionAsSuccess,
  sendsAFeeBumpForATransactionTheValidatorDropped,
  signsAgainWhenADroppedTransactionIsSentAgainInVain,
  stopsAtTheFeeCapWhileTheValidatorQueuesTheAttempt,
  reportsTheQueuedAttemptThatLandsAfterACancel
]
