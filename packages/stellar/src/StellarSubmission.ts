/**
 * The `Submission` of Stellar over {@link StellarRelayer.StellarRelayer}: the operations of one transaction, signed by
 * one account at a sequence number of its `Lease` lane, replaced by fee bumps and signed again after an expiry. Its
 * fees are paid by that account, or by a `feePayer` from the first attempt on. The steps and the observations are in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission).
 *
 * @example
 * ```ts
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import type { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
 * import type * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
 * import type * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
 * import type { StellarSigner } from "@effect-blockchain/stellar/StellarSigner"
 * import * as StellarSubmission from "@effect-blockchain/stellar/StellarSubmission"
 * import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
 * import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
 * import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
 * import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
 * import { Asset, Operation } from "@stellar/stellar-sdk"
 * import * as Effect from "effect/Effect"
 * import * as Layer from "effect/Layer"
 * import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
 *
 * declare const signer: StellarSigner
 * declare const destination: StellarAccountAddress
 * // `StellarRelayer.layer()` provided with `Layer.provideMerge` over `StellarRpc.layer(...)`
 * declare const ChainLive: Layer.Layer<StellarRelayer.StellarRelayer | StellarRpc.StellarRpc>
 *
 * const program = Effect.gen(function*() {
 *   // a replacement pays at most 0.1 XLM in total
 *   const policy = yield* Submission.makePolicy({ feeCap: BigInt(1_000_000) })
 *   const payments = TransactionWorkflow.make({
 *     name: "StellarPayments",
 *     submission: StellarSubmission.make({ network: "Stellar", signer }),
 *     policy,
 *     isFinal: StellarSubmission.isFinal
 *   })
 *   const payment = StellarXdr.fromOperation(Operation.payment({ destination, asset: Asset.native(), amount: "1" }))
 *   // production replaces the engine with `ClusterWorkflowEngine.layer` over SQL storage
 *   const PaymentsLive = payments.layer.pipe(
 *     Layer.provideMerge(WorkflowEngine.layerMemory),
 *     Layer.provide([Sequencer.layerMemory, TransactionHooks.layerNoop, ChainLive])
 *   )
 *   // succeeds with the outcome once the transaction is final
 *   return yield* payments.workflow.execute({ key: "payment-42", payload: { operations: [payment] } }).pipe(
 *     Effect.provide(PaymentsLive)
 *   )
 * })
 * ```
 *
 * @since 0.15.0
 */
import * as Options from "@effect-blockchain/core/Options"
import * as Submission from "@effect-blockchain/core/Submission"
import { TransactionBuilder, xdr } from "@stellar/stellar-sdk"
import * as Arr from "effect/Array"
import * as BigInt_ from "effect/BigInt"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { StellarAccountAddress } from "./StellarAddress.ts"
import * as StellarNetwork from "./StellarNetwork.ts"
import * as StellarRelayer from "./StellarRelayer.ts"
import * as StellarRpc from "./StellarRpc.ts"
import { type StellarSigner, StellarSignerError } from "./StellarSigner.ts"
import { StellarTransactionHash } from "./StellarTransactionHash.ts"
import * as StellarXdr from "./StellarXdr.ts"

/**
 * What to send: the operations of one transaction as base64 `Operation` XDR, at most 100 classic operations or one
 * Soroban invocation, as `StellarRelayer.sign` takes them. The signing account is not part of it: it is the `signer`
 * of {@link make}.
 *
 * @since 0.16.0
 * @category schemas
 */
export const StellarSubmissionPayload = Schema.Struct({
  operations: Schema.NonEmptyArray(StellarXdr.StellarOperationXdr)
})

/**
 * @since 0.16.0
 * @category models
 */
export type StellarSubmissionPayload = typeof StellarSubmissionPayload.Type

/**
 * What `prepare` estimated: the `fees` of `StellarRelayer.estimateFees`, which every `sign` of the submission reuses.
 * For a Soroban invocation, `fees.soroban` holds the simulated transaction data and the authorization entries,
 * unsigned.
 *
 * @since 0.15.0
 * @category schemas
 */
export const StellarSubmissionPrepared = Schema.Struct({
  fees: Schema.Struct({
    fee: Schema.BigInt,
    soroban: Schema.optional(Schema.Struct({
      transactionData: Schema.String,
      resourceFee: Schema.BigInt,
      auth: Schema.Array(Schema.String)
    }))
  })
})

/**
 * @since 0.15.0
 * @category models
 */
export type StellarSubmissionPrepared = typeof StellarSubmissionPrepared.Type

/**
 * One signed attempt: a `StellarSignedTransaction` with the `fee` it offers and, for a fee bump, the hash `inner` of
 * the transaction it wraps. That transaction is an earlier attempt, or the one `sign` wrapped for a `feePayer`, which
 * is no attempt. `hash` is the hash of the envelope `signed`: of the fee bump when the attempt is one. `fee` is the
 * most the attempt can pay in total, in stroops: the fee of its envelope, which covers the inclusion fee of every
 * operation and the Soroban resource fee. Every attempt of a submission has the same `sequence`, and a fee bump has
 * the `maxLedger` of the transaction it wraps.
 *
 * @since 0.15.0
 * @category schemas
 */
export const StellarSubmissionAttempt = Schema.Struct({
  hash: StellarTransactionHash,
  signed: StellarXdr.StellarTransactionEnvelopeXdr,
  sequence: Schema.BigInt,
  maxLedger: Schema.BigInt,
  fee: Schema.BigInt,
  inner: Schema.optional(StellarTransactionHash)
})

/**
 * @since 0.15.0
 * @category models
 */
export type StellarSubmissionAttempt = typeof StellarSubmissionAttempt.Type

/**
 * Why an attempt failed in a ledger: the `StellarTransactionFailure` of the relayer, `undefined` when the result XDR
 * cannot be decoded.
 *
 * @since 0.15.0
 * @category schemas
 */
export const StellarSubmissionFailure = Schema.UndefinedOr(Schema.Struct({
  code: Schema.UndefinedOr(StellarRelayer.StellarTransactionResultCode),
  operations: Schema.Array(Schema.UndefinedOr(StellarRelayer.StellarOperationResultCode))
}))

/**
 * @since 0.15.0
 * @category models
 */
export type StellarSubmissionFailure = typeof StellarSubmissionFailure.Type

