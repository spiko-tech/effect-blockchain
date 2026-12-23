/**
 * Signs v0 transactions with a recent blockhash, broadcasts them and follows them until they are final, on top of
 * {@link SolanaRpc.SolanaRpc}. The relayer keeps no state and `broadcast` is idempotent, as described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#stateless-relayer).
 *
 * `sign` uses neither address lookup tables nor durable nonces. Every transaction starts with the two Compute Budget
 * instructions. The compute unit price sets the priority fee, and the base fee of 5000 lamports per signature is
 * charged on top.
 *
 * | status | meaning | final |
 * |---|---|---|
 * | `Pending` | never returned: a node does not expose the transactions it has not processed | no |
 * | `Included` | in `block`, not finalized or above the last confirmed slot: a fork can still drop it | no |
 * | `Confirmed` | succeeded in `block`, finalized, at or below the last confirmed slot | yes |
 * | `Failed` | failed in `block`, finalized, at or below the last confirmed slot: it paid its fee | yes |
 * | `Expired` | unknown to the node, and its blockhash expired: it can no longer land | yes |
 * | `NotFound` | unknown to the node: not processed yet, dropped, or never sent | no |
 *
 * The `Confirmed` status means finalized: a block at the `processed` or `confirmed` commitment is `Included`. A
 * transaction can land while the block height is at most its `lastValidBlockHeight`. It is `Expired` once a finalized
 * block is above that height and the answering endpoint, at that block's slot or later, does not know it.
 * `fetchTransactionStatus` also follows a durable-nonce transaction signed elsewhere, which does not expire: leave
 * `lastValidBlockHeight` out.
 *
 * A transaction has no sequence number, so two transactions signed from the same instructions with different
 * blockhashes can both land. Sign the instructions again only once `fetchTransactionStatus` has answered `Expired` for
 * every transaction signed before, each read with its own `lastValidBlockHeight` and `blockhashSlot`.
 *
 * `Expired` is a proof only on an endpoint that still holds the slots the transaction could land in: a node forgets a
 * transaction that landed once its ledger no longer holds that slot. With `blockhashSlot`, `fetchTransactionStatus`
 * answers `Expired` only when one endpoint has finalized the block closing the window, does not know the transaction
 * and holds its own ledger from that slot on (`SolanaRpc.getRetainedSignatureStatus`), and `NotFound` otherwise. Without it, an endpoint whose ledger starts
 * later answers `Expired` for a transaction that landed. Three limits remain: a ledger with a gap, as after a restart
 * from a snapshot, reports the slot it starts at; a node that recorded no transaction history for a slot it holds
 * knows none of its transactions; and one URL in front of several nodes can answer the status from a node whose
 * ledger starts after the transaction, and the start of the ledger from another node. A status is only taken from a
 * node whose slot reached the block closing the window, so a node that lags proves nothing.
 *
 * @example
 * ```ts
 * import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
 * import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
 * import type { SolanaSigner } from "@effect-blockchain/solana/SolanaSigner"
 * import type { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
 * import type * as Arr from "effect/Array"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 *
 * declare const signer: SolanaSigner
 * declare const instructions: Arr.NonEmptyReadonlyArray<SolanaRelayer.SolanaInstruction>
 * declare const store: (hash: SolanaTransactionHash, lastValidBlockHeight: bigint) => Effect.Effect<void>
 *
 * const program = Effect.gen(function*() {
 *   const relayer = yield* SolanaRelayer.SolanaRelayer
 *   const { hash, lastValidBlockHeight, signed } = yield* relayer.sign({ signer, instructions })
 *   yield* store(hash, lastValidBlockHeight)
 *   yield* relayer.broadcast({ signed })
 *   // `Expired` ends the wait when the transaction can no longer land, the timeout bounds the rest
 *   return yield* relayer.awaitConfirmation({ hash, lastValidBlockHeight }).pipe(Effect.timeout("5 minutes"))
 * })
 *
 * const RpcLive = SolanaRpc.layerConfig({
 *   network: Config.succeed("Solana"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("SOLANA_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(SolanaRelayer.layer().pipe(Layer.provide(RpcLive), Layer.provide(FetchHttpClient.layer)))
 * )
 * ```
 *
 * @since 0.2.0
 */
