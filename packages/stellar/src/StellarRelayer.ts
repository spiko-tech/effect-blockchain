/**
 * Signs transactions of classic operations or of one Soroban invocation, broadcasts them and follows them until they
 * are final, on top of {@link StellarRpc.StellarRpc}. The relayer keeps no state and `broadcast` is idempotent, as described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#stateless-relayer).
 *
 * The fee per operation is a maximum: a ledger charges what its inclusion needed, at least the network minimum of 100
 * stroops per operation. A signed transaction can only enter a ledger below its `maxLedger`, an exclusive bound
 * (`isTooLate` in https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/TransactionFrame.cpp): once
 * the latest ledger is above it, signing again with the same sequence number is safe. A node holds the transactions of
 * the ledgers it retains, about 7 days by default: past that, a transaction that succeeded reads `NotFound`, so store
 * its final status.
 *
 * A validator queues one transaction per source account. While it holds one, it answers `TRY_AGAIN_LATER` to another
 * transaction of that account, and takes a fee bump of the same sequence number only when its inclusion fee per
 * operation is at least 10 times the queued one, refusing a lower one with `txInsufficientFee` (`canReplaceByFee` in
 * [stellar-core v30.0.0](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L231)).
 * It drops a transaction that entered no ledger after 4 ledgers, and answers `TRY_AGAIN_LATER` to that envelope for
 * 10 more ledgers (`TRANSACTION_QUEUE_TIMEOUT_LEDGERS` and `TRANSACTION_QUEUE_BAN_LEDGERS` in
 * [HerderImpl.cpp](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/HerderImpl.cpp#L64)).
 *
 * Stellar RPC answers `sendTransaction` from the queue of its own stellar-core, the captive core, which passes the
 * transaction on to the validators. Measured on stellar-rpc v30.0.0 with stellar-core v30.0.0: once the ban is over,
 * the captive core queues the same envelope again and answers `PENDING`, the validator receives nothing and no ledger
 * includes it, so the envelope is dropped and banned again. A fee bump has another hash and does reach the validator.
 *
 * A closed ledger is never reverted. With the default `confirmations` of 0, a transaction is `Confirmed` or `Failed`
 * as soon as it is in a ledger.
 *
 * | status | meaning | final |
 * |---|---|---|
 * | `Pending` | never returned: Stellar RPC only knows the transactions of closed ledgers | no |
 * | `Included` | in ledger `block`, above the last confirmed ledger: only with a `confirmations` above 0 | no |
 * | `Confirmed` | succeeded in ledger `block`, at or below the last confirmed ledger | yes |
 * | `Failed` | failed in ledger `block`, at or below the last confirmed ledger: it paid its fee | yes |
 * | `Expired` | unknown to the node, whose latest ledger is above the transaction's `maxLedger` | yes |
 * | `NotFound` | unknown to the node: not in a ledger yet, never sent, or older than the node retains | no |
 *
 * @example
 * ```ts
 * import type { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
 * import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
 * import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
 * import type { StellarSigner } from "@effect-blockchain/stellar/StellarSigner"
 * import type { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
 * import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
 * import { Asset, Operation } from "@stellar/stellar-sdk"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 *
 * declare const signer: StellarSigner
 * declare const destination: StellarAccountAddress
 * declare const store: (hash: StellarTransactionHash, sequence: bigint, maxLedger: bigint) => Effect.Effect<void>
 *
 * const program = Effect.gen(function*() {
 *   const relayer = yield* StellarRelayer.StellarRelayer
 *   const payment = StellarXdr.fromOperation(Operation.payment({ destination, asset: Asset.native(), amount: "1" }))
 *   const { hash, maxLedger, sequence, signed } = yield* relayer.sign({ signer, operations: [payment] })
 *   yield* store(hash, sequence, maxLedger)
 *   yield* relayer.broadcast({ signed })
 *   // `maxLedger` ends the wait with `Expired` when no ledger took the transaction, the timeout bounds the rest
 *   return yield* relayer.awaitConfirmation({ hash, maxLedger }).pipe(Effect.timeout("10 minutes"))
 * })
 *
 * const RpcLive = StellarRpc.layerConfig({
 *   network: Config.succeed("Stellar"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STELLAR_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(StellarRelayer.layer().pipe(Layer.provide(RpcLive), Layer.provide(FetchHttpClient.layer)))
 * )
 * ```
 *
 * @since 0.2.0
 */
import * as Confirmations from "@effect-blockchain/core/Confirmations"
import * as Options from "@effect-blockchain/core/Options"
import {
  Account,
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  decodeAddressToMuxedAccount,
  encodeMuxedAccountToAddress,
  extractBaseAddress,
  FeeBumpTransaction,
  hash as sha256,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
  xdr
} from "@stellar/stellar-sdk"
import type * as Arr from "effect/Array"
import * as BigInt_ from "effect/BigInt"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { accountEntry } from "./internal/accountChange.ts"
import type { StellarAccountAddress } from "./StellarAddress.ts"
import * as StellarRpc from "./StellarRpc.ts"
import { type StellarSigner, StellarSignerError, type StellarUnsignedTransaction } from "./StellarSigner.ts"
import { StellarTransactionHash } from "./StellarTransactionHash.ts"
import * as StellarXdr from "./StellarXdr.ts"

/**
 * Why a transaction failed, from its result XDR: its result code and, when that is `txFailed`, the result code of each
 * operation in order, the ones that succeeded included. For a fee bump whose inner transaction failed
 * (`txFeeBumpInnerFailed`), both are those of the inner transaction. A code this version does not list is `undefined`.
 *
 * @since 0.2.0
 * @category models
 */
export interface StellarTransactionFailure {
  readonly code: StellarTransactionResultCode | undefined
  readonly operations: ReadonlyArray<StellarOperationResultCode | undefined>
}

/**
 * Where a transaction stands, by `_tag`: see the module's table. `block` is the sequence of the ledger holding it,
 * and `reason` is `undefined` when the result XDR cannot be decoded (a result code newer than the SDK).
 *
 * @since 0.2.0
 * @category models
 */
export type StellarTransactionStatus =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Included"; readonly block: bigint }
  | { readonly _tag: "Confirmed"; readonly block: bigint }
  | { readonly _tag: "Failed"; readonly block: bigint; readonly reason: StellarTransactionFailure | undefined }
  | { readonly _tag: "Expired" }
  | { readonly _tag: "NotFound" }

/**
 * A transaction signed by {@link StellarRelayer.sign} or wrapped by `feeBump`: `signed` is the base64
 * `TransactionEnvelope` XDR `broadcast` takes, `hash` its transaction hash, `sequence` the sequence number it uses and
 * `maxLedger` the exclusive upper bound of the ledgers that can hold it, which `fetchTransactionStatus` and
 * `awaitConfirmation` take.
 *
 * @since 0.2.0
 * @category models
 */
export interface StellarSignedTransaction {
  readonly hash: StellarTransactionHash
  readonly signed: StellarXdr.StellarTransactionEnvelopeXdr
  readonly sequence: bigint
  readonly maxLedger: bigint
}