/**
 * Where the attempts of one submission stand together: see {@link make} for how each observation is decided.
 *
 * @since 0.15.0
 * @category schemas
 */
export const StellarSubmissionObservation: Schema.Codec<
  Submission.Observation<StellarTransactionHash, StellarSubmissionFailure>,
  unknown
> = Submission.Observation({ hash: StellarTransactionHash, reason: StellarSubmissionFailure })

/**
 * @since 0.15.0
 * @category models
 */
export type StellarSubmissionObservation = typeof StellarSubmissionObservation.Type

/**
 * The errors of the steps: those of the relayer. {@link isFinal} tells which ones end a step.
 *
 * @since 0.15.0
 * @category schemas
 */
export const StellarSubmissionError = Schema.Union([
  StellarRpc.StellarRpcError,
  StellarSignerError,
  StellarRelayer.StellarSimulationError,
  StellarRelayer.StellarBroadcastError
])

/**
 * @since 0.15.0
 * @category models
 */
export type StellarSubmissionError = typeof StellarSubmissionError.Type

/**
 * The `Submission` of one signing account on Stellar, as {@link make} builds it.
 *
 * @since 0.15.0
 * @category models
 */
export interface StellarSubmission extends
  Submission.Submission<
    StellarSubmissionPayload,
    StellarSubmissionPrepared,
    StellarSubmissionAttempt,
    StellarTransactionHash,
    StellarSubmissionFailure,
    StellarSubmissionError,
    StellarRelayer.StellarRelayer | StellarRpc.StellarRpc
  >
{}

/**
 * The options of {@link make}.
 *
 * @since 0.15.0
 * @category models
 */
export interface StellarSubmissionOptions {
  /** The network of the provided `StellarRpc`, which names the lane. */
  readonly network: StellarNetwork.StellarNetworkInput
  /**
   * Signs every transaction. Without `feePayer`, it also signs and pays every fee bump. Without `channel`, its
   * sequence number is used and, without `feePayer`, it pays the fee of the transactions.
   */
  readonly signer: StellarSigner
  /**
   * The channel account of `StellarRelayer.sign`: the transactions use its sequence number and, without `feePayer`,
   * it pays their fee.
   */
  readonly channel?: StellarSigner | undefined
  /**
   * The account that pays every fee, the fee source of
   * [CAP-0015](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0015.md): `sign` wraps each
   * transaction in a fee bump this account signs and pays, and `replace` signs its fee bumps with it. `signer` and
   * `channel` then pay nothing and need no balance above their reserve. No sequence number of the fee payer is used,
   * so one fee payer serves several submissions at once: see **Fee payer** in {@link make}. By default `sign` signs no
   * fee bump, and `signer` pays the ones of `replace`.
   *
   * @since 0.17.0
   */
  readonly feePayer?: StellarSigner | undefined
  /** The cosigners of `StellarRelayer.sign`. */
  readonly cosigners?: ReadonlyArray<StellarSigner> | undefined
  /**
   * What `sign` adds to the latest ledger for the `maxLedger` of an attempt, an integer of at least 2. The bound is
   * exclusive (`isTooLate` in
   * https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/TransactionFrame.cpp), so an attempt can
   * enter the `validity - 1` ledgers after the latest one. By default the `validity` of the relayer layer, 60.
   */
  readonly validity?: number | undefined
}

const MakeOptions = Schema.Struct({
  validity: Schema.optional(Options.PositiveInt.check(Schema.isGreaterThanOrEqualTo(2)))
})

// `MAX_OPS_PER_TX` in https://github.com/stellar/stellar-core/blob/v30.0.0/src/protocol-curr/xdr/Stellar-transaction.x
const MAX_OPERATIONS = 100

/**
 * The key of the lane of the account `address` on `network`, as the `lane` of a {@link StellarSubmission} names it
 * and as `Sequencer.allocations` takes it.
 *
 * @example
 * import { NULL_ADDRESS } from "@effect-blockchain/stellar/StellarAddress"
 * import * as StellarSubmission from "@effect-blockchain/stellar/StellarSubmission"
 *
 * // "stellar:Stellar:GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
 * const key = StellarSubmission.laneKey("Stellar", NULL_ADDRESS)
 *
 * @since 0.15.0
 * @category lanes
 */
export const laneKey = (network: StellarNetwork.StellarNetworkInput, address: StellarAccountAddress): string =>
  `stellar:${StellarNetwork.make(network).name}:${address}`

const toSignerError = (cause: unknown) => new StellarSignerError({ cause })

const ceilDiv = (dividend: bigint, divisor: bigint) => (dividend + divisor - BigInt(1)) / divisor

// What a validator compares when a fee bump replaces `signed` in its queue (`canReplaceByFee`), and the transaction
// envelope a fee bump wraps. `operations` counts a fee bump as one more operation, as stellar-core does.
const envelopeOf = (signed: StellarXdr.StellarTransactionEnvelopeXdr) =>
  Effect.try({
    try: () => {
      const envelope = xdr.TransactionEnvelope.fromXdr(signed, "base64")
      const bumped = envelope.type === "envelopeTypeTxFeeBump"
      const inner = bumped ? envelope.feeBump.tx.innerTx : envelope
      if (inner.type !== "envelopeTypeTx") throw new Error(`unsupported envelope ${inner.type}`)
      const transaction = inner.v1.tx
      const count = BigInt(transaction.operations.length)
      return {
        fee: BigInt(bumped ? envelope.feeBump.tx.fee : transaction.fee),
        resourceFee: transaction.ext.type === "sorobanData" ? transaction.ext.sorobanData.resourceFee : BigInt(0),
        operations: bumped ? count + BigInt(1) : count,
        bumped,
        // `@stellar/stellar-sdk` writes valid XDR
        inner: bumped
          ? StellarXdr.StellarTransactionEnvelopeXdr.make(
            xdr.TransactionEnvelope.envelopeTypeTx(inner.v1).toXdr("base64"),
            { disableChecks: true }
          )
          : signed,
        innerOperations: count
      }
    },
    catch: toSignerError
  })

// the answers `make` keeps: more than the attempts of one submission
const MAX_ANSWERS = 256

