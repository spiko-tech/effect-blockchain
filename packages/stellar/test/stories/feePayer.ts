// Stories of a submission with a `feePayer`: an account other than the source of the transaction signs and pays a fee
// bump around every attempt, the first one included
// ([CAP-0015](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0015.md)). The account of the session
// holds its minimum balance and pays nothing, and the sequence number of the fee payer never moves: several accounts
// share one fee payer in a ledger.
import * as Effect from "effect/Effect"
import * as StellarStory from "./StellarStory.ts"

// A first attempt offers 100 stroops for each of its 11 payments and for the fee bump itself, which counts as one more
// operation. A ledger with room charges that base fee, whatever the fee bump offers
const FIRST_ATTEMPT = BigInt(1_200)
const CHARGED = BigInt(1_200)

// What takes the place of a fee bump a validator queues: a fee bump of the same transaction, of 10 times its fee
const REPLACEMENT = BigInt(12_000)

export const paysTheFirstAttemptFromTheFeePayer = StellarStory.story(
  "wraps the first attempt in a fee bump the fee payer pays, and the account that holds no XLM to spare pays nothing",
  { requires: ["FeePayer"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.anAccountThatCannotPayAFee()
    yield* given.theBalancesTheNodeStores()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* then.theFeePayerPaysTheAttempt("payment-1", 1, FIRST_ATTEMPT)
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theFeeBumpIsFoundUnderBothHashes("payment-1")
    yield* then.theAccountMovedPast("payment-1")
    yield* then.theFeePayerAlonePaid(CHARGED)
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const replacesAQueuedFeeBumpByAFeeBumpOfTheFeePayer = StellarStory.story(
  "replaces a fee bump the ledgers leave out by a fee bump of 10 times its fee, which the fee payer pays as well",
  { requires: ["HoldInQueue", "ReplaceByFee", "FeePayer"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make()
    yield* given.theBalancesTheNodeStores()
    yield* given.ledgersWithoutRoomForItsTransactions()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itIsLeftOutOfTheLedger("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    // both attempts wrap the same transaction, which the account signed once
    yield* then.theFeeBumpOffers("payment-1", 2, REPLACEMENT)
    yield* then.theFeePayerPaysTheAttempt("payment-1", 2, REPLACEMENT)
    // the validator holds the second fee bump, and would take the first one back only for 10 times that fee
    yield* then.theValidatorQueuesIt("payment-1")
    yield* then.theNodeAnswersToTheAttempt("payment-1", 1, {
      status: "ERROR",
      code: "txInsufficientFee",
      feeCharged: BigInt(120_000)
    })
    yield* when.theLedgersHaveRoomAgain()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theFeeBumpIsFoundUnderBothHashes("payment-1")
    yield* then.theAccountMovedPast("payment-1")
    yield* then.theFeePayerAlonePaid(CHARGED)
    // the node bans the hash of the envelope it applied, and refuses the other one for its sequence number
    yield* then.theNodeAnswersToTheAttempt("payment-1", 2, { status: "TRY_AGAIN_LATER" })
    yield* then.theNodeAnswersToTheAttempt("payment-1", 1, {
      status: "ERROR",
      code: "txFeeBumpInnerFailed",
      feeCharged: FIRST_ATTEMPT
    })
    yield* then.theAdapterReadsTheAttemptAsSent("payment-1", 2)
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

// A validator refuses a fee bump whose fee source cannot pay it, and a ledger that funds the fee source makes the
// same envelope valid
// ([`FeeBumpTransactionFrame::commonValid`](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/FeeBumpTransactionFrame.cpp#L490-L503)).
export const keepsAnAttemptTheFeePayerCannotPayYet = StellarStory.story(
  "keeps an attempt the node refuses for the balance of the fee payer, and it lands once the fee payer is funded",
  { requires: ["FeePayer"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* StellarStory.make({ policy: { rebroadcastAfter: "1 second" } })
    yield* given.aFeePayerWithoutBalance()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.theNodeRefusesItsBroadcast("payment-1", 1, { _tag: "InsufficientFunds" })
    yield* then.theNodeAnswersToTheAttempt("payment-1", 1, {
      status: "ERROR",
      code: "txInsufficientBalance",
      feeCharged: FIRST_ATTEMPT
    })
    yield* when.theFeePayerIsFunded()
    yield* then.itIsSentAgainAfterRebroadcastAfter("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

// A validator queues one transaction per source account, and the fee source of a fee bump is no source account: it
// only has to hold the fees of all the fee bumps it pays in the queue
// ([`TransactionQueue::canAdd`](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L475-L496)).
// Both envelopes reach the node right after a ledger, a second before the next one, which takes both.
export const sharesAFeePayerBetweenTwoAccountsInALedger = StellarStory.story(
  "pays the transactions of two accounts from one fee payer in the same ledger, without a sequence number of its own",
  { requires: ["WithholdBroadcast", "FeePayer"] },
  Effect.gen(function*() {
    const first = yield* StellarStory.make()
    const second = yield* StellarStory.make({ feePayer: first.feePayer })
    yield* first.given.theBalancesTheNodeStores()
    yield* second.given.theBalancesTheNodeStores()
    yield* first.given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* second.given.aTransactionThatNeverReachesTheNode("payment-2")
    yield* first.then.theFeePayerPaysTheAttempt("payment-1", 1, FIRST_ATTEMPT)
    yield* second.then.theFeePayerPaysTheAttempt("payment-2", 1, FIRST_ATTEMPT)
    yield* first.when.aBlockIsProduced()
    yield* first.when.theWithheldBroadcastsReachTheNode("payment-1")
    yield* second.when.theWithheldBroadcastsReachTheNode("payment-2")
    yield* first.then.theOriginalIsMined("payment-1")
    yield* second.then.theOriginalIsMined("payment-2")
    yield* second.then.itEnteredTheLedgerOf("payment-2", "payment-1 of the other account", first.ledgerOf("payment-1"))
    yield* first.then.theAccountMovedPast("payment-1")
    yield* second.then.theAccountMovedPast("payment-2")
    // one fee payer, charged for both: each session reads the same account
    yield* first.then.theFeePayerAlonePaid(CHARGED * BigInt(2))
    yield* second.then.theFeePayerAlonePaid(CHARGED * BigInt(2))
  })
)

export const stories: ReadonlyArray<StellarStory.StellarStory> = [
  paysTheFirstAttemptFromTheFeePayer,
  replacesAQueuedFeeBumpByAFeeBumpOfTheFeePayer,
  keepsAnAttemptTheFeePayerCannotPayYet,
  sharesAFeePayerBetweenTwoAccountsInALedger
]