/**
 * The simulated part of the fees of a Soroban invocation, from {@link StellarRelayer.estimateFees}: `transactionData`
 * is the base64 `SorobanTransactionData` XDR holding its footprint, its resources and `resourceFee`, the resource fee
 * in stroops with the margin of `resourceFeeMultiplier`. `auth` holds the base64 `SorobanAuthorizationEntry` XDRs the
 * simulation recorded, unsigned, and is empty for an operation that comes with its own entries.
 *
 * @example
 * ```ts
 * import type { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
 * import { StellarRelayer } from "@effect-blockchain/stellar/StellarRelayer"
 * import type { StellarSigner } from "@effect-blockchain/stellar/StellarSigner"
 * import type { StellarOperationXdr } from "@effect-blockchain/stellar/StellarXdr"
 * import type * as Arr from "effect/Array"
 * import * as Effect from "effect/Effect"
 *
 * declare const signer: StellarSigner
 * declare const address: StellarAccountAddress
 * declare const operations: Arr.NonEmptyReadonlyArray<StellarOperationXdr>
 * declare const allocate: (address: StellarAccountAddress) => Effect.Effect<bigint>
 *
 * const program = Effect.gen(function*() {
 *   const relayer = yield* StellarRelayer
 *   // an invocation that would fail stops here, before a sequence number is taken
 *   const fees = yield* relayer.estimateFees({ address, operations })
 *   const sequence = yield* allocate(address)
 *   // simulates nothing: only the latest ledger is read, for `maxLedger`
 *   return yield* relayer.sign({ signer, operations, sequence, fees })
 * })
 * ```
 *
 * @since 0.15.0
 * @category models
 */
export interface StellarSorobanFees {
  readonly transactionData: string
  readonly resourceFee: bigint
  readonly auth: ReadonlyArray<string>
}

/**
 * The fees of a transaction: `fee` is the most it pays per operation, in stroops, a fee bump counting as one more
 * operation. The resource fee of a Soroban invocation comes on top. `soroban` is set by
 * {@link StellarRelayer.estimateFees} for a Soroban invocation: `sign` then simulates nothing, and `feeBump` and a
 * fee strategy ignore it.
 *
 * @since 0.3.0
 * @category models
 */
export interface StellarFees {
  readonly fee: bigint
  readonly soroban?: StellarSorobanFees | undefined
}

/**
 * What a fee strategy prices from: the recent inclusion fees of `getFeeStats`, those of Soroban transactions for an
 * invocation and of classic transactions otherwise.
 *
 * @since 0.3.0
 * @category models
 */
export type StellarFeeEstimate = StellarRpc.StellarFeeDistribution

/**
 * The transaction to look up: its `hash` and the `maxLedger` of its `ledgerBounds`. Without `maxLedger`, an unknown
 * transaction is `NotFound`, never `Expired`.
 *
 * @since 0.3.0
 * @category models
 */
export interface StellarTransactionStatusOptions {
  readonly hash: StellarTransactionHash
  readonly maxLedger?: bigint | undefined
}

/**
 * The relayer service. In the example, `signer` pays the fee of a transaction sent through a channel account, which
 * then only keeps its minimum balance.
 *
 * @example
 * ```ts
 * import { StellarRelayer } from "@effect-blockchain/stellar/StellarRelayer"
 * import type { StellarSigner } from "@effect-blockchain/stellar/StellarSigner"
 * import type { StellarOperationXdr } from "@effect-blockchain/stellar/StellarXdr"
 * import type * as Arr from "effect/Array"
 * import * as Effect from "effect/Effect"
 *
 * declare const signer: StellarSigner
 * declare const channel: StellarSigner
 * declare const operations: Arr.NonEmptyReadonlyArray<StellarOperationXdr>
 *
 * const program = Effect.gen(function*() {
 *   const relayer = yield* StellarRelayer
 *   const direct = yield* relayer.sign({ signer, channel, operations })
 *   const bumped = yield* relayer.feeBump({ signer, signed: direct.signed })
 *   yield* relayer.broadcast({ signed: bumped.signed })
 *   // the fee bump has its own hash, and the `maxLedger` of the transaction it wraps
 *   return yield* relayer.awaitConfirmation(bumped)
 * })
 * ```
 *
 * @since 0.2.0
 * @category services
 */