// a node refused the broadcast of an attempt: `feeCharged` is the fee it asked for with `txInsufficientFee`
// `taken` is whether a node had taken the attempt before
interface Refusal {
  readonly feeCharged: bigint | undefined
  readonly taken: boolean
}

const FINAL_BROADCAST_CODES: ReadonlySet<StellarRelayer.StellarTransactionResultCode | undefined> = new Set(
  ["txMalformed", "txMissingOperation"] as const
)

// The codes `doCheckValid` of an operation gives from the operation and the source of its transaction alone, in
// stellar-core v30.0.0 (https://github.com/stellar/stellar-core/tree/v30.0.0/src/transactions). The protocol versions
// these checks name are 19 at most, below the first one with Soroban, so a network this package serves cannot cross
// them. The table of `isFinal` cites the lines.
// dprint-ignore
const FINAL_OPERATION_CODES: ReadonlySet<StellarRelayer.StellarOperationResultCode | undefined> = new Set([
  "createAccountMalformed", "paymentMalformed", "pathPaymentStrictReceiveMalformed", "pathPaymentStrictSendMalformed",
  "setOptionsBadFlags", "setOptionsThresholdOutOfRange", "setOptionsBadSigner", "setOptionsInvalidHomeDomain",
  "changeTrustMalformed", "allowTrustMalformed", "accountMergeMalformed", "manageDataInvalidName",
  "bumpSequenceBadSeq", "createClaimableBalanceMalformed", "beginSponsoringFutureReservesMalformed",
  "revokeSponsorshipMalformed", "clawbackMalformed", "liquidityPoolDepositMalformed",
  "liquidityPoolWithdrawMalformed", "restoreFootprintMalformed"
] as const)

/**
 * Whether `error` proves that `step` can never succeed for this submission, for the `isFinal` of
 * `TransactionWorkflow.make`. An error that is not listed is retried.
 *
 * | step | final errors | then |
 * |---|---|---|
 * | `prepare` | `StellarSimulationError` (the invocation fails, needs a restore, or an entry no signer covers) and `StellarSignerError` (an operation `sign` cannot take) | `Rejected`, nothing signed |
 * | `sequence` | `StellarSignerError`: the account whose sequence number is used does not exist | `Abandoned`, nothing signed |
 * | `sign` | `StellarSimulationError` | `Abandoned`, the lane is released |
 * | `broadcast` | `Refused` with `txMalformed` or `txMissingOperation`, or with `txFailed` and an operation code of the table below | `Abandoned`, the lane is released |
 * | `observe` | none | |
 *
 * A `StellarRpcError` is never final, and neither is a `StellarSignerError` of `sign`, which a custody API that is
 * down also gives. The two final transaction codes of `broadcast` depend on the envelope alone on a network with
 * Soroban, so every validator refuses it. Every other transaction code depends on what the answering node knows, and
 * another node may hold the transaction: `txSorobanInvalid` (checked against the resource limits of the last closed
 * ledger), `txNotSupported` (checked against its protocol version), `TryAgainLater`, `InvalidNonce` (`txBadSeq` is
 * also what a node behind the account's last transaction answers, and what it answers for a transaction it has in a
 * ledger), `InsufficientFunds`, `txBadAuth`, `txInsufficientFee` and `txTooLate` (checked before the sequence number,
 * so also answered for a transaction that is in a ledger). After such an error the attempt stays observed: the
 * execution ends with `Confirmed`, with `SequenceTaken`, or signs again once the attempt is `Expired`.
 *
 * **Operation codes of a refused broadcast**
 *
 * A validator checks each operation when it receives the transaction and answers `txFailed` with the code of the
 * first one it refuses (`TransactionFrame::checkValid`,
 * [TransactionFrame.cpp#L1886-L1902](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/TransactionFrame.cpp#L1886-L1902)).
 * The check of an operation is `OperationFrame::checkValid`
 * ([OperationFrame.cpp#L283-L363](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/OperationFrame.cpp#L283-L363)),
 * which ends with the `doCheckValid` of its type. A code is final when every check that gives it reads the envelope
 * alone: the same bytes are refused by every validator, at every ledger. The lines are those of `doCheckValid` in
 * `src/transactions` of stellar-core v30.0.0.
 *
 * | operation code | final | read by the check |
 * |---|---|---|
 * | `createAccountMalformed` | yes | the starting balance and the destination, `CreateAccountOpFrame.cpp#L175-L193` |
 * | `paymentMalformed` | yes | the amount and the asset, `PaymentOpFrame.cpp#L139-L152` |
 * | `pathPaymentStrictReceiveMalformed`, `pathPaymentStrictSendMalformed` | yes | the amounts, the assets and the path, `PathPaymentStrictReceiveOpFrame.cpp#L156-L179`, `PathPaymentStrictSendOpFrame.cpp#L149-L172` |
 * | `setOptionsBadFlags`, `setOptionsThresholdOutOfRange`, `setOptionsBadSigner`, `setOptionsInvalidHomeDomain` | yes | the flags, the weights, the signer and the home domain, `SetOptionsOpFrame.cpp#L231-L328` |
 * | `changeTrustMalformed` | yes | the limit and the asset, `ChangeTrustOpFrame.cpp#L312-L342` |
 * | `allowTrustMalformed` | yes | the asset, the trustor and the authorization, at most 2, `AllowTrustOpFrame.cpp#L156-L191` |
 * | `accountMergeMalformed` | yes | the destination, `MergeOpFrame.cpp#L278-L287` |
 * | `manageDataInvalidName` | yes | the name, `ManageDataOpFrame.cpp#L105-L122` |
 * | `bumpSequenceBadSeq` | yes | a negative `bumpTo`, `BumpSequenceOpFrame.cpp#L72-L81` |
 * | `createClaimableBalanceMalformed` | yes | the asset, the amount and the claimants, `CreateClaimableBalanceOpFrame.cpp#L264-L298` |
 * | `beginSponsoringFutureReservesMalformed` | yes | the sponsored account, `BeginSponsoringFutureReservesOpFrame.cpp#L106-L115` |
 * | `revokeSponsorshipMalformed` | yes | the ledger key, `RevokeSponsorshipOpFrame.cpp#L403-L456` |
 * | `clawbackMalformed` | yes | the asset, the amount and the holder, `ClawbackOpFrame.cpp#L64-L98` |
 * | `liquidityPoolDepositMalformed`, `liquidityPoolWithdrawMalformed` | yes | the amounts and the prices, `LiquidityPoolDepositOpFrame.cpp#L377-L414`, `LiquidityPoolWithdrawOpFrame.cpp#L165-L176` |
 * | `restoreFootprintMalformed` | yes | the footprint of the transaction, `RestoreFootprintOpFrame.cpp#L431-L460` |
 * | `manageSellOfferMalformed`, `manageBuyOfferMalformed` | no | the protocol version: below 29 a validator also refuses an offer that can clear for nothing, `ManageOfferOpFrameBase.cpp#L647-L665` |
 * | `setOptionsUnknownFlag`, `setTrustLineFlagsMalformed` | no | the flags the protocol version defines, which grew at protocols 13 and 17, `TransactionUtils.cpp#L1243-L1302` |
 * | `manageDataNotSupportedYet` | no | the protocol version, `ManageDataOpFrame.cpp#L108-L112` |
 * | `extendFootprintTtlMalformed`, `invokeHostFunctionMalformed` | no | the Soroban settings of the network, `maxEntryTTL` and `maxContractSizeBytes`, `ExtendFootprintTTLOpFrame.cpp#L356-L369`, `InvokeHostFunctionOpFrame.cpp#L1448-L1457` |
 * | `opNotSupported` | no | the protocol version, `OperationFrame.cpp#L295-L300` |
 * | `opBadAuth`, `opNoAccount` | no | the signers and the existence of the source account of the operation, `OperationFrame.cpp#L304-L331` |
 * | every other code | no | the state of the ledger: `doCheckValid` gives none of them, so a node that answers one has read more than the envelope |
 *
 * A code that is not final leaves the attempt observed, as a transaction code does: an upgrade of the protocol or of
 * the Soroban settings, or a ledger that creates the account, lets a validator take the same envelope before its
 * `maxLedger`. The inner transaction of a fee bump is read the same way: `txFeeBumpInnerFailed` is read as the
 * result of the transaction it wraps, and the `Refused` reason then has `inner: true`.
 *
 * **Codes of a refused fee bump**
 *
 * A validator checks the envelope of a fee bump before the transaction it wraps
 * (`FeeBumpTransactionFrame::checkValidImpl`,
 * [FeeBumpTransactionFrame.cpp#L287-L350](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/FeeBumpTransactionFrame.cpp#L287-L350)),
 * and its queue then checks the balance of the fee source
 * ([TransactionQueue.cpp#L475-L496](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L475-L496)).
 * These codes are about the fee source, the `feePayer` of {@link make} or the `signer` of a replacement, and come
 * without `inner`. The lines are those of `FeeBumpTransactionFrame.cpp` in stellar-core v30.0.0.
 *
 * | code of the fee bump | final | read by the check |
 * |---|---|---|
 * | `InsufficientFunds` (`txInsufficientBalance`) | no | the balance of the fee source above its reserve, against the fee of the fee bump (`#L490-L503`) and against the fees of every transaction it pays in the queue of the validator: a payment to the fee source, or a ledger that takes those transactions, lets the same envelope in |
 * | `txNoAccount` | no | the existence of the fee source (`#L455-L461`): a ledger that creates it lets the same envelope in |
 * | `txBadAuth`, `txBadAuthExtra` | no | the signers and the thresholds of the fee source (`#L477-L488`, `#L338-L342`), which a ledger changes |
 * | `txInsufficientFee` | no | the base fee of the last closed ledger (`#L401-L408`), the fee of the wrapped transaction (`#L409-L437`) and, in the queue, the transaction a validator holds (`canReplaceByFee`): `replace` offers the `feeCharged` |
 * | `txNotSupported`, `txFrozenKeyAccessed` | no | the protocol version (`#L395-L400`) and the frozen keys of the network (`#L321-L336`) |
 * | `txMalformed` | yes | the envelope alone: a fee that is negative (`#L296-L300`) |
 * | `txFeeBumpInnerFailed` | as the wrapped transaction | its code and its operation codes, read with `inner: true` |
 *
 * The transaction a fee bump wraps is checked without its fee
 * ([TransactionFrame.cpp#L1460-L1471](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/TransactionFrame.cpp#L1460-L1471),
 * [#L1692-L1708](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/TransactionFrame.cpp#L1692-L1708)),
 * so it never gives `txInsufficientBalance`, and its `txNoAccount` is the account whose sequence number is used.
 * Neither is final.
 *
 * @since 0.15.0
 * @category errors
 */