import * as Confirmations from "@effect-blockchain/core/Confirmations"
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Options from "@effect-blockchain/core/Options"
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  assertIsSignatureBytes,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE
} from "@solana/kit"
import * as Arr from "effect/Array"
import * as BigInt_ from "effect/BigInt"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Order from "effect/Order"
import type * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as RpcMethods from "./internal/rpcMethods.ts"
import { SolanaAddress } from "./SolanaAddress.ts"
import * as SolanaRpc from "./SolanaRpc.ts"
import { type SolanaSigner, SolanaSignerError } from "./SolanaSigner.ts"
import { SolanaTransactionHash } from "./SolanaTransactionHash.ts"
import { SolanaWireTransaction } from "./SolanaWireTransaction.ts"

/**
 * Where a transaction stands, by `_tag`: see the module's table. `block` is the slot holding it, and `reason` the
 * transaction error as the node returns it.
 *
 * @since 0.2.0
 * @category models
 */
export type SolanaTransactionStatus =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Included"; readonly block: bigint }
  | { readonly _tag: "Confirmed"; readonly block: bigint }
  | { readonly _tag: "Failed"; readonly block: bigint; readonly reason: SolanaRpc.SolanaTransactionError }
  | { readonly _tag: "Expired" }
  | { readonly _tag: "NotFound" }

/**
 * The transaction to look up: its `hash` (its first signature), and the `lastValidBlockHeight` and `blockhashSlot`
 * returned with its recent blockhash. Without `lastValidBlockHeight`, an unknown transaction is `NotFound`, never
 * `Expired`. With `blockhashSlot`, it is `Expired` only on an endpoint whose ledger holds every slot from that one on:
 * see the module header. `includedAt` is the slot an earlier read saw the transaction in: with it, a node that does
 * not know the transaction and has not reached that slot answers `Included` at that slot again, as its answer does
 * not tell that the transaction left its block.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaTransactionStatusOptions {
  readonly hash: SolanaTransactionHash
  readonly lastValidBlockHeight?: bigint | undefined
  readonly blockhashSlot?: bigint | undefined
  /** @since 0.15.0 */
  readonly includedAt?: bigint | undefined
}

/**
 * An account an instruction reads, `writable` when the instruction changes it and `signer` when it must sign the
 * transaction.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaAccountMeta {
  readonly address: SolanaAddress
  readonly signer?: boolean | undefined
  readonly writable?: boolean | undefined
}

/**
 * An instruction of a transaction: the program to call, the accounts it takes, in the program's order, and its `data`
 * as the program encodes it.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaInstruction {
  readonly programAddress: SolanaAddress
  readonly accounts?: ReadonlyArray<SolanaAccountMeta> | undefined
  readonly data?: Uint8Array | undefined
}

/**
 * A transaction signed by {@link SolanaRelayer.sign}: `signed` is the base64 wire transaction `broadcast` takes,
 * `hash` the signature of its `signer` and `lastValidBlockHeight` the last block height it can land at.
 * `blockhashSlot` is the slot its blockhash was read at, which the transaction can only land after: it is `undefined`
 * when `sign` was given a `blockhash` without its `slot`.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaSignedTransaction {
  readonly hash: SolanaTransactionHash
  readonly signed: SolanaWireTransaction
  readonly lastValidBlockHeight: bigint
  readonly blockhashSlot?: bigint | undefined
}

/**
 * The blockhash a transaction is signed with, as `getLatestBlockhash` returns it. `slot` is optional: without it the
 * signed transaction has no `blockhashSlot`.
 *
 * @since 0.14.0
 * @category models
 */
export interface SolanaBlockhash {
  readonly blockhash: string
  readonly lastValidBlockHeight: bigint
  readonly slot?: bigint | undefined
}

/**
 * The node does not know the transaction's blockhash: it has expired, or the node is behind the one that returned
 * it. Past `lastValidBlockHeight`, sign the transaction again.
 *
 * @since 0.2.0
 * @category reasons
 */