export class StellarRelayer extends Context.Service<StellarRelayer, {
  /**
   * Signs a transaction of `operations` (each a base64 `Operation` XDR, at most 100) from the account
   * `signer.address` without sending it. A missing `sequence` is the account's sequence number plus 1, missing `fees`
   * come from the layer's fee strategy, and a missing `maxLedger` is the latest ledger plus the layer's `validity`.
   * `maxLedger` is an exclusive bound: the transaction can enter the ledgers below it.
   * With `sequence` and `maxLedger`, the account is not read.
   *
   * A single `invokeHostFunction` operation is simulated. The transaction gets its footprint and resources from the
   * simulation, missing `fees` are estimated from the Soroban inclusion fees, and the resource fee is added on top,
   * multiplied by `resourceFeeMultiplier` (default the layer's) and rounded up. An
   * operation without authorization entries gets the ones the simulation returns. An entry of the address of `signer`
   * or of a cosigner is signed with its `signAuthEntry`, valid up to `maxLedger`, and the signed invocation is
   * simulated again for its resources; a cosigner signs the transaction only when it is the source of an operation.
   * Another entry fails with `UnsupportedAuth`: pass that operation with its signed entries, which are kept. Fails
   * with a {@link StellarSimulationError} when the simulation fails, or when it asks to restore an archived entry
   * first.
   *
   * With the `fees` of `estimateFees`, nothing is simulated: the transaction takes `fees.soroban.transactionData` as
   * it is, without `resourceFeeMultiplier`, and an operation without authorization entries gets `fees.soroban.auth`,
   * signed as above. With `sequence` and `maxLedger` too, `sign` sends no request.
   *
   * A `channel` is another account lending its sequence number, so that one `signer` sends several transactions at
   * once: the transaction uses the channel's sequence number and pays the fee from its balance, the operations
   * without a source account get `signer.address`, and the channel signs before `signer`. The application chooses a
   * free channel and holds it until its transaction is final.
   * `cosigners` sign after them, for the operations whose source account is another account. The network refuses
   * a transaction carrying a signature it does not need (`txBadAuthExtra`).
   *
   * Fails with a `StellarSignerError` when an operation is not XDR, when the account does not exist and no
   * `sequence` is given, when `resourceFeeMultiplier` is below 1, or when `fees.soroban` comes with operations that
   * are not one `invokeHostFunction`.
   */
  readonly sign: (options: {
    readonly signer: StellarSigner
    readonly operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>
    readonly channel?: StellarSigner | undefined
    readonly cosigners?: ReadonlyArray<StellarSigner> | undefined
    readonly sequence?: bigint | undefined
    readonly fees?: StellarFees | undefined
    readonly maxLedger?: bigint | undefined
    readonly resourceFeeMultiplier?: number | undefined
  }) => Effect.Effect<
    StellarSignedTransaction,
    StellarRpc.StellarRpcError | StellarSignerError | StellarSimulationError
  >
  /**
   * Wraps the signed transaction `signed` in a fee bump paid and signed by `signer`, without sending it, and returns
   * its envelope and its own hash, the one to follow. Missing `fees` come from the layer's fee strategy, and are at
   * least the fee of `signed`, as the network requires.
   *
   * The fee bump has the `sequence` and `maxLedger` of `signed`, 0 for a `signed` without an upper ledger bound, which
   * never reads `Expired`. Fails with a `StellarSignerError` when `signed` is not a transaction envelope, or `fees`
   * are below its fee.
   *
   * `replaces` is an envelope a validator may still hold in its queue: `signed` itself, or an earlier fee bump of it.
   * A validator only swaps it for a fee bump whose inclusion fee per operation is at least
   * {@link REPLACEMENT_FEE_MULTIPLIER} times its own, a fee bump counting as one more operation than the transaction
   * it wraps, and refuses a lower one with `txInsufficientFee`. Missing `fees` are then at least that fee, and `fees`
   * below it, or a `replaces` holding another transaction, fail with a `StellarSignerError`. Without `replaces`, the
   * default fee can be as low as the fee of `signed`: a validator takes that fee bump only once it holds no
   * transaction of the account, which is 4 ledgers after it queued one that entered no ledger.
   *
   * The `@example` of {@link StellarRelayer} sends a channel's transaction with a fee bump.
   */
  readonly feeBump: (options: {
    readonly signer: StellarSigner
    readonly signed: StellarXdr.StellarTransactionEnvelopeXdr
    readonly fees?: StellarFees | undefined
    readonly replaces?: StellarXdr.StellarTransactionEnvelopeXdr | undefined
  }) => Effect.Effect<StellarSignedTransaction, StellarRpc.StellarRpcError | StellarSignerError>
  /**
   * The fees `sign` would use for the same `operations` from the account `signer.address` or `address`, to pass as
   * its `fees`: the inclusion fee per operation from the layer's fee strategy and, for a single `invokeHostFunction`
   * operation, the `soroban` part of one simulation, its resource fee multiplied by `resourceFeeMultiplier` (default
   * the layer's) and rounded up. `channel` is the channel of `sign`, or its address. The account is not read: it
   * needs no sequence number, and classic operations are not simulated.
   *
   * The authorization entries stay unsigned: their signature covers `maxLedger`, so `sign` signs them, and signs them
   * again for the transaction that follows an `Expired` one. The simulation meters one ed25519 signature for each
   * entry of an account (`emulate_authentication` in
   * [soroban-env-host](https://github.com/stellar/rs-soroban-env/blob/112b5847f481773021267c94f099490ecb10df28/soroban-env-host/src/auth.rs#L2796)),
   * so its resources cover the entries `sign` signs. With `signer` and `cosigners`, an entry that none of them covers
   * fails here with `UnsupportedAuth`, as in `sign`.
   *
   * Fails with a {@link StellarSimulationError} when the simulation fails, or when it asks to restore an archived
   * entry first, and with a `StellarSignerError` when an operation is not XDR or `resourceFeeMultiplier` is below 1.
   *
   * The `@example` of {@link StellarSorobanFees} estimates, takes a sequence number, then signs.
   *
   * @since 0.15.0
   */
  readonly estimateFees: (
    options:
      & (
        | { readonly signer: StellarSigner; readonly cosigners?: ReadonlyArray<StellarSigner> | undefined }
        | { readonly address: StellarAccountAddress }
      )
      & {
        readonly operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>
        readonly channel?: Pick<StellarSigner, "address"> | undefined
        readonly resourceFeeMultiplier?: number | undefined
      }
  ) => Effect.Effect<StellarFees, StellarRpc.StellarRpcError | StellarSignerError | StellarSimulationError>
  /**
   * The sequence number of the account `address`, the one its last transaction used, `undefined` for an account that
   * does not exist, with the latest `ledger` of the answering endpoint, at which it was read. The next transaction
   * of the account uses `sequence + 1`.
   *
   * A transaction signed at a sequence number at or below `sequence` can no longer enter a ledger. When that
   * transaction also reads `Expired` or `NotFound` at a ledger at or above `ledger`, another transaction used its
   * sequence number.
   *
   * @since 0.15.0
   */
  readonly fetchSequence: (options: {
    readonly address: StellarAccountAddress
  }) => Effect.Effect<
    { readonly sequence: bigint | undefined; readonly ledger: bigint },
    StellarRpc.StellarRpcError
  >
  /**
   * Sends a signed envelope with `sendTransaction` and returns its hash. Sending the same envelope again is safe: a
   * node that already holds the transaction, or has it in a ledger, is a success. `TRY_AGAIN_LATER` and a refusal
   * fail with a {@link StellarBroadcastError}.
   */
  readonly broadcast: (options: {
    readonly signed: StellarXdr.StellarTransactionEnvelopeXdr
  }) => Effect.Effect<StellarTransactionHash, StellarBroadcastError | StellarRpc.StellarRpcError>
  /**
   * The status of the transaction as the answering endpoint sees it. An endpoint behind the head, or one that no
   * longer retains the transaction's ledger, answers `NotFound` for a transaction another one has in a ledger.
   *
   * `maxLedger` is the upper bound of the transaction's `ledgerBounds`, which is exclusive: with it, an unknown
   * transaction is `Expired` once the endpoint's latest ledger is above it, as neither that ledger nor a later one can
   * hold it. It stays `NotFound` when the endpoint retains no ledger up to `maxLedger`, and so cannot tell.
   */
  readonly fetchTransactionStatus: (
    options: StellarTransactionStatusOptions
  ) => Effect.Effect<StellarTransactionStatus, StellarRpc.StellarRpcError>
  /**
   * Reads {@link fetchTransactionStatus} on `poll` until it is `Confirmed`, `Failed` or `Expired`, and returns it.
   * `NotFound` keeps polling, so pass `maxLedger` or bound the wait with a timeout. `poll` and errors work as in
   * {@link Confirmations.awaitConfirmation}.
   */
  readonly awaitConfirmation: (
    options: StellarTransactionStatusOptions & { readonly poll?: Schedule.Schedule<unknown> | undefined }
  ) => Effect.Effect<StellarTransactionStatus, StellarRpc.StellarRpcError>
}>()("@effect-blockchain/stellar/StellarRelayer") {}

// a code the SDK decodes and the schemas do not list is dropped: a schema constructor would throw on it
const operationCode = (operation: xdr.OperationResult): StellarOperationResultCode | undefined => {
  const code: string = operation.type === "opInner" ? operation.tr.value.type : operation.type
  return isOperationResultCode(code) ? code : undefined
}

// `inner` is whether the result is the one of the transaction a fee bump wraps (`txFeeBumpInnerFailed`)
const resultOf = (
  resultXdr: string
): { readonly failure: StellarTransactionFailure; readonly inner: boolean } | undefined => {
  try {
    const outer = xdr.TransactionResult.fromXdr(resultXdr, "base64").result
    const inner = outer.type === "txFeeBumpInnerFailed"
    const result = outer.type === "txFeeBumpInnerFailed" ? outer.innerResultPair.result.result : outer
    const code: string = result.type
    return {
      failure: {
        code: isTransactionResultCode(code) ? code : undefined,
        operations: result.type === "txFailed" ? result.results.map(operationCode) : []
      },
      inner
    }
  } catch {
    return undefined
  }
}

const failureOf = (resultXdr: string): StellarTransactionFailure | undefined => resultOf(resultXdr)?.failure

// `setInsufficientFeeErrorWithFeeCharged` is given `INT64_MAX` when the fee it computes overflows:
// https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L250-L256
const INT64_MAX = (BigInt(1) << BigInt(63)) - BigInt(1)

// the fee a refusal with `txInsufficientFee` asks for, `undefined` when the node computed none
const feeChargedOf = (resultXdr: string): bigint | undefined => {
  try {
    const feeCharged = BigInt(xdr.TransactionResult.fromXdr(resultXdr, "base64").feeCharged.toString())
    return feeCharged > BigInt(0) && feeCharged < INT64_MAX ? feeCharged : undefined
  } catch {
    return undefined
  }
}

/**
 * The default `poll` spacing of {@link StellarRelayer.Service.awaitConfirmation}: 10 seconds.
 *
 * @since 0.3.0
 * @category constants
 */
export const DEFAULT_POLL_INTERVAL: Duration.Duration = Confirmations.DEFAULT_POLL_INTERVAL

// the network's minimum base fee: https://developers.stellar.org/docs/learn/fundamentals/fees-resource-limits-metering
const MIN_FEE = BigInt(100)

/**
 * What a validator multiplies the inclusion fee per operation of the transaction in its queue by, to get the lowest
 * one of a fee bump that replaces it: 10, `FEE_MULTIPLIER` in
 * [stellar-core v30.0.0](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L52).
 *
 * @since 0.15.0
 * @category constants
 */
export const REPLACEMENT_FEE_MULTIPLIER = BigInt(10)

/**
 * The library's fee strategy: the 90th percentile of the recent inclusion fees, at least the network's minimum of 100
 * stroops per operation.
 *
 * @since 0.2.0
 * @category fees
 */
export const defaultFees = (estimate: StellarFeeEstimate): StellarFees => ({
  fee: BigInt_.max(estimate.p90, MIN_FEE)
})