export const isFinal = (error: StellarSubmissionError, step: Submission.Step): boolean => {
  switch (error._tag) {
    case "StellarRpcError":
      return false
    case "StellarSimulationError":
      return step === "prepare" || step === "sign"
    case "StellarSignerError":
      return step === "prepare" || step === "sequence"
    case "StellarBroadcastError": {
      if (step !== "broadcast" || error.reason._tag !== "Refused") return false
      const { code, operations } = error.reason
      return FINAL_BROADCAST_CODES.has(code) ||
        (code === "txFailed" && operations.some((operation) => FINAL_OPERATION_CODES.has(operation)))
    }
  }
}

/**
 * Builds the {@link StellarSubmission} of the account `signer`, over the provided `StellarRelayer` and `StellarRpc`.
 * One value serves one signing account, with its `channel`, its `cosigners` and its `feePayer`. A `network` that is
 * not the one of the provided `StellarRpc`, or a `validity` below 2, is a defect of `prepare`.
 *
 * **Steps**
 *
 * - `prepare` calls `StellarRelayer.estimateFees`. More than 100 operations fail first with a `StellarSignerError`,
 *   as no transaction holds them. A Soroban invocation that fails its simulation fails here. Classic
 *   operations are not simulated: one that fails does so in a ledger, as a `Failed` observation that paid its fee.
 * - `lane` is a `Lease` on the account whose sequence number the transactions use, `channel` when given and `signer`
 *   otherwise, under {@link laneKey}. Its `floor` is the sequence number of the account plus 1, read with
 *   `StellarRelayer.fetchSequence`, and fails with a `StellarSignerError` when the account does not exist. There is no
 *   `fill`: a sequence number that no transaction used leaves no gap.
 * - `sign` signs at the allocated sequence number with the fees of `prepared`, simulating nothing. It sends one
 *   request, the read of the latest ledger that `maxLedger` is counted from. After an `Expired` observation it signs
 *   the same operations again at the same sequence number with a later `maxLedger`, and signs the authorization
 *   entries of `prepared` again, as their signature covers `maxLedger`. A `maxLedger` that is not above the one of
 *   every `previous` attempt comes from a node behind the network: `sign` then fails with a `StellarSignerError`,
 *   which is retried. With `feePayer`, it then wraps the transaction in a fee bump: see **Fee payer**.
 * - `broadcast` is `StellarRelayer.broadcast`. A node that refuses a transaction for one of its operations answers
 *   at once, with the code {@link isFinal} reads.
 *
 * **Observations**
 *
 * `observe` reads `StellarRelayer.fetchTransactionStatus` for every attempt with its own `maxLedger`, the latest
 * attempt first, and folds them with `Submission.observationOf`. A node finds a transaction that entered a ledger
 * inside a fee bump under both hashes: the fee bump, which is the later attempt, is the one named. After an `Included`
 * observation given as `last`, it answers that the attempt left its ledger only when a node that holds that ledger
 * (`oldestLedger` at or below it, `latestLedger` at or above it) answers `NOT_FOUND` to `getTransaction`.
 *
 * | observation | decided when |
 * |---|---|
 * | `Confirmed`, `Failed` | an attempt is in a ledger, at or below the last confirmed ledger of the relayer |
 * | `Included` | an attempt is in a ledger above it: only with a `confirmations` above 0 |
 * | `Expired` | every attempt is unknown to a node whose latest ledger is above its `maxLedger`, and the sequence number of the account is below the one of the attempts |
 * | `SequenceTaken` | `fetchSequence` reads the sequence number as used at ledger `block`, and every attempt is unknown to a node whose latest ledger is `block` or later |
 * | `NotFound` | otherwise |
 * | `Pending` | never: Stellar RPC only knows the transactions of closed ledgers |
 *
 * A closed ledger is never reverted, so the `block` of `SequenceTaken` is the ledger the account was read at. The
 * attempts are read again after the account, each with the lower of its `maxLedger` and `block - 1`: an answer from a
 * node behind `block` then leaves the observation `NotFound`.
 *
 * **Fee payer**
 *
 * With `feePayer`, every attempt is a fee bump of
 * [CAP-0015](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0015.md) whose fee source is that
 * account. `sign` signs the transaction with `signer`, `channel` and `cosigners` as without it, then wraps it with
 * `StellarRelayer.feeBump`.
 *
 * - Hashes: the `hash` of an attempt is the hash of its fee bump envelope. It is the one stored before `broadcast`,
 *   the one `observe` reads, and the one the hooks and the outcome carry. `inner` is the hash of the transaction the
 *   fee bump wraps, which is no attempt. A node stores one transaction, which it finds under both hashes, and whose
 *   result is `txFeeBumpInnerSuccess` or `txFeeBumpInnerFailed` with the hash and the result of `inner`: the `reason`
 *   of a `Failed` observation is the one of `inner`.
 * - Fees: the transaction offers no inclusion fee, 0 stroops for classic operations and the resource fee alone for a
 *   Soroban invocation, which a validator accepts inside a fee bump only
 *   ([TransactionFrame.cpp#L1460-L1471](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/TransactionFrame.cpp#L1460-L1471)).
 *   No envelope can therefore make `signer` or `channel` pay: sent alone, the transaction is refused with
 *   `txInsufficientFee`. The fee bump offers the `fee` of `prepared` for each operation and for itself, and the
 *   resource fee: `fee * (operations + 1) + resourceFee` stroops, which is the `fee` of the attempt.
 * - Lane: the lane and the sequence number stay those of `channel` or `signer`. A validator charges the fee source
 *   and reads no sequence number of it (`FeeBumpTransactionFrame::processFeeSeqNum`,
 *   [FeeBumpTransactionFrame.cpp#L720-L752](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/FeeBumpTransactionFrame.cpp#L720-L752)).
 * - Sharing: one fee payer serves any number of submissions, of other accounts, at once. A validator queues one
 *   transaction per source account, whatever its fee source
 *   ([TransactionQueue.cpp#L335-L415](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L335-L415)).
 *   It adds up the fees of the queued transactions a fee source pays, and refuses the next one with
 *   `txInsufficientBalance` when the balance of the fee source above its reserve is below their sum
 *   ([TransactionQueue.cpp#L475-L496](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L475-L496)):
 *   keep in it the fees of the attempts in flight, each counted at its `fee`. That refusal is not final for
 *   {@link isFinal}: the workflow sends the attempt again every `rebroadcastAfter`, and a node takes it once the fee
 *   payer is funded.
 * - Replacements: `replace` signs another fee bump of the same transaction, with `feePayer`, as it does for a fee
 *   bump without one. The rule of 10 times applies from the first replacement, and a validator asks the fee payer for
 *   the difference between the two fee bumps only
 *   ([TransactionQueue.cpp#L410-L413](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L410-L413)).
 * - Another envelope: anyone who holds the transaction can wrap it in a fee bump of their own. `observe` therefore
 *   reads `inner` before it answers `SequenceTaken`. A transaction found under `inner` in an envelope that is no
 *   attempt is answered as the last attempt that wraps it: the operations ran once, and the only hash of the
 *   observation a node finds the transaction under is its `inner`.
 *
 * A payment of 1 operation prepared at 100 stroops is first sent in a fee bump of 200 stroops, 100 for each of 2
 * operations. Its replacement offers 2 000 stroops and the next one 20 000: what the replacements of the same
 * payment offer without `feePayer`, whose first attempt offers 100. A ledger charges its base fee for each operation,
 * so the fee bump that lands pays 200 stroops while the ledgers are not full.
 *
 * An execution keeps the fee payer it was started with only through the options of the process that runs it: the
 * attempts stored do not name it. A process made with another `feePayer`, or with none, signs the next attempts of a
 * stored execution with its own, around the same transaction.
 *
 * **Replacements**
 *
 * | the last attempt | `replace` |
 * |---|---|
 * | can enter the next ledger | wraps its transaction in a fee bump signed and paid by `feePayer`, or by `signer` without one, with `StellarRelayer.feeBump` and `replaces` |
 * | the latest ledger is at or above its `maxLedger`, or the sequence number of the account is used | fails with `NotReplaceableYet`: `observe` then answers `Expired`, `SequenceTaken` or the attempt that landed |
 * | the fee bump would cost more than `policy.feeCap` | fails with `FeeCapReached` |
 * | the fee bump to offer is the one a node refused last | fails with `NotReplaceableYet`: the workflow sends that attempt again every `rebroadcastAfter` |
 *
 * `broadcast` keeps what a node answered to each attempt, and `replace` starts from the last attempt that no node
 * refused, which is the one a validator may queue. The inclusion fee per operation of the fee bump is the highest of:
 *
 * - `REPLACEMENT_FEE_MULTIPLIER` (10) times the one of that attempt, which is the lowest a validator that queues it
 *   accepts, or the one of the first attempt of the transaction when a node refused every attempt;
 * - `policy.feeMultiplier` times the one of that attempt;
 * - the `feeCharged` of the last attempt, when a node refused it with `txInsufficientFee`: the fee that replaces what
 *   the validator queues, which can be a fee bump another account pays. It is kept while the node then answers
 *   `TRY_AGAIN_LATER`, as a validator bans the envelope it refused;
 * - the one of the last attempt, when a node refused it and it is a fee bump;
 * - `policy.feeMultiplier` times the one of the last attempt, and at least 1 stroop more, when it is a fee bump a
 *   node took and then refused without a `feeCharged`: the validator dropped it and bans its hash for 10 ledgers, so
 *   only another envelope can be queued.
 *
 * A refused attempt is never multiplied. `policy.feeCap` is compared with the `fee` of the new attempt: its total in
 * stroops, the Soroban resource fee included. A fee bump counts as one more operation than its transaction, so the
 * first fee bump of a payment that offered 100 stroops offers 2 000, and the next one 20 000 once a node took the
 * first. Against a queued fee bump of 3 000 stroops per operation, a node refuses the 2 000 with a `feeCharged` of
 * 60 000, which is what the next fee bump offers: 10 times the refused one, 20 000, would be refused again. A fee
 * bump lands only with the transaction it wraps, whose sequence number every attempt shares, so at most one attempt
 * enters a ledger.
 *
 * The answers are kept in memory by the value `make` returns, for the sequence number in flight. A process that did
 * not send the broadcast, as after a restart, knows none of them: `replace` then multiplies the last attempt by 10,
 * as if a validator queued it, which a node takes whenever it queues an attempt of the submission.
 *
 * @since 0.15.0
 * @category constructors
 */