export class BlockhashNotFound extends Schema.TaggedError<BlockhashNotFound>()("BlockhashNotFound", {}) {}

/**
 * The signer cannot pay the transaction fee: its balance is too low, or it holds no account.
 *
 * @since 0.3.0
 * @category reasons
 */
export class InsufficientFunds extends Schema.TaggedError<InsufficientFunds>()("InsufficientFunds", {}) {}

const TransactionError: Schema.Codec<SolanaRpc.SolanaTransactionError> = Schema.toType(RpcMethods.TransactionError)

/**
 * The node simulated the transaction and it failed: `error` is the transaction error and `logs` the program logs up
 * to it.
 *
 * @since 0.2.0
 * @category reasons
 */
export class SimulationFailed extends Schema.TaggedError<SimulationFailed>()("SimulationFailed", {
  error: TransactionError,
  logs: Schema.Array(Schema.String)
}) {}

/**
 * Why a node refused a transaction, the `reason` of a {@link SolanaBroadcastError}, matched with `Effect.catchReason`.
 *
 * @since 0.2.0
 * @category reasons
 */
export const SolanaBroadcastReason = Schema.Union([BlockhashNotFound, InsufficientFunds, SimulationFailed])

/**
 * @since 0.2.0
 * @category reasons
 */
export type SolanaBroadcastReason = typeof SolanaBroadcastReason.Type

/**
 * A node refused the transaction at its preflight simulation for a `reason` the sender can act on: `cause` is the
 * {@link SolanaRpc.SolanaRpcError} holding the node's message. Any other refusal stays a `SolanaRpcError`.
 *
 * @since 0.2.0
 * @category errors
 */
export class SolanaBroadcastError extends Schema.TaggedError<SolanaBroadcastError>()("SolanaBroadcastError", {
  reason: SolanaBroadcastReason,
  cause: Schema.Defect()
}) {}

/**
 * Why a transaction cannot be signed as it would run, the `reason` of a {@link SolanaSimulationError}, matched with
 * `Effect.catchReason`.
 *
 * @since 0.3.0
 * @category reasons
 */
export const SolanaSimulationReason = Schema.Union([SimulationFailed])

/**
 * @since 0.3.0
 * @category reasons
 */
export type SolanaSimulationReason = typeof SolanaSimulationReason.Type

/**
 * The simulation {@link SolanaRelayer.estimateFees} and {@link SolanaRelayer.sign} run to estimate the compute unit
 * limit shows the transaction would fail, for `reason`: `cause` holds the `simulateTransaction` reply. Nothing was
 * signed.
 *
 * @since 0.3.0
 * @category errors
 */
export class SolanaSimulationError extends Schema.TaggedError<SolanaSimulationError>()("SolanaSimulationError", {
  reason: SolanaSimulationReason,
  cause: Schema.Defect()
}) {}

/**
 * The fees of a transaction: `computeUnitPrice`, in micro-lamports per compute unit, sets its priority fee.
 *
 * @since 0.3.0
 * @category fees
 */
export interface SolanaFees {
  readonly computeUnitPrice: bigint
}

/**
 * What a fee strategy prices a transaction from: the `getRecentPrioritizationFees` of the accounts it writes to.
 *
 * @since 0.3.0
 * @category fees
 */
export interface SolanaFeeEstimate {
  readonly prioritizationFees: ReadonlyArray<SolanaRpc.SolanaPrioritizationFee>
}

/**
 * The compute budget of a transaction, as {@link SolanaRelayer.estimateFees} returns it and {@link SolanaRelayer.sign}
 * takes it: `computeUnitLimit` is the most compute units the transaction may consume, and `fees` prices each of them.
 *
 * @example
 * ```ts
 * import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
 * import type { SolanaSigner } from "@effect-blockchain/solana/SolanaSigner"
 * import type * as Arr from "effect/Array"
 * import * as Effect from "effect/Effect"
 *
 * declare const signer: SolanaSigner
 * declare const instructions: Arr.NonEmptyReadonlyArray<SolanaRelayer.SolanaInstruction>
 *
 * const program = Effect.gen(function*() {
 *   const relayer = yield* SolanaRelayer.SolanaRelayer
 *   // simulated from the address: instructions that would fail stop here, before anything is signed
 *   const budget = yield* relayer.estimateFees({ address: signer.address, instructions })
 *   return yield* relayer.sign({ signer, instructions, ...budget })
 * })
 * ```
 *
 * @since 0.14.0
 * @category fees
 */