/**
 * The operations creating `account` with its reserve paid by `sponsor`, so that it needs no balance of its own, as
 * base64 `Operation` XDR for `sign`. Both accounts must sign: pass the signer of `account` as a cosigner.
 *
 * @since 0.2.0
 * @category operations
 */
export const createSponsoredAccount = (options: {
  readonly sponsor: StellarAccountAddress
  readonly account: StellarAccountAddress
}): readonly [StellarXdr.StellarOperationXdr, StellarXdr.StellarOperationXdr, StellarXdr.StellarOperationXdr] => [
  StellarXdr.fromOperation(
    Operation.beginSponsoringFutureReserves({ sponsoredId: options.account, source: options.sponsor })
  ),
  StellarXdr.fromOperation(
    Operation.createAccount({ destination: options.account, startingBalance: "0", source: options.sponsor })
  ),
  StellarXdr.fromOperation(Operation.endSponsoringFutureReserves({ source: options.account }))
]

const toSignerError = (cause: unknown) => new StellarSignerError({ cause })

// `@stellar/stellar-sdk` writes valid XDR: only the reply of a signer is decoded
const fromSdk = (envelope: xdr.TransactionEnvelope): StellarXdr.StellarTransactionEnvelopeXdr =>
  StellarXdr.StellarTransactionEnvelopeXdr.make(envelope.toXdr("base64"), { disableChecks: true })

const signedBy = Effect.fnUntraced(function*(signer: StellarSigner, transaction: StellarUnsignedTransaction) {
  const signed = yield* signer.signTransaction(transaction)
  return yield* Effect.mapError(Schema.decodeEffect(StellarXdr.StellarTransactionEnvelopeXdr)(signed), toSignerError)
})

const accountKey = (address: string) =>
  xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }))
    .toXdr("base64")

const LayerOptions = Schema.Struct({
  confirmations: Schema.optional(Options.NonNegativeInt),
  validity: Schema.optional(Options.PositiveInt),
  resourceFeeMultiplier: Schema.optional(Options.Multiplier)
})

/**
 * Builds a {@link StellarRelayer} over the provided {@link StellarRpc.StellarRpc}. `confirmations` overrides the
 * network's default (0), as in `StellarIndexer.layer`: both agree on the last confirmed ledger. `fees` (default
 * {@link defaultFees}) prices the transactions signed without `fees` from the inclusion fees of `getFeeStats`,
 * classic or Soroban, and `validity` (default 60, about 5 minutes, at least 1) is what `sign` adds to the latest
 * ledger for the `maxLedger` of a transaction signed without one. As `maxLedger` is exclusive, a transaction signed
 * with `validity` N can enter the N - 1 ledgers after the latest one, and none with a `validity` of 1.
 * `resourceFeeMultiplier` (default 1, at least 1,
 * to the hundredth) scales the simulated resource fee of a Soroban invocation, as a margin against
 * `invokeHostFunctionInsufficientRefundableFee`. Fails with a `Config.ConfigError` naming the option when an option
 * is out of its range.
 *
 * @since 0.2.0
 * @category layers
 */