export const make = (options: StellarSubmissionOptions): StellarSubmission => {
  const { channel, cosigners, feePayer, signer } = options
  const network = StellarNetwork.make(options.network)
  const address = (channel ?? signer).address

  // a wrong option is a bad deploy: the execution waits for the corrected one
  const checked = Effect.gen(function*() {
    yield* Effect.orDie(Options.validate(MakeOptions, options))
    const provided = (yield* StellarRpc.StellarRpc).network
    if (provided.name !== network.name || provided.passphrase !== network.passphrase) {
      return yield* Effect.die(
        new Error(`StellarSubmission is made for ${network.name} and the provided StellarRpc serves ${provided.name}`)
      )
    }
  })

  const account = Effect.gen(function*() {
    return yield* (yield* StellarRelayer.StellarRelayer).fetchSequence({ address })
  })

  // What a node last answered to the broadcast of each attempt of the submission in flight, by hash: `undefined` when
  // it took the attempt, and its refusal otherwise. The account signs one submission at a time, so the answers of
  // another sequence number are dropped. They live in this process only: see **Replacements** in `make`.
  const answers = new Map<StellarTransactionHash, Refusal | undefined>()
  let answered: bigint | undefined
  const record = (attempt: StellarSubmissionAttempt, refusal: Refusal | undefined) => {
    // a sequence number that was given back serves the next submission, whose answers add up: all go at the limit
    if (answered !== attempt.sequence || answers.size >= MAX_ANSWERS) answers.clear()
    answered = attempt.sequence
    answers.set(attempt.hash, refusal)
  }
  const forget = (attempt: StellarSubmissionAttempt) => {
    if (answered === attempt.sequence) answers.delete(attempt.hash)
  }
  const refusalOf = (attempt: StellarSubmissionAttempt) =>
    answered === attempt.sequence ? answers.get(attempt.hash) : undefined

  const attemptOf = Effect.fnUntraced(
    function*(signed: StellarRelayer.StellarSignedTransaction, inner: StellarTransactionHash | undefined) {
      const { fee } = yield* envelopeOf(signed.signed)
      return {
        hash: signed.hash,
        signed: signed.signed,
        sequence: signed.sequence,
        maxLedger: signed.maxLedger,
        fee,
        ...(inner === undefined ? {} : { inner })
      }
    }
  )

  // the hash of an envelope a node stores, `undefined` when it cannot be read
  const hashOf = (envelope: string) => {
    try {
      return StellarTransactionHash.make(
        `0x${Buffer.from(TransactionBuilder.fromXdr(envelope, network.passphrase).hash()).toString("hex")}`
      )
    } catch {
      return undefined
    }
  }

  // The transactions the attempts wrap that are no attempt themselves, the latest first: the ones `sign` wrapped for a
  // fee payer. A node finds such a transaction under its own hash in whatever envelope carried it into a ledger
  const wrappedBy = (attempts: Arr.NonEmptyReadonlyArray<StellarSubmissionAttempt>) =>
    Arr.dedupeWith(
      Arr.reverse(attempts).flatMap(({ inner, maxLedger }) =>
        inner === undefined || attempts.some((attempt) => attempt.hash === inner) ? [] : [{ hash: inner, maxLedger }]
      ),
      (a, b) => a.hash === b.hash
    )

  // where the attempts stand, as the statuses, the account and the ledger of each answering node give it
  const settle = Effect.fnUntraced(function*(
    attempts: Arr.NonEmptyReadonlyArray<StellarSubmissionAttempt>,
    sequence: bigint | undefined
  ): Effect.fn.Return<
    StellarSubmissionObservation,
    StellarSubmissionError,
    StellarRelayer.StellarRelayer | StellarRpc.StellarRpc
  > {
    const relayer = yield* StellarRelayer.StellarRelayer
    // the latest attempt first: a node also finds, under its own hash, the transaction a fee bump carried
    const latestFirst: ReadonlyArray<Pick<StellarSubmissionAttempt, "hash" | "maxLedger">> = Arr.reverse(attempts)
    const read = (transactions: typeof latestFirst, before?: bigint) =>
      Effect.map(
        Effect.forEach(
          transactions,
          ({ hash, maxLedger }) =>
            Effect.map(
              relayer.fetchTransactionStatus({
                hash,
                maxLedger: before === undefined ? maxLedger : BigInt_.min(maxLedger, before)
              }),
              (status) => ({ hash, status })
            ),
          { concurrency: "unbounded" }
        ),
        Submission.observationOf
      )
    const observation = yield* read(latestFirst)
    if ("hash" in observation || sequence === undefined) return observation
    // Found under the hash of the transaction alone. The envelope the node stores tells which attempt carried it,
    // and names none when another account wrapped the transaction, or when it entered the ledger alone
    const carried = Effect.fnUntraced(function*(found: Extract<StellarSubmissionObservation, { hash: unknown }>) {
      const stored = yield* (yield* StellarRpc.StellarRpc).getTransaction({ hash: found.hash })
      if (stored.status === "NOT_FOUND") return { _tag: "NotFound" as const }
      const envelope = hashOf(stored.envelopeXdr)
      const carrier = attempts.find((attempt) => attempt.hash === envelope) ??
        Option.getOrUndefined(Arr.findLast(attempts, (attempt) => attempt.inner === found.hash))
      return carrier === undefined ? { _tag: "NotFound" as const } : { ...found, hash: carrier.hash }
    })
    const { ledger, sequence: used } = yield* account
    const wrapped = wrappedBy(attempts)
    if (used === undefined) {
      // The account is gone and has no sequence number to compare. The transaction a fee payer wraps may have merged
      // it away in an envelope that is no attempt, which only its own hash finds
      const merged = wrapped.length === 0 ? observation : yield* read(wrapped)
      return "hash" in merged ? yield* carried(merged) : observation
    }
    if (used < sequence) return observation
    const taken = { _tag: "SequenceTaken" as const, block: ledger }
    // an expired attempt is in no ledger, whatever the ledger it was read at
    if (observation._tag === "Expired" && wrapped.length === 0) return taken
    // `Expired` below `ledger` is `NotFound` at `ledger` or later: an attempt that used the sequence number itself
    // is found, and a node behind `ledger` proves nothing. The transaction a fee payer wraps may have used it in an
    // envelope that is no attempt, which only its own hash finds
    const after = yield* read(
      observation._tag === "Expired" ? wrapped : [...latestFirst, ...wrapped],
      ledger - BigInt(1)
    )
    if (after._tag === "Expired") return taken
    // the sequence number is used: no attempt can be signed again, whatever the first read answered
    if (!("hash" in after)) return { _tag: "NotFound" }
    if (attempts.some((attempt) => attempt.hash === after.hash)) return after
    return yield* carried(after)
  })

  // Whether a node that closed the ledger of `included`, and still retains it, no longer knows its attempt. The
  // answer carries the ledgers of the node that gave it: a node behind that ledger, or one that dropped it, proves
  // nothing. The transaction a fee payer wraps is read under its own hash, which finds it in any envelope
  const leftLedger = (attempts: Arr.NonEmptyReadonlyArray<StellarSubmissionAttempt>) =>
  (
    included: { readonly hash: StellarTransactionHash; readonly block: bigint }
  ) => {
    const inner = attempts.find((attempt) => attempt.hash === included.hash)?.inner
    const hash = inner === undefined || attempts.some((attempt) => attempt.hash === inner) ? included.hash : inner
    return Effect.map(
      Effect.flatMap(StellarRpc.StellarRpc, (rpc) => rpc.getTransaction({ hash })),
      (transaction) =>
        transaction.status === "NOT_FOUND" && transaction.latestLedger >= included.block &&
        transaction.oldestLedger <= included.block
    )
  }

  return {
    schemas: {
      payload: StellarSubmissionPayload,
      prepared: StellarSubmissionPrepared,
      attempt: StellarSubmissionAttempt,
      hash: StellarTransactionHash,
      reason: StellarSubmissionFailure,
      observation: StellarSubmissionObservation,
      error: StellarSubmissionError
    },
    prepare: Effect.fnUntraced(function*(payload) {
      yield* checked
      // the fee estimation of classic operations builds no transaction: `sign` would fail for ever instead
      if (payload.operations.length > MAX_OPERATIONS) {
        return yield* new StellarSignerError({
          cause: new Error(`a transaction holds at most ${MAX_OPERATIONS} operations, not ${payload.operations.length}`)
        })
      }
      const relayer = yield* StellarRelayer.StellarRelayer
      return {
        fees: yield* relayer.estimateFees({ signer, cosigners, channel, operations: payload.operations })
      }
    }),
    lane: () => ({
      _tag: "Lease",
      key: laneKey(network, address),
      floor: Effect.flatMap(account, ({ sequence }) =>
        sequence === undefined
          ? Effect.fail(new StellarSignerError({ cause: new Error(`account ${address} does not exist`) }))
          // the account stores the sequence number of its last transaction: the next one carries the one after
          : Effect.succeed(sequence + BigInt(1)))
    }),
    sign: Effect.fnUntraced(function*({ payload, prepared, previous, sequence }) {
      if (sequence === undefined) {
        return yield* Effect.die(new Error("StellarSubmission.sign needs the sequence number of its lane"))
      }
      const relayer = yield* StellarRelayer.StellarRelayer
      // without `maxLedger`, the relayer reads the latest ledger itself: one request either way
      const maxLedger = options.validity === undefined
        ? undefined
        : (yield* account).ledger + BigInt(options.validity)
      // a node behind the network gives the bound of an expired attempt again, or a lower one, which has expired too
      const expired = previous.reduce((highest, attempt) => BigInt_.max(highest, attempt.maxLedger), BigInt(0))
      const stale = (bound: bigint) =>
        new StellarSignerError({
          cause: new Error(`the ledger read gives maxLedger ${bound}, not above ${expired} of an earlier attempt`)
        })
      // before the signature, which a custody API may bill
      if (maxLedger !== undefined && maxLedger <= expired) return yield* stale(maxLedger)
      const signed = yield* relayer.sign({
        signer,
        channel,
        cosigners,
        operations: payload.operations,
        sequence,
        // Inside a fee bump a validator checks a transaction without its fee, and the fee bump only has to offer
        // more per operation: 0 is the lowest inclusion fee, which no account pays when the transaction is sent alone
        // https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/TransactionFrame.cpp#L1460-L1471
        fees: feePayer === undefined ? prepared.fees : { ...prepared.fees, fee: BigInt(0) },
        maxLedger
      })
      if (signed.maxLedger <= expired) return yield* stale(signed.maxLedger)
      if (feePayer === undefined) return yield* attemptOf(signed, undefined)
      // nothing to replace: the fee bump is the first envelope a validator sees at this sequence number
      const bumped = yield* relayer.feeBump({
        signer: feePayer,
        signed: signed.signed,
        fees: { fee: prepared.fees.fee }
      })
      return yield* attemptOf(bumped, signed.hash)
    }),
    broadcast: Effect.fnUntraced(function*(attempt) {
      const relayer = yield* StellarRelayer.StellarRelayer
      yield* relayer.broadcast({ signed: attempt.signed }).pipe(
        Effect.tap(() => Effect.sync(() => record(attempt, undefined))),
        Effect.tapError((error) =>
          Effect.sync(() => {
            // a request that failed tells nothing: the node may have taken the transaction
            if (error._tag !== "StellarBroadcastError") return forget(attempt)
            const known = answered === attempt.sequence && answers.has(attempt.hash)
            const previous = refusalOf(attempt)
            // A validator bans the envelope it refuses for its fee, and answers the next broadcasts with
            // `TRY_AGAIN_LATER`: the fee it asked for stays the one to offer
            record(attempt, {
              feeCharged: (error.reason._tag === "Refused" ? error.reason.feeCharged : undefined) ??
                previous?.feeCharged,
              taken: previous === undefined ? known : previous.taken
            })
          })
        )
      )
    }),
    observe: Effect.fnUntraced(function*({ attempts, last, sequence }) {
      const next = yield* settle(attempts, sequence)
      return yield* Submission.keepIncluded({ last, next, left: leftLedger(attempts) })
    }),
    replace: Effect.fnUntraced(function*({ attempts, policy }) {
      const relayer = yield* StellarRelayer.StellarRelayer
      const last = Arr.lastNonEmpty(attempts)
      const { ledger, sequence: used } = yield* account
      // no fee bump can land: the sequence number is used, or the next ledger is not below `maxLedger`, which is
      // exclusive
      if ((used !== undefined && used >= last.sequence) || ledger + BigInt(1) >= last.maxLedger) {
        return yield* new Submission.Unreplaceable({ reason: new Submission.NotReplaceableYet() })
      }
      const signed = yield* envelopeOf(last.signed)
      const refused = refusalOf(last)
      // The transaction `last` carries and its fee bumps: an attempt signed after an expiry starts again. The one a
      // validator may queue is the latest that no node is known to have refused
      const transaction = last.inner ?? last.hash
      const held = Arr.findLast(
        attempts,
        (attempt) => (attempt.inner ?? attempt.hash) === transaction && refusalOf(attempt) === undefined
      )
      const queued = Option.isSome(held) ? yield* envelopeOf(held.value.signed) : undefined
      // The first attempt of the transaction: the transaction itself, or the fee bump `sign` wrapped it in for a fee
      // payer, whose transaction offers no fee
      const first = attempts.find((attempt) => (attempt.inner ?? attempt.hash) === transaction) ?? last
      const original = first === last ? signed : yield* envelopeOf(first.signed)
      const rate = queued === undefined
        // no node took an attempt: the fee bump offers what the first attempt does, which is at least what CAP-0015
        // asks for, the fee per operation of the transaction it wraps
        ? ceilDiv(original.fee - original.resourceFee, original.operations)
        : ceilDiv(queued.fee - queued.resourceFee, queued.operations)
      // `canReplaceByFee` in stellar-core v30.0.0, as `StellarRelayer.feeBump` checks it:
      // https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L231
      const lowest = queued === undefined
        ? rate
        : ceilDiv((queued.fee - queued.resourceFee) * StellarRelayer.REPLACEMENT_FEE_MULTIPLIER, queued.operations)
      // `feeCharged` is the lowest fee of the envelope the node refused, its resource fee included
      const asked = refused?.feeCharged === undefined
        ? BigInt(0)
        : ceilDiv(refused.feeCharged - signed.resourceFee, signed.operations)
      // a refused fee bump is not multiplied, and the next one offers no less
      const offered = refused !== undefined && signed.bumped
        ? ceilDiv(signed.fee - signed.resourceFee, signed.operations)
        : BigInt(0)
      const wanted = yield* Submission.bumpFee(rate, { feeMultiplier: policy.feeMultiplier, feeCap: undefined })
      // A node took this fee bump and now refuses it without asking for a fee: the validator dropped it and bans its
      // hash for 10 ledgers, so only another envelope can be queued. It pays more, by the multiplier of the policy
      const again = refused !== undefined && refused.taken && refused.feeCharged === undefined && signed.bumped
        ? BigInt_.max(
          yield* Submission.bumpFee(offered, { feeMultiplier: policy.feeMultiplier, feeCap: undefined }),
          offered + BigInt(1)
        )
        : BigInt(0)
      const fee = [asked, offered, wanted, again].reduce(BigInt_.max, lowest)
      // the fee of a fee bump envelope: its inclusion fee for each operation and for itself, and the resource fee
      const total = fee * (signed.innerOperations + BigInt(1)) + signed.resourceFee
      // the fee bump the node refused is the one to send: the workflow sends it again by itself
      if (refused !== undefined && signed.bumped && total === signed.fee) {
        return yield* new Submission.Unreplaceable({ reason: new Submission.NotReplaceableYet() })
      }
      if (policy.feeCap !== undefined && total > policy.feeCap) {
        return yield* new Submission.Unreplaceable({ reason: new Submission.FeeCapReached() })
      }
      const bumped = yield* relayer.feeBump({
        signer: feePayer ?? signer,
        signed: signed.inner,
        replaces: Option.getOrUndefined(held)?.signed,
        fees: { fee }
      })
      return yield* attemptOf(bumped, transaction)
    })
  }
}