export interface SolanaComputeBudget {
  readonly fees: SolanaFees
  readonly computeUnitLimit: number
}

/**
 * @since 0.2.0
 * @category services
 */
export class SolanaRelayer extends Context.Service<SolanaRelayer, {
  /**
   * The compute budget `sign` would use for the same `instructions` paid by the account at `signer.address` or
   * `address`: the `fees` of the layer's fee strategy, and the units a simulation consumed times the layer's
   * `computeUnitMultiplier`, at most 1 400 000. The simulation runs at `confirmed` commitment without checking
   * signatures, so no signer is needed, and instructions that would fail fail with a `SimulationFailed` reason.
   *
   * @since 0.14.0
   */
  readonly estimateFees: (
    options: ({ readonly signer: SolanaSigner } | { readonly address: SolanaAddress }) & {
      readonly instructions: Arr.NonEmptyReadonlyArray<SolanaInstruction>
    }
  ) => Effect.Effect<SolanaComputeBudget, SolanaRpc.SolanaRpcError | SolanaSignerError | SolanaSimulationError>
  /**
   * Signs a v0 transaction of `instructions` without sending it: `signer` pays its fee and signs first, `cosigners`
   * are the other accounts the instructions mark as signer. A missing `blockhash` is the latest one at `confirmed`
   * commitment, and a missing `computeUnitLimit` or `fees` is the one of `estimateFees`. With the `computeUnitLimit`
   * and the `fees` of `estimateFees`, the blockhash is the only read left, and with a `blockhash` too `sign` sends no
   * request. The slot of the blockhash is returned as `blockhashSlot`.
   */
  readonly sign: (options: {
    readonly signer: SolanaSigner
    readonly cosigners?: ReadonlyArray<SolanaSigner> | undefined
    readonly instructions: Arr.NonEmptyReadonlyArray<SolanaInstruction>
    readonly blockhash?: SolanaBlockhash | undefined
    readonly fees?: SolanaFees | undefined
    readonly computeUnitLimit?: number | undefined
  }) => Effect.Effect<SolanaSignedTransaction, SolanaRpc.SolanaRpcError | SolanaSignerError | SolanaSimulationError>
  /**
   * Sends a signed transaction with `sendTransaction` and returns its hash. The node simulates it first at
   * `confirmed` commitment, then rebroadcasts it to the leaders until its blockhash expires (the node's default
   * `maxRetries`). Sending the same bytes again is safe: a node that already holds the transaction answers its hash,
   * and a node answering that it has already processed it, or that its blockhash expired after it landed, is a
   * success.
   */
  readonly broadcast: (options: {
    readonly signed: SolanaWireTransaction
  }) => Effect.Effect<SolanaTransactionHash, SolanaBroadcastError | SolanaRpc.SolanaRpcError>
  /**
   * The status of the transaction as the answering endpoint sees it. An endpoint behind the head, or one that never
   * received the transaction, answers `NotFound` for a transaction another one has in a block.
   */
  readonly fetchTransactionStatus: (
    options: SolanaTransactionStatusOptions
  ) => Effect.Effect<SolanaTransactionStatus, SolanaRpc.SolanaRpcError>
  /**
   * Reads {@link fetchTransactionStatus} on `poll` until it is `Confirmed`, `Failed` or `Expired`, and returns it.
   * `NotFound` keeps polling, so bound the wait with a timeout. `poll` and errors work as in
   * {@link Confirmations.awaitConfirmation}.
   */
  readonly awaitConfirmation: (
    options: SolanaTransactionStatusOptions & { readonly poll?: Schedule.Schedule<unknown> | undefined }
  ) => Effect.Effect<SolanaTransactionStatus, SolanaRpc.SolanaRpcError>
}>()("@effect-blockchain/solana/SolanaRelayer") {}