export const layer = (options: {
  readonly confirmations?: number | undefined
  readonly fees?: ((estimate: StellarFeeEstimate) => StellarFees) | undefined
  readonly validity?: number | undefined
  readonly resourceFeeMultiplier?: number | undefined
} = {}): Layer.Layer<StellarRelayer, Config.ConfigError, StellarRpc.StellarRpc> =>
  Layer.effect(
    StellarRelayer,
    Effect.gen(function*() {
      yield* Options.validateLayer(LayerOptions, options)
      const rpc = yield* StellarRpc.StellarRpc
      const confirmations = options.confirmations ?? rpc.network.confirmations
      const networkPassphrase = rpc.network.passphrase
      // Soroban and classic transactions compete for separate ledger space, each with its own fees
      const estimateFee = (soroban: boolean) =>
        Effect.map(
          rpc.getFeeStats,
          (stats) => (options.fees ?? defaultFees)(soroban ? stats.sorobanInclusionFee : stats.inclusionFee).fee
        )
      const hashOf = (envelope: string) =>
        Effect.try({
          try: () =>
            StellarTransactionHash.make(
              `0x${Buffer.from(TransactionBuilder.fromXdr(envelope, networkPassphrase).hash()).toString("hex")}`
            ),
          catch: toSignerError
        })
      const layerMultiplier = options.resourceFeeMultiplier ?? 1
      const recordSign = Confirmations.recordOutcome(Confirmations.signsMetric, rpc.network.name)
      const recordBroadcast = Confirmations.recordOutcome(Confirmations.broadcastsMetric, rpc.network.name)
      const percentOf = (multiplier: number) =>
        Number.isFinite(multiplier) && multiplier >= 1
          ? Effect.succeed(BigInt(Math.round(multiplier * 100)))
          : Effect.fail(
            new StellarSignerError({
              cause: new Error(`resourceFeeMultiplier ${multiplier} is not a finite number of at least 1`)
            })
          )
      const parse = (
        operations: ReadonlyArray<StellarXdr.StellarOperationXdr>,
        address: StellarAccountAddress,
        channel: boolean
      ) =>
        Effect.try({
          try: () =>
            operations.map((operation) => {
              const decoded = xdr.Operation.fromXdr(operation, "base64")
              // an operation without a source account acts for the source of the transaction: the channel
              return channel && decoded.sourceAccount === null
                ? new xdr.Operation({ sourceAccount: decodeAddressToMuxedAccount(address), body: decoded.body })
                : decoded
            }),
          catch: toSignerError
        })
      const invocationOf = ([first, ...rest]: ReadonlyArray<xdr.Operation>) =>
        rest.length === 0 && first?.body.type === "invokeHostFunction"
          ? { operation: first, op: first.body.invokeHostFunctionOp }
          : undefined
      // the part of `resourceFee` above the non-refundable fees of `resources` is the refundable budget (rent,
      // events, return value), so the whole margin goes there: `SorobanTransactionData` in Stellar-transaction.x
      // https://github.com/stellar/stellar-xdr/blob/curr/Stellar-transaction.x
      const withMargin = (transactionData: string, percent: bigint) => {
        const data = xdr.SorobanTransactionData.fromXdr(transactionData, "base64")
        return new xdr.SorobanTransactionData({
          ext: data.ext,
          resources: data.resources,
          resourceFee: (data.resourceFee * percent + BigInt(99)) / BigInt(100)
        })
      }
      const build = (transaction: {
        readonly source: string
        readonly sequence: bigint
        // 0 for no upper bound
        readonly maxLedger: bigint
        readonly fee: bigint
        readonly operations: ReadonlyArray<xdr.Operation>
        readonly sorobanData?: (() => xdr.SorobanTransactionData) | undefined
      }) =>
        Effect.try({
          try: () => {
            // the builder signs with the sequence number after the account's
            const account = new Account(transaction.source, (transaction.sequence - BigInt(1)).toString())
            const builder = new TransactionBuilder(account, {
              fee: transaction.fee.toString(),
              networkPassphrase,
              ledgerbounds: { minLedger: 0, maxLedger: Number(transaction.maxLedger) },
              timebounds: { minTime: 0, maxTime: 0 },
              // the builder adds the resource fee of `sorobanData` to the transaction's fee (`TransactionBuilder.build`)
              ...(transaction.sorobanData === undefined ? {} : { sorobanData: transaction.sorobanData() })
            })
            transaction.operations.forEach((operation) => builder.addOperation(operation))
            return fromSdk(builder.build().toEnvelope())
          },
          catch: toSignerError
        })
      const simulate = Effect.fnUntraced(function*(transaction: StellarXdr.StellarTransactionEnvelopeXdr) {
        const simulation = yield* rpc.simulateTransaction({ transaction })
        if ("error" in simulation) {
          return yield* new StellarSimulationError({
            reason: new SimulationFailed({ error: simulation.error }),
            cause: new Error(`simulateTransaction answered ${simulation.error}`)
          })
        }
        // signed as is, the invocation would fail in a ledger on its archived entries and still pay its fee
        if (simulation.restorePreamble !== undefined) {
          return yield* new StellarSimulationError({
            reason: new RestoreRequired(simulation.restorePreamble),
            cause: new Error(
              `simulateTransaction answered a restorePreamble of ${simulation.restorePreamble.minResourceFee} stroops`
            )
          })
        }
        return simulation
      })
      const decodeAuth = (entries: ReadonlyArray<string>) =>
        Effect.try({
          try: () => entries.map((entry) => xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64")),
          catch: toSignerError
        })
      // the signer of an address entry among `signers`, `undefined` for an entry the source account covers by signing
      // the transaction
      const authorizerOf = (entry: xdr.SorobanAuthorizationEntry, signers: ReadonlyArray<StellarSigner>) => {
        if (entry.credentials.type === "sorobanCredentialsSourceAccount") return Effect.succeed(undefined)
        const address = entry.credentials.type === "sorobanCredentialsAddress"
          ? Address.fromScAddress(entry.credentials.address.address).toString()
          : undefined
        const authorizer = signers.find((each) => each.address === address)
        return authorizer?.signAuthEntry === undefined
          ? Effect.fail(
            new StellarSimulationError({
              reason: new UnsupportedAuth(),
              cause: new Error(`no signer covers the authorization entry of ${address ?? entry.credentials.type}`)
            })
          )
          : Effect.succeed({ signer: authorizer, signAuthEntry: authorizer.signAuthEntry.bind(authorizer) })
      }
      const estimateFees = Effect.fn("StellarRelayer.estimateFees")(
        function*(options: Parameters<StellarRelayer["Service"]["estimateFees"]>[0]) {
          const percent = yield* percentOf(options.resourceFeeMultiplier ?? layerMultiplier)
          const address = "signer" in options ? options.signer.address : options.address
          const operations = yield* parse(options.operations, address, options.channel !== undefined)
          const invocation = invocationOf(operations)
          if (invocation === undefined) return { fee: yield* estimateFee(false) }
          // a simulation reads neither the sequence number nor the fee of its transaction
          const transaction = yield* build({
            source: options.channel?.address ?? address,
            sequence: BigInt(1),
            maxLedger: BigInt(0),
            fee: MIN_FEE,
            operations
          })
          const [fee, simulation] = yield* Effect.all([estimateFee(true), simulate(transaction)], {
            concurrency: "unbounded"
          })
          const data = yield* Effect.try({
            try: () => withMargin(simulation.transactionData, percent),
            catch: toSignerError
          })
          // entries the caller built and signed are kept by `sign`
          const auth = invocation.op.auth.length > 0 ? [] : simulation.results?.[0]?.auth ?? []
          if ("signer" in options) {
            const signers = [options.signer, ...(options.cosigners ?? [])]
            yield* Effect.forEach(yield* decodeAuth(auth), (entry) => authorizerOf(entry, signers), { discard: true })
          }
          return { fee, soroban: { transactionData: data.toXdr("base64"), resourceFee: data.resourceFee, auth } }
        }
      )
      const fetchSequence = Effect.fn("StellarRelayer.fetchSequence")(
        function*({ address }: { readonly address: StellarAccountAddress }) {
          const { entries: [account], latestLedger } = yield* rpc.getLedgerEntries({ keys: [accountKey(address)] })
          return {
            sequence: account === undefined ? undefined : accountEntry(account.xdr).seqNum,
            ledger: latestLedger
          }
        }
      )
      const sign = Effect.fn("StellarRelayer.sign")(
        function*(
          { channel, cosigners = [], operations, signer, ...given }: Parameters<StellarRelayer["Service"]["sign"]>[0]
        ) {
          const percent = yield* percentOf(given.resourceFeeMultiplier ?? layerMultiplier)
          const source = (channel ?? signer).address
          const parsed = yield* parse(operations, signer.address, channel !== undefined)
          const invocation = invocationOf(parsed)
          const estimated = given.fees?.soroban
          if (estimated !== undefined && invocation === undefined) {
            return yield* new StellarSignerError({
              cause: new Error("fees.soroban is given for operations that are not one Soroban invocation")
            })
          }
          // nothing is read for a transaction that comes with its sequence number and its `maxLedger`
          const position = given.sequence !== undefined && given.maxLedger !== undefined
            ? Effect.succeed({ sequence: given.sequence, maxLedger: given.maxLedger })
            : Effect.flatMap(
              rpc.getLedgerEntries({ keys: [accountKey(source)] }),
              ({ entries: [account], latestLedger }) => {
                const maxLedger = given.maxLedger ?? latestLedger + BigInt(options.validity ?? 60)
                if (given.sequence !== undefined) return Effect.succeed({ sequence: given.sequence, maxLedger })
                return account === undefined
                  ? Effect.fail(new StellarSignerError({ cause: new Error(`account ${source} does not exist`) }))
                  : Effect.succeed({ sequence: accountEntry(account.xdr).seqNum + BigInt(1), maxLedger })
              }
            )
          const [{ maxLedger, sequence }, fee] = yield* Effect.all([
            position,
            given.fees === undefined ? estimateFee(invocation !== undefined) : Effect.succeed(given.fees.fee)
          ], { concurrency: "unbounded" })
          const draft = { source, sequence, maxLedger, fee }
          // the signers of address entries, which sign the transaction only as the source of an operation
          const authorizers = new Set<StellarSigner>()
          // the preimage of CAP-46-11 (https://github.com/stellar/stellar-protocol/blob/master/core/cap-0046-11.md),
          // signed as the `authorizeEntry` of `@stellar/stellar-sdk` signs for an account, valid up to `maxLedger`
          const authorize = Effect.fnUntraced(function*(entry: xdr.SorobanAuthorizationEntry) {
            const authorizer = yield* authorizerOf(entry, [signer, ...cosigners])
            if (authorizer === undefined) return entry
            const validity = Number(maxLedger)
            const preimage = buildAuthorizationEntryPreimage(entry, validity, networkPassphrase)
            const signature = yield* authorizer.signAuthEntry({
              network: rpc.network,
              hash: sha256(preimage.toXdr())
            })
            authorizers.add(authorizer.signer)
            return yield* Effect.tryPromise({
              // verifies the signature against the preimage and the address
              try: () =>
                authorizeEntry(
                  entry,
                  async () => ({ signature, publicKey: authorizer.signer.address }),
                  validity,
                  networkPassphrase
                ),
              catch: toSignerError
            })
          })
          const authorized = (
            { op, operation }: NonNullable<ReturnType<typeof invocationOf>>,
            auth: Array<xdr.SorobanAuthorizationEntry>
          ) =>
            new xdr.Operation({
              sourceAccount: operation.sourceAccount,
              body: xdr.OperationBody.invokeHostFunction(
                new xdr.InvokeHostFunctionOp({ hostFunction: op.hostFunction, auth })
              )
            })
          const prepare = Effect.fnUntraced(function*(invocation: NonNullable<ReturnType<typeof invocationOf>>) {
            // entries the caller built and signed are kept
            const kept = invocation.op.auth.length > 0
            if (estimated !== undefined) {
              const sorobanData = () => xdr.SorobanTransactionData.fromXdr(estimated.transactionData, "base64")
              if (kept) return yield* build({ ...draft, operations: parsed, sorobanData })
              // the recorded entries are signed here, where `maxLedger` is known. The simulation that recorded them
              // metered one ed25519 signature for each account entry, so its resources cover the signed entries:
              // `emulate_authentication` in soroban-env-host/src/auth.rs
              // https://github.com/stellar/rs-soroban-env/blob/112b5847f481773021267c94f099490ecb10df28/soroban-env-host/src/auth.rs#L2796
              const auth = yield* Effect.forEach(yield* decodeAuth(estimated.auth), authorize)
              return yield* build({ ...draft, operations: [authorized(invocation, auth)], sorobanData })
            }
            const simulation = yield* simulate(yield* build({ ...draft, operations: parsed }))
            if (kept) {
              return yield* build({
                ...draft,
                operations: parsed,
                sorobanData: () => withMargin(simulation.transactionData, percent)
              })
            }
            const auth = yield* Effect.forEach(yield* decodeAuth(simulation.results?.[0]?.auth ?? []), authorize)
            const operations = [authorized(invocation, auth)]
            // the first simulation ran on unsigned entries: the resources come from the entries that are sent, as
            // for entries the caller signed
            const resources = authorizers.size === 0
              ? simulation
              : yield* simulate(yield* build({ ...draft, operations }))
            return yield* build({
              ...draft,
              operations,
              sorobanData: () => withMargin(resources.transactionData, percent)
            })
          })
          const envelope = yield* (invocation === undefined
            ? build({ ...draft, operations: parsed })
            : prepare(invocation))
          const sources = new Set(
            parsed.flatMap(({ sourceAccount }) =>
              sourceAccount === null ? [] : [extractBaseAddress(encodeMuxedAccountToAddress(sourceAccount))]
            )
          )
          let signed = envelope
          for (const each of [...(channel === undefined ? [] : [channel]), signer, ...cosigners]) {
            // a signature the transaction does not need makes the network refuse it (`txBadAuthExtra`)
            if (authorizers.has(each) && each.address !== source && !sources.has(each.address)) continue
            signed = yield* signedBy(each, { network: rpc.network, envelope: signed })
          }
          return { hash: yield* hashOf(signed), signed, sequence, maxLedger }
        }
      )
      const resourceFeeOf = (transaction: Transaction) =>
        transaction.tx instanceof xdr.Transaction && transaction.tx.ext.type === "sorobanData"
          ? transaction.tx.ext.sorobanData.resourceFee
          : undefined
      const feeBump = Effect.fn("StellarRelayer.feeBump")(
        function*({ replaces, signed, signer, ...given }: Parameters<StellarRelayer["Service"]["feeBump"]>[0]) {
          const { inner, replacement } = yield* Effect.try({
            try: () => {
              const inner = TransactionBuilder.fromXdr(signed, networkPassphrase)
              if (inner instanceof FeeBumpTransaction) throw new Error("already a fee bump")
              if (replaces === undefined) return { inner, replacement: BigInt(0) }
              const queued = TransactionBuilder.fromXdr(replaces, networkPassphrase)
              const bumped = queued instanceof FeeBumpTransaction
              if (!Buffer.from((bumped ? queued.innerTransaction : queued).hash()).equals(inner.hash())) {
                throw new Error("`replaces` does not hold the transaction of `signed`")
              }
              // `canReplaceByFee`: a fee bump counts as one more operation than the transaction it wraps
              const operations = BigInt(inner.operations.length + (bumped ? 1 : 0))
              const inclusionFee = BigInt(queued.fee) - (resourceFeeOf(inner) ?? BigInt(0))
              return {
                inner,
                replacement: (inclusionFee * REPLACEMENT_FEE_MULTIPLIER + operations - BigInt(1)) / operations
              }
            },
            catch: toSignerError
          })
          const resourceFee = resourceFeeOf(inner)
          const count = BigInt(inner.operations.length)
          // a fee bump must offer at least the inclusion fee per operation of its inner transaction (CAP-0015)
          const innerFee = (BigInt(inner.fee) - (resourceFee ?? BigInt(0)) + count - BigInt(1)) / count
          const fee = given.fees?.fee ??
            BigInt_.max(BigInt_.max(innerFee, replacement), yield* estimateFee(resourceFee !== undefined))
          if (fee < replacement) {
            return yield* new StellarSignerError({
              cause: new Error(
                `a fee of ${fee} stroops per operation is below the ${replacement} that replace \`replaces\``
              )
            })
          }
          const envelope = yield* Effect.try({
            try: () =>
              fromSdk(
                TransactionBuilder.buildFeeBumpTransaction(signer.address, fee.toString(), inner, networkPassphrase)
                  .toEnvelope()
              ),
            catch: toSignerError
          })
          const bumped = yield* signedBy(signer, { network: rpc.network, envelope })
          return {
            hash: yield* hashOf(bumped),
            signed: bumped,
            sequence: BigInt(inner.sequence),
            maxLedger: BigInt(inner.ledgerBounds?.maxLedger ?? 0)
          }
        }
      )
      const broadcast = Effect.fn("StellarRelayer.broadcast")(
        function*({ signed }: { readonly signed: StellarXdr.StellarTransactionEnvelopeXdr }) {
          const sent = yield* rpc.sendTransaction({ transaction: signed })
          if (sent.status === "PENDING" || sent.status === "DUPLICATE") return sent.hash
          const result = resultOf(sent.errorResultXdr ?? "")
          const failure = result?.failure
          const feeCharged = failure?.code === "txInsufficientFee"
            ? feeChargedOf(sent.errorResultXdr ?? "")
            : undefined
          const reason = sent.status === "TRY_AGAIN_LATER"
            ? new TryAgainLater()
            : failure?.code === "txBadSeq"
            ? new InvalidNonce()
            : failure?.code === "txInsufficientBalance"
            ? new InsufficientFunds()
            : new Refused({
              code: failure?.code,
              operations: failure?.operations ?? [],
              ...(feeCharged === undefined ? {} : { feeCharged }),
              ...(result?.inner === true ? { inner: true } : {})
            })
          // a node that has this transaction in a ledger refuses its second copy: stellar-core answers
          // `TRY_AGAIN_LATER` for about 10 ledgers after applying it, then that its sequence number is used
          if (
            (reason._tag === "TryAgainLater" || reason._tag === "InvalidNonce") &&
            (yield* rpc.getTransaction({ hash: sent.hash })).status !== "NOT_FOUND"
          ) return sent.hash
          return yield* new StellarBroadcastError({
            reason,
            cause: new Error(`sendTransaction answered ${sent.status} ${sent.errorResultXdr ?? ""}`.trimEnd())
          })
        }
      )
      const fetchTransactionStatus = Effect.fn("StellarRelayer.fetchTransactionStatus")(
        ({ hash, maxLedger }: StellarTransactionStatusOptions) =>
          Effect.map(rpc.getTransaction({ hash }), (transaction): StellarTransactionStatus => {
            if (transaction.status === "NOT_FOUND") {
              // a node that has dropped every ledger up to `maxLedger` no longer knows a transaction that was in one
              return maxLedger !== undefined && transaction.latestLedger > maxLedger &&
                  transaction.oldestLedger <= maxLedger
                ? { _tag: "Expired" }
                : { _tag: "NotFound" }
            }
            const block = transaction.ledger
            // the latest ledger of the same reply: the endpoint that holds the transaction also sets the head
            if (
              block > Confirmations.lastConfirmedBlock(transaction.latestLedger, confirmations)
            ) return { _tag: "Included", block }
            return transaction.status === "SUCCESS"
              ? { _tag: "Confirmed", block }
              : { _tag: "Failed", block, reason: failureOf(transaction.resultXdr) }
          })
      )
      return StellarRelayer.of({
        sign: (options) => sign(options).pipe(recordSign),
        feeBump: (options) => feeBump(options).pipe(recordSign),
        estimateFees,
        fetchSequence,
        broadcast: (options) => broadcast(options).pipe(recordBroadcast),
        fetchTransactionStatus,
        awaitConfirmation: ({ poll, ...transaction }) =>
          Confirmations.awaitConfirmation({
            fetch: fetchTransactionStatus(transaction),
            isFinal: Confirmations.isFinal,
            poll
          }).pipe(Effect.withSpan("StellarRelayer.awaitConfirmation"))
      })
    })
  )

/**
 * Builds a {@link StellarRelayer} like {@link layer}, reading `confirmations` and `validity` from `Config`. The fee
 * strategy is {@link defaultFees}: use {@link layer} for another one.
 *
 * @example
 * ```ts
 * import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
 * import * as Config from "effect/Config"
 *
 * const RelayerLive = StellarRelayer.layerConfig({ validity: Config.Int("STELLAR_VALIDITY") })
 * ```
 *
 * @since 0.3.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<Omit<NonNullable<Parameters<typeof layer>[0]>, "fees">>
): Layer.Layer<StellarRelayer, Config.ConfigError, StellarRpc.StellarRpc> =>
  Layer.unwrap(Effect.map(Config.unwrap(options), layer))

/**
 * The result code of a transaction, the XDR `TransactionResultCode` under the name `@stellar/stellar-sdk` gives it:
 * `txBadSeq` is `txBAD_SEQ`.
 *
 * @since 0.2.0
 * @category schemas
 */
// dprint-ignore
export const StellarTransactionResultCode = Schema.Literals([
  "txFeeBumpInnerSuccess", "txSuccess", "txFailed", "txTooEarly", "txTooLate", "txMissingOperation", "txBadSeq",
  "txBadAuth", "txInsufficientBalance", "txNoAccount", "txInsufficientFee", "txBadAuthExtra", "txInternalError",
  "txNotSupported", "txFeeBumpInnerFailed", "txBadSponsorship", "txBadMinSeqAgeOrGap", "txMalformed",
  "txSorobanInvalid", "txFrozenKeyAccessed"
])

/**
 * @since 0.2.0
 * @category models
 */
export type StellarTransactionResultCode = typeof StellarTransactionResultCode.Type

const isTransactionResultCode = Schema.is(StellarTransactionResultCode)

/**
 * The result code of one operation, under the name `@stellar/stellar-sdk` gives it: the code of its own type
 * (`paymentUnderfunded` is `PAYMENT_UNDERFUNDED`), or an `op` code when the operation was refused before its type was
 * looked at (`opNoAccount`).
 *
 * @since 0.2.0
 * @category schemas
 */
// dprint-ignore
export const StellarOperationResultCode = Schema.Literals([
  "opBadAuth", "opNoAccount", "opNotSupported", "opTooManySubentries", "opExceededWorkLimit", "opTooManySponsoring",
  "createAccountSuccess", "createAccountMalformed", "createAccountUnderfunded", "createAccountLowReserve",
  "createAccountAlreadyExist", "paymentSuccess", "paymentMalformed", "paymentUnderfunded", "paymentSrcNoTrust",
  "paymentSrcNotAuthorized", "paymentNoDestination", "paymentNoTrust", "paymentNotAuthorized", "paymentLineFull",
  "paymentNoIssuer", "pathPaymentStrictReceiveSuccess", "pathPaymentStrictReceiveMalformed",
  "pathPaymentStrictReceiveUnderfunded", "pathPaymentStrictReceiveSrcNoTrust",
  "pathPaymentStrictReceiveSrcNotAuthorized", "pathPaymentStrictReceiveNoDestination",
  "pathPaymentStrictReceiveNoTrust", "pathPaymentStrictReceiveNotAuthorized", "pathPaymentStrictReceiveLineFull",
  "pathPaymentStrictReceiveNoIssuer", "pathPaymentStrictReceiveTooFewOffers", "pathPaymentStrictReceiveOfferCrossSelf",
  "pathPaymentStrictReceiveOverSendmax", "manageSellOfferSuccess", "manageSellOfferMalformed",
  "manageSellOfferSellNoTrust", "manageSellOfferBuyNoTrust", "manageSellOfferSellNotAuthorized",
  "manageSellOfferBuyNotAuthorized", "manageSellOfferLineFull", "manageSellOfferUnderfunded",
  "manageSellOfferCrossSelf", "manageSellOfferSellNoIssuer", "manageSellOfferBuyNoIssuer", "manageSellOfferNotFound",
  "manageSellOfferLowReserve", "setOptionsSuccess", "setOptionsLowReserve", "setOptionsTooManySigners",
  "setOptionsBadFlags", "setOptionsInvalidInflation", "setOptionsCantChange", "setOptionsUnknownFlag",
  "setOptionsThresholdOutOfRange", "setOptionsBadSigner", "setOptionsInvalidHomeDomain",
  "setOptionsAuthRevocableRequired", "changeTrustSuccess", "changeTrustMalformed", "changeTrustNoIssuer",
  "changeTrustInvalidLimit", "changeTrustLowReserve", "changeTrustSelfNotAllowed", "changeTrustTrustLineMissing",
  "changeTrustCannotDelete", "changeTrustNotAuthMaintainLiabilities", "allowTrustSuccess", "allowTrustMalformed",
  "allowTrustNoTrustLine", "allowTrustTrustNotRequired", "allowTrustCantRevoke", "allowTrustSelfNotAllowed",
  "allowTrustLowReserve", "accountMergeSuccess", "accountMergeMalformed", "accountMergeNoAccount",
  "accountMergeImmutableSet", "accountMergeHasSubEntries", "accountMergeSeqnumTooFar", "accountMergeDestFull",
  "accountMergeIsSponsor", "inflationSuccess", "inflationNotTime", "manageDataSuccess", "manageDataNotSupportedYet",
  "manageDataNameNotFound", "manageDataLowReserve", "manageDataInvalidName", "bumpSequenceSuccess",
  "bumpSequenceBadSeq", "manageBuyOfferSuccess", "manageBuyOfferMalformed", "manageBuyOfferSellNoTrust",
  "manageBuyOfferBuyNoTrust", "manageBuyOfferSellNotAuthorized", "manageBuyOfferBuyNotAuthorized",
  "manageBuyOfferLineFull", "manageBuyOfferUnderfunded", "manageBuyOfferCrossSelf", "manageBuyOfferSellNoIssuer",
  "manageBuyOfferBuyNoIssuer", "manageBuyOfferNotFound", "manageBuyOfferLowReserve", "pathPaymentStrictSendSuccess",
  "pathPaymentStrictSendMalformed", "pathPaymentStrictSendUnderfunded", "pathPaymentStrictSendSrcNoTrust",
  "pathPaymentStrictSendSrcNotAuthorized", "pathPaymentStrictSendNoDestination", "pathPaymentStrictSendNoTrust",
  "pathPaymentStrictSendNotAuthorized", "pathPaymentStrictSendLineFull", "pathPaymentStrictSendNoIssuer",
  "pathPaymentStrictSendTooFewOffers", "pathPaymentStrictSendOfferCrossSelf", "pathPaymentStrictSendUnderDestmin",
  "createClaimableBalanceSuccess", "createClaimableBalanceMalformed", "createClaimableBalanceLowReserve",
  "createClaimableBalanceNoTrust", "createClaimableBalanceNotAuthorized", "createClaimableBalanceUnderfunded",
  "claimClaimableBalanceSuccess", "claimClaimableBalanceDoesNotExist", "claimClaimableBalanceCannotClaim",
  "claimClaimableBalanceLineFull", "claimClaimableBalanceNoTrust", "claimClaimableBalanceNotAuthorized",
  "claimClaimableBalanceTrustlineFrozen", "beginSponsoringFutureReservesSuccess",
  "beginSponsoringFutureReservesMalformed", "beginSponsoringFutureReservesAlreadySponsored",
  "beginSponsoringFutureReservesRecursive", "endSponsoringFutureReservesSuccess",
  "endSponsoringFutureReservesNotSponsored", "revokeSponsorshipSuccess", "revokeSponsorshipDoesNotExist",
  "revokeSponsorshipNotSponsor", "revokeSponsorshipLowReserve", "revokeSponsorshipOnlyTransferable",
  "revokeSponsorshipMalformed", "clawbackSuccess", "clawbackMalformed", "clawbackNotClawbackEnabled",
  "clawbackNoTrust", "clawbackUnderfunded", "clawbackClaimableBalanceSuccess", "clawbackClaimableBalanceDoesNotExist",
  "clawbackClaimableBalanceNotIssuer", "clawbackClaimableBalanceNotClawbackEnabled", "setTrustLineFlagsSuccess",
  "setTrustLineFlagsMalformed", "setTrustLineFlagsNoTrustLine", "setTrustLineFlagsCantRevoke",
  "setTrustLineFlagsInvalidState", "setTrustLineFlagsLowReserve", "liquidityPoolDepositSuccess",
  "liquidityPoolDepositMalformed", "liquidityPoolDepositNoTrust", "liquidityPoolDepositNotAuthorized",
  "liquidityPoolDepositUnderfunded", "liquidityPoolDepositLineFull", "liquidityPoolDepositBadPrice",
  "liquidityPoolDepositPoolFull", "liquidityPoolDepositTrustlineFrozen", "liquidityPoolWithdrawSuccess",
  "liquidityPoolWithdrawMalformed", "liquidityPoolWithdrawNoTrust", "liquidityPoolWithdrawUnderfunded",
  "liquidityPoolWithdrawLineFull", "liquidityPoolWithdrawUnderMinimum", "liquidityPoolWithdrawTrustlineFrozen",
  "invokeHostFunctionSuccess", "invokeHostFunctionMalformed", "invokeHostFunctionTrapped",
  "invokeHostFunctionResourceLimitExceeded", "invokeHostFunctionEntryArchived",
  "invokeHostFunctionInsufficientRefundableFee", "extendFootprintTtlSuccess", "extendFootprintTtlMalformed",
  "extendFootprintTtlResourceLimitExceeded", "extendFootprintTtlInsufficientRefundableFee", "restoreFootprintSuccess",
  "restoreFootprintMalformed", "restoreFootprintResourceLimitExceeded", "restoreFootprintInsufficientRefundableFee"
])

/**
 * @since 0.2.0
 * @category models
 */
export type StellarOperationResultCode = typeof StellarOperationResultCode.Type

const isOperationResultCode = Schema.is(StellarOperationResultCode)

/**
 * The node did not take the transaction and asks to send it again later: it already holds a transaction of this
 * account, its queue is full, or it dropped this envelope from its queue less than 10 ledgers ago.
 *
 * @since 0.2.0
 * @category reasons
 */
export class TryAgainLater extends Schema.TaggedError<TryAgainLater>()("TryAgainLater", {}) {}

/**
 * The account paying the fee cannot: its balance, less its reserve, is below the fee (`txInsufficientBalance`). For a
 * fee bump it is the fee source, as the transaction it wraps pays no fee. A validator also answers it when that
 * balance is below the fees of the transactions of the account it already queues, added to this one
 * ([`canAdd`](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L475-L496)).
 *
 * @since 0.3.0
 * @category reasons
 */
export class InsufficientFunds extends Schema.TaggedError<InsufficientFunds>()("InsufficientFunds", {}) {}

/**
 * The sequence number is not the account's next one (`txBadSeq`): it is used, or ahead of the account's.
 *
 * @since 0.3.0
 * @category reasons
 */
export class InvalidNonce extends Schema.TaggedError<InvalidNonce>()("InvalidNonce", {}) {}

/**
 * The node refused the transaction for another reason: `code` is its result code (`txInsufficientFee`,
 * `txTooLate`...), `undefined` when the result XDR cannot be decoded or the code is not listed, and `operations` the
 * result code of each operation when the code is `txFailed`. A validator stops at the first operation it refuses
 * (`TransactionFrame::checkValid` in
 * [stellar-core v30.0.0](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/TransactionFrame.cpp#L1886-L1902)),
 * so the operations after it read as successes although they were not checked.
 *
 * `feeCharged` comes with `txInsufficientFee`, when the node gave it: the lowest fee of the envelope the node would
 * have taken, in stroops, the Soroban resource fee included. It is the fee that replaces the transaction the
 * validator queues for a fee bump
 * ([`canReplaceByFee`](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TransactionQueue.cpp#L231-L264)),
 * and the fee that evicts another transaction from a full queue
 * ([`canAddTx`](https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/TxQueueLimiter.cpp#L163-L170)).
 *
 * `inner` is `true` when the envelope is a fee bump and the node refused the transaction it wraps
 * (`txFeeBumpInnerFailed`): `code` and `operations` are then those of that transaction. Without it, `code` is the one
 * of the envelope itself, which for a fee bump is about its fee source: `txNoAccount` is then the fee source that does
 * not exist, and with `inner` the source account of the transaction
 * ([`FeeBumpTransactionFrame::checkValidImpl`](https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/FeeBumpTransactionFrame.cpp#L287-L350)).
 *
 * @since 0.2.0
 * @category reasons
 */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  code: Schema.UndefinedOr(StellarTransactionResultCode),
  operations: Schema.Array(Schema.UndefinedOr(StellarOperationResultCode)),
  feeCharged: Schema.optional(Schema.BigInt),
  /** @since 0.17.0 */
  inner: Schema.optional(Schema.Boolean)
}) {}