/**
 * The default `poll` spacing of {@link SolanaRelayer.Service.awaitConfirmation}: 10 seconds.
 *
 * @since 0.3.0
 * @category constants
 */
export const DEFAULT_POLL_INTERVAL: Duration.Duration = Confirmations.DEFAULT_POLL_INTERVAL

// a slot reports the lowest price that landed in it, 0 as soon as one transaction paid none: any price above 0 is
// ordered before those transactions
const PRIORITY_FEE_FLOOR = BigInt(1)

/**
 * The library's fee strategy: the compute unit price is the 75th percentile of the recent slots' prioritization fees,
 * at least 1 micro-lamport.
 *
 * @since 0.2.0
 * @category fees
 */
export const defaultFees = ({ prioritizationFees }: SolanaFeeEstimate): SolanaFees => {
  const sorted = Arr.sort(prioritizationFees.map(({ prioritizationFee }) => prioritizationFee), Order.BigInt)
  return {
    computeUnitPrice: BigInt_.max(sorted[Math.floor(sorted.length * 0.75)] ?? PRIORITY_FEE_FLOOR, PRIORITY_FEE_FLOOR)
  }
}

const COMPUTE_BUDGET_PROGRAM = SolanaAddress.make("ComputeBudget111111111111111111111111111111")

// the most a transaction can ask for, and what the simulation runs with
const MAX_COMPUTE_UNITS = 1_400_000

// `getRecentPrioritizationFees` takes at most 128 addresses
const MAX_FEE_ADDRESSES = 128

// with `replaceRecentBlockhash`, the node simulates with its own latest blockhash in place of the message's one
// (`simulate_transaction` in https://github.com/anza-xyz/agave/blob/v3.1.10/rpc/src/rpc.rs), so the simulated message
// holds 32 zero bytes and the estimation reads no blockhash
const SIMULATION_LIFETIME = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: BigInt(0) }

// `@solana/kit` writes canonical base64
const toWire = (transaction: Parameters<typeof getBase64EncodedWireTransaction>[0]): SolanaWireTransaction =>
  SolanaWireTransaction.make(getBase64EncodedWireTransaction(transaction), { disableChecks: true })

const invalid = (message: string) => Effect.fail(new SolanaSignerError({ cause: new Error(message) }))

// `SetComputeUnitLimit` (discriminator 2, u32) and `SetComputeUnitPrice` (discriminator 3, u64), little-endian. The
// values are checked first: `DataView` wraps an out-of-range number and throws on an out-of-range bigint
const computeBudget = (
  limit: number,
  price: bigint
): Effect.Effect<ReadonlyArray<SolanaInstruction>, SolanaSignerError> => {
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_COMPUTE_UNITS) {
    return invalid(`computeUnitLimit ${limit} is not an integer from 0 to ${MAX_COMPUTE_UNITS}`)
  }
  if (BigInt.asUintN(64, price) !== price) return invalid(`computeUnitPrice ${price} is not a u64`)
  const unitLimit = new DataView(new ArrayBuffer(5))
  unitLimit.setUint8(0, 2)
  unitLimit.setUint32(1, limit, true)
  const unitPrice = new DataView(new ArrayBuffer(9))
  unitPrice.setUint8(0, 3)
  unitPrice.setBigUint64(1, price, true)
  return Effect.succeed([
    { programAddress: COMPUTE_BUDGET_PROGRAM, data: new Uint8Array(unitLimit.buffer) },
    { programAddress: COMPUTE_BUDGET_PROGRAM, data: new Uint8Array(unitPrice.buffer) }
  ])
}

const roleOf = ({ signer = false, writable = false }: SolanaAccountMeta) =>
  signer
    ? (writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER)
    : (writable ? AccountRole.WRITABLE : AccountRole.READONLY)

const compile = (
  signer: SolanaAddress,
  lifetime: SolanaBlockhash,
  instructions: ReadonlyArray<SolanaInstruction>
) =>
  Effect.try({
    try: () =>
      compileTransaction(pipe(
        createTransactionMessage({ version: 0 }),
        (message) => setTransactionMessageFeePayer(address(signer), message),
        (message) =>
          setTransactionMessageLifetimeUsingBlockhash({
            blockhash: blockhash(lifetime.blockhash),
            lastValidBlockHeight: lifetime.lastValidBlockHeight
          }, message),
        (message) =>
          appendTransactionMessageInstructions(
            instructions.map(({ accounts = [], data, programAddress }) => ({
              programAddress: address(programAddress),
              accounts: accounts.map((account) => ({ address: address(account.address), role: roleOf(account) })),
              ...(data === undefined ? {} : { data })
            })),
            message
          )
      )),
    catch: (cause) => new SolanaSignerError({ cause })
  })

const LayerOptions = Schema.Struct({
  confirmations: Schema.optional(Options.NonNegativeInt),
  computeUnitMultiplier: Schema.optional(Options.Multiplier)
})

/**
 * Builds a {@link SolanaRelayer} over the provided {@link SolanaRpc.SolanaRpc}. `confirmations` overrides the
 * network's default, as in `SolanaIndexer.layer`: both agree on the last confirmed slot. `fees` (default
 * {@link defaultFees}) prices the transactions signed without `fees`, and `computeUnitMultiplier` (default 1.2, at
 * least 1) is the margin applied to a simulated compute unit limit. Fails with a `Config.ConfigError` naming the
 * option when an option is out of its range.
 *
 * @since 0.2.0
 * @category layers
 */