/**
 * Why a node did not accept a transaction, the `reason` of a {@link StellarBroadcastError}, matched with
 * `Effect.catchReason`.
 *
 * @since 0.2.0
 * @category reasons
 */
export const StellarBroadcastReason = Schema.Union([InsufficientFunds, InvalidNonce, TryAgainLater, Refused])

/**
 * @since 0.2.0
 * @category reasons
 */
export type StellarBroadcastReason = typeof StellarBroadcastReason.Type

/**
 * A node did not accept the transaction, for the `reason` it gave: `cause` holds its reply. A failed request stays a
 * `StellarRpcError`.
 *
 * @since 0.2.0
 * @category errors
 */
export class StellarBroadcastError extends Schema.TaggedError<StellarBroadcastError>()("StellarBroadcastError", {
  reason: StellarBroadcastReason,
  cause: Schema.Defect()
}) {}

/**
 * The simulation of the invocation failed: `error` is the node's message, with the contract's diagnostic.
 *
 * @since 0.2.0
 * @category reasons
 */
export class SimulationFailed extends Schema.TaggedError<SimulationFailed>()("SimulationFailed", {
  error: Schema.String
}) {}

/**
 * The invocation needs an authorization entry that no signer covers: its address is a contract, or an account that is
 * neither the signer nor a cosigner with `signAuthEntry`, or its credentials are not `sorobanCredentialsAddress`.
 * Pass the operation with its signed entries.
 *
 * @since 0.2.0
 * @category reasons
 */
export class UnsupportedAuth extends Schema.TaggedError<UnsupportedAuth>()("UnsupportedAuth", {}) {}

/**
 * The invocation touches archived entries, which a `restoreFootprint` operation must restore first: `transactionData`
 * is the base64 `SorobanTransactionData` XDR of that operation's transaction and `minResourceFee` its resource fee in
 * stroops.
 *
 * @since 0.3.0
 * @category reasons
 */
export class RestoreRequired extends Schema.TaggedError<RestoreRequired>()("RestoreRequired", {
  transactionData: Schema.String,
  minResourceFee: Schema.BigInt
}) {}

/**
 * A Soroban invocation could not be prepared for signing, for a `reason` matched with `Effect.catchReason`: `cause`
 * holds the `simulateTransaction` reply, or names the authorization entry no signer covers.
 *
 * @since 0.2.0
 * @category errors
 */
export class StellarSimulationError extends Schema.TaggedError<StellarSimulationError>()("StellarSimulationError", {
  reason: Schema.Union([SimulationFailed, UnsupportedAuth, RestoreRequired]),
  cause: Schema.Defect()
}) {}