export const layer = (options: {
  readonly confirmations?: number | undefined
  readonly fees?: ((estimate: SolanaFeeEstimate) => SolanaFees) | undefined
  readonly computeUnitMultiplier?: number | undefined
} = {}): Layer.Layer<SolanaRelayer, Config.ConfigError, SolanaRpc.SolanaRpc> =>
  Layer.effect(
    SolanaRelayer,
    Effect.gen(function*() {
      yield* Options.validateLayer(LayerOptions, options)
      const rpc = yield* SolanaRpc.SolanaRpc
      const confirmations = options.confirmations ?? rpc.network.confirmations
      const recordSign = Confirmations.recordOutcome(Confirmations.signsMetric, rpc.network.name)
      const recordBroadcast = Confirmations.recordOutcome(Confirmations.broadcastsMetric, rpc.network.name)
      const build = (
        payer: SolanaAddress,
        lifetime: SolanaBlockhash,
        instructions: ReadonlyArray<SolanaInstruction>,
        budget: SolanaComputeBudget
      ) =>
        Effect.flatMap(
          computeBudget(budget.computeUnitLimit, budget.fees.computeUnitPrice),
          (prefix) => compile(payer, lifetime, [...prefix, ...instructions])
        )
      // the compute budget of `instructions` paid by `payer`: only the missing values are read from the node
      const budgetOf = Effect.fnUntraced(function*(
        payer: SolanaAddress,
        instructions: ReadonlyArray<SolanaInstruction>,
        given: { readonly [K in keyof SolanaComputeBudget]?: SolanaComputeBudget[K] | undefined }
      ) {
        const writable = Arr.dedupe([
          payer,
          ...instructions.flatMap(({ accounts = [] }) =>
            accounts.filter((account) => account.writable === true).map((account) => account.address)
          )
        ])
        const fees = given.fees ?? (options.fees ?? defaultFees)({
          prioritizationFees: yield* rpc.getRecentPrioritizationFees({
            addresses: writable.slice(0, MAX_FEE_ADDRESSES)
          })
        })
        if (given.computeUnitLimit !== undefined) return { fees, computeUnitLimit: given.computeUnitLimit }
        const simulation = yield* rpc.simulateTransaction({
          transaction: toWire(
            yield* build(payer, SIMULATION_LIFETIME, instructions, { fees, computeUnitLimit: MAX_COMPUTE_UNITS })
          ),
          commitment: "confirmed",
          sigVerify: false,
          replaceRecentBlockhash: true
        })
        if (simulation.err !== null) {
          return yield* new SolanaSimulationError({
            reason: new SimulationFailed({ error: simulation.err, logs: simulation.logs ?? [] }),
            cause: new Error(`simulateTransaction answered ${JSON.stringify(simulation.err)}`)
          })
        }
        const units = Number(simulation.unitsConsumed ?? MAX_COMPUTE_UNITS)
        return {
          fees,
          computeUnitLimit: Math.min(MAX_COMPUTE_UNITS, Math.ceil(units * (options.computeUnitMultiplier ?? 1.2)))
        }
      })
      const estimateFees = Effect.fn("SolanaRelayer.estimateFees")(
        function*({ instructions, ...payer }: Parameters<SolanaRelayer["Service"]["estimateFees"]>[0]) {
          const budget = yield* budgetOf("signer" in payer ? payer.signer.address : payer.address, instructions, {})
          // checks the values of a fee strategy as `sign` would
          yield* computeBudget(budget.computeUnitLimit, budget.fees.computeUnitPrice)
          return budget
        }
      )
      const sign = Effect.fn("SolanaRelayer.sign")(
        function*(
          { cosigners = [], instructions, signer, ...given }: Parameters<SolanaRelayer["Service"]["sign"]>[0]
        ) {
          const { budget, lifetime } = yield* Effect.all({
            lifetime: given.blockhash === undefined
              ? rpc.getLatestBlockhash({ commitment: "confirmed" })
              : Effect.succeed(given.blockhash),
            budget: budgetOf(signer.address, instructions, given)
          }, { concurrency: "unbounded" })
          const compiled = yield* build(signer.address, lifetime, instructions, budget)
          const message = Uint8Array.from(compiled.messageBytes)
          const required = Object.keys(compiled.signatures)
          const signatures = yield* Effect.forEach(required, (account) => {
            const found = [signer, ...cosigners].find((candidate) => candidate.address === account)
            return found === undefined
              ? invalid(`no signer for ${account}`)
              : Effect.flatMap(found.signTransactionMessage(message), (signature) =>
                Effect.try({
                  try: () => {
                    assertIsSignatureBytes(signature)
                    return signature
                  },
                  catch: (cause) => new SolanaSignerError({ cause })
                }))
          }, { concurrency: "unbounded" })
          const transaction = { ...compiled, signatures: Object.fromEntries(Arr.zip(required, signatures)) }
          return {
            hash: SolanaTransactionHash.make(getSignatureFromTransaction(transaction)),
            signed: toWire(transaction),
            lastValidBlockHeight: lifetime.lastValidBlockHeight,
            blockhashSlot: lifetime.slot
          }
        }
      )
      const broadcast = Effect.fn("SolanaRelayer.broadcast")(
        function*({ signed }: { readonly signed: SolanaWireTransaction }) {
          // the blockhash is read at `confirmed`: a preflight at the default `finalized` would not know it yet
          const sent = yield* Effect.result(
            rpc.sendTransaction({ transaction: signed, preflightCommitment: "confirmed" })
          )
          if (sent._tag === "Success") return sent.success
          const cause = sent.failure
          if (cause.code !== SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE) {
            return yield* cause
          }
          // the JSON-RPC error only carries a message: the simulation run again returns the transaction error
          const { err, logs } = yield* rpc.simulateTransaction({
            transaction: signed,
            commitment: "confirmed",
            sigVerify: true
          })
          if (err === null) return yield* cause
          const hash = SolanaTransactionHash.make(
            getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(signed)))
          )
          if (err === "AlreadyProcessed") return hash
          if (err === "BlockhashNotFound") {
            // the blockhash is checked before the status cache (`check_transactions` in
            // https://github.com/anza-xyz/agave/blob/v3.1.10/runtime/src/bank/check_transactions.rs): a transaction
            // that landed answers `BlockhashNotFound` once its blockhash has expired, and only its status tells
            const { value } = yield* rpc.getSignatureStatuses({ signatures: [hash], searchTransactionHistory: true })
            if ((value[0] ?? null) !== null) return hash
          }
          const reason = err === "BlockhashNotFound"
            ? new BlockhashNotFound()
            // `AccountNotFound` is the fee payer's: the only account a transaction needs to exist
            : err === "InsufficientFundsForFee" || err === "AccountNotFound"
            ? new InsufficientFunds()
            : new SimulationFailed({ error: err, logs: logs ?? [] })
          return yield* new SolanaBroadcastError({ reason, cause })
        }
      )
      const fetchTransactionStatus = Effect.fn("SolanaRelayer.fetchTransactionStatus")(
        function*({ blockhashSlot, hash, includedAt, lastValidBlockHeight }: SolanaTransactionStatusOptions) {
          // read before the status: a finalized block above `lastValidBlockHeight` closes the transaction's window
          const closing = lastValidBlockHeight === undefined
            ? undefined
            : yield* rpc.getEpochInfo({ commitment: "finalized" }).pipe(
              Effect.map((finalized) =>
                finalized.blockHeight > lastValidBlockHeight ? finalized.absoluteSlot : undefined
              )
            )
          // the node's status cache only covers recent slots: without the history, an old transaction would be unknown
          const { slot, value } = yield* rpc.getSignatureStatuses({
            signatures: [hash],
            searchTransactionHistory: true
          })
          let status = value[0] ?? null
          if (status === null) {
            // `slot` is the one of the node that answered: behind the block of the transaction, it has not seen it yet
            if (includedAt !== undefined && slot < includedAt) return { _tag: "Included", block: includedAt } as const
            // the two reads can come from different nodes: the status proves the transaction is in none of the blocks
            // of its window only when the node answering it, at `slot`, had reached the block closing that window
            if (closing === undefined || slot < closing) return { _tag: "NotFound" } as const
            if (blockhashSlot === undefined) return { _tag: "Expired" } as const
            // and only when that node still holds the window: read again, with its lowest slot, on one endpoint. An
            // endpoint that cannot answer these reads proves nothing. Its finalized slot must have reached the closing
            // block: a processed slot can be on a fork that is dropped, where the window is not closed. The status of
            // this second read must come from a node at that block too: one URL can answer it from a node behind
            const retained = yield* rpc.getRetainedSignatureStatus({ signature: hash }).pipe(
              Effect.catchIf((error) => !JsonRpc.isTransient(error.reason), () => Effect.succeed(undefined))
            )
            if (retained === undefined) return { _tag: "NotFound" } as const
            if (retained.value === null) {
              return retained.finalizedSlot >= closing && retained.slot >= closing &&
                  retained.lowestSlot !== undefined && retained.lowestSlot <= blockhashSlot
                ? { _tag: "Expired" } as const
                : { _tag: "NotFound" } as const
            }
            status = retained.value
          }
          const block = status.slot
          if (status.confirmationStatus !== "finalized") return { _tag: "Included", block } as const
          // read after the status: a finalized slot older than the transaction's could only delay `Confirmed`
          if (
            block > Confirmations.lastConfirmedBlock(yield* rpc.getSlot({ commitment: "finalized" }), confirmations)
          ) {
            return { _tag: "Included", block } as const
          }
          return status.err === null
            ? { _tag: "Confirmed", block } as const
            : { _tag: "Failed", block, reason: status.err } as const
        }
      )
      return SolanaRelayer.of({
        estimateFees,
        sign: (options) => sign(options).pipe(recordSign),
        broadcast: (options) => broadcast(options).pipe(recordBroadcast),
        fetchTransactionStatus,
        awaitConfirmation: ({ poll, ...transaction }) =>
          Confirmations.awaitConfirmation({
            fetch: fetchTransactionStatus(transaction),
            isFinal: Confirmations.isFinal,
            poll
          }).pipe(Effect.withSpan("SolanaRelayer.awaitConfirmation"))
      })
    })
  )

/**
 * Builds a {@link SolanaRelayer} like {@link layer}, reading `confirmations` and `computeUnitMultiplier` from
 * `Config`. The fee strategy is {@link defaultFees}.
 *
 * @example
 * ```ts
 * import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
 * import * as Config from "effect/Config"
 *
 * const RelayerLive = SolanaRelayer.layerConfig({ confirmations: Config.Int("SOLANA_CONFIRMATIONS") })
 * ```
 *
 * @since 0.3.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<Omit<NonNullable<Parameters<typeof layer>[0]>, "fees">>
): Layer.Layer<SolanaRelayer, Config.ConfigError, SolanaRpc.SolanaRpc> =>
  Layer.unwrap(Effect.map(Config.unwrap(options), layer))
