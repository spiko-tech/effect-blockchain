/**
 * Signs EIP-1559 transactions, broadcasts them and follows them until they are final, on top of
 * {@link EvmRpc.EvmRpc}. The relayer keeps no state and `broadcast` is idempotent, as described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#stateless-relayer).
 *
 * Fees come from `eth_feeHistory` and cover execution only: a rollup charges its L1 data fee on top. `estimateFees`
 * returns the `gas` and `fees` that `sign` takes, and `sign` given `nonce`, `gas` and `fees` sends no request.
 * A transaction without `to` creates a contract from the init code in `data`.
 *
 * To replace a pending transaction, call `sign` with its `nonce` and `gas`, and with `maxFeePerGas` and
 * `maxPriorityFeePerGas` each 10% above its own, rounded up, and at least 1 wei above. That is always enough for
 * go-ethereum, Bor, reth, Erigon and Nethermind, which refuse with `ReplacementUnderpriced` a fee under 110% of the
 * pending one, rounded down, or a fee that does not rise (geth's default `txpool.pricebump`,
 * `core/txpool/legacypool/list.go`). Take the fees of a new `estimateFees` where they are higher. Either transaction
 * can land until one is `Confirmed` or `Failed`, so keep following both hashes. What each client answers to a
 * broadcast is in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#evm-clients).
 *
 * | status | meaning | final |
 * |---|---|---|
 * | `Pending` | known to the node, not in a block | no |
 * | `Included` | in `block`, above the last confirmed block: a reorganisation can still move or drop it | no |
 * | `Confirmed` | succeeded in `block`, at or below the last confirmed block | yes |
 * | `Failed` | reverted in `block`, at or below the last confirmed block | yes |
 * | `NotFound` | unknown to the node: dropped, not propagated yet, or never sent | no |
 *
 * @example
 * ```ts
 * import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
 * import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
 * import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
 * import type { EvmSigner } from "@effect-blockchain/evm/EvmSigner"
 * import type { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 *
 * declare const signer: EvmSigner
 * declare const to: EvmAddress
 * declare const store: (hash: EvmTransactionHash, nonce: bigint) => Effect.Effect<void>
 *
 * const program = Effect.gen(function*() {
 *   const relayer = yield* EvmRelayer.EvmRelayer
 *   const { hash, nonce, signed } = yield* relayer.sign({ signer, to, value: BigInt(1) })
 *   yield* store(hash, nonce)
 *   yield* relayer.broadcast({ signed })
 *   // `NotFound` keeps polling: the timeout bounds the wait
 *   return yield* relayer.awaitConfirmation({ hash }).pipe(Effect.timeout("10 minutes"))
 * })
 *
 * const RpcLive = EvmRpc.layerConfig({
 *   network: Config.succeed("Ethereum"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("ETHEREUM_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(EvmRelayer.layer().pipe(Layer.provide(RpcLive), Layer.provide(FetchHttpClient.layer)))
 * )
 * ```
 *
 * @since 0.3.0
 */
import * as Confirmations from "@effect-blockchain/core/Confirmations"
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Options from "@effect-blockchain/core/Options"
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
import { keccak256 } from "viem"
import type { EvmAddress } from "./EvmAddress.ts"
import type { EvmHexData } from "./EvmHexData.ts"
import * as EvmRpc from "./EvmRpc.ts"
import type { EvmSigner, EvmSignerError } from "./EvmSigner.ts"
import { EvmTransactionHash } from "./EvmTransactionHash.ts"
import { isCreationWithoutInitCode, MISSING_INIT_CODE } from "./internal/creation.ts"

/**
 * Where a transaction stands, by `_tag`: see the module's table. `block` is the block holding it. `reason` is always
 * `undefined`: a receipt does not carry the revert data.
 *
 * @since 0.3.0
 * @category models
 */
export type EvmTransactionStatus =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Included"; readonly block: bigint }
  | { readonly _tag: "Confirmed"; readonly block: bigint }
  | { readonly _tag: "Failed"; readonly block: bigint; readonly reason: undefined }
  | { readonly _tag: "NotFound" }

/**
 * The transaction to look up: its `hash`.
 *
 * @since 0.4.0
 * @category models
 */
export interface EvmTransactionStatusOptions {
  readonly hash: EvmTransactionHash
}

/**
 * The fees of an EIP-1559 transaction, in wei per gas: the most it pays in total, and the part of it offered to the
 * block producer above the base fee.
 *
 * @since 0.3.0
 * @category models
 */
export interface EvmFees {
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
}

/**
 * What a fee strategy decides from, read with `eth_feeHistory` over the last 10 blocks: `baseFeePerGas` is the base
 * fee of the next block and `rewards` holds, per block from the oldest, the priority fee paid at the 25th, 50th and
 * 75th percentiles of its gas. A node may return fewer blocks or no `rewards`, and an empty block reports zeros.
 * `minimumPriorityFeePerGas` is the lowest priority fee the nodes of the network take, on the networks where the
 * library knows one: 25 gwei on `Polygon` and `PolygonAmoy`.
 *
 * @since 0.3.0
 * @category models
 */
export interface EvmFeeEstimate {
  readonly baseFeePerGas: bigint
  readonly rewards: ReadonlyArray<ReadonlyArray<bigint>>
  readonly minimumPriorityFeePerGas?: bigint | undefined
}

/**
 * A transaction signed by {@link EvmRelayer.sign}: `signed` is what `broadcast` takes, `hash` its transaction hash
 * and `nonce` the nonce it uses.
 *
 * @since 0.3.0
 * @category models
 */
export interface EvmSignedTransaction {
  readonly hash: EvmTransactionHash
  readonly signed: EvmHexData
  readonly nonce: bigint
}

/**
 * The simulation of the call failed: `error` is the node's message, with the revert reason when the node gives it.
 *
 * @since 0.4.0
 * @category reasons
 */
export class SimulationFailed extends Schema.TaggedError<SimulationFailed>()("SimulationFailed", {
  error: Schema.String
}) {}

/**
 * The transaction has neither `to` nor `data`. A node takes it as the creation of an account without code, which
 * keeps its `value`: the library reads it as a call whose `to` is missing. No request was sent.
 *
 * @since 0.16.0
 * @category reasons
 */
export class MissingInitCode extends Schema.TaggedError<MissingInitCode>()("MissingInitCode", {}) {}

/**
 * The simulation of the creation succeeded and left no code: its init code returns nothing. Such a transaction
 * lands with status 1, a `contractAddress` in its receipt and no contract.
 *
 * @since 0.16.0
 * @category reasons
 */
export class NoCodeDeployed extends Schema.TaggedError<NoCodeDeployed>()("NoCodeDeployed", {}) {}

/**
 * A transaction could not be prepared for signing, for a `reason` matched with `Effect.catchReason`. `cause` is the
 * {@link EvmRpc.EvmRpcError} of the refused `eth_estimateGas` for `SimulationFailed`, and a sentence for the two
 * reasons the library gives by itself.
 *
 * @since 0.4.0
 * @category errors
 */
export class EvmSimulationError extends Schema.TaggedError<EvmSimulationError>()("EvmSimulationError", {
  reason: Schema.Union([SimulationFailed, MissingInitCode, NoCodeDeployed]),
  cause: Schema.Defect()
}) {}

/**
 * The sender's nonce is already used by a transaction in a block, and the node does not know this one: another
 * transaction took its place.
 *
 * @since 0.4.0
 * @category reasons
 */
export class InvalidNonce extends Schema.TaggedError<InvalidNonce>()("InvalidNonce", {}) {}

/**
 * The node's pool holds another transaction at this nonce and the fees do not exceed its fees enough to replace it.
 *
 * @since 0.3.0
 * @category reasons
 */
export class ReplacementUnderpriced
  extends Schema.TaggedError<ReplacementUnderpriced>()("ReplacementUnderpriced", {})
{}

/**
 * The fees are below what the node accepts: `maxFeePerGas` under the base fee, or a priority fee under its minimum.
 *
 * @since 0.3.0
 * @category reasons
 */
export class FeeTooLow extends Schema.TaggedError<FeeTooLow>()("FeeTooLow", {}) {}

/**
 * The sender's balance does not cover `value` plus `gas` times `maxFeePerGas`.
 *
 * @since 0.3.0
 * @category reasons
 */
export class InsufficientFunds extends Schema.TaggedError<InsufficientFunds>()("InsufficientFunds", {}) {}

/**
 * The nonce is further above the sender's next nonce than the node queues: a Nitro sequencer queues none, and Erigon
 * and Besu bound the distance. The transaction is accepted once the nonces below it are used.
 *
 * @since 0.15.0
 * @category reasons
 */
export class NonceTooHigh extends Schema.TaggedError<NonceTooHigh>()("NonceTooHigh", {}) {}

/**
 * The node's pool has no room for the transaction: the pool is full, or the sender has reached the number of
 * transactions the node keeps for one account. The transaction is accepted once the pool has room.
 *
 * @since 0.15.0
 * @category reasons
 */
export class PoolFull extends Schema.TaggedError<PoolFull>()("PoolFull", {}) {}

/**
 * `gas` times `maxFeePerGas` is above the fee the node accepts over RPC, 1 ether by default on go-ethereum
 * (`rpc.txfeecap`). The same node refuses the same transaction until its fee is lowered.
 *
 * @since 0.15.0
 * @category reasons
 */
export class FeeTooHigh extends Schema.TaggedError<FeeTooHigh>()("FeeTooHigh", {}) {}

/**
 * The signed bytes break a rule of the chain, so no node takes them: a `gas` limit under the intrinsic gas or above
 * the limit of a transaction or of a block, a priority fee above `maxFeePerGas`, a transaction type the chain does
 * not have, init code above the size the chain allows, or bytes that do not decode.
 *
 * @since 0.15.0
 * @category reasons
 */
export class InvalidTransaction extends Schema.TaggedError<InvalidTransaction>()("InvalidTransaction", {}) {}

/**
 * Why a node refused a transaction, the `reason` of an {@link EvmBroadcastError}, matched with `Effect.catchReason`.
 *
 * @since 0.3.0
 * @category reasons
 */
export const EvmBroadcastReason = Schema.Union([
  InvalidNonce,
  ReplacementUnderpriced,
  FeeTooLow,
  InsufficientFunds,
  NonceTooHigh,
  PoolFull,
  FeeTooHigh,
  InvalidTransaction
])

/**
 * @since 0.3.0
 * @category reasons
 */
export type EvmBroadcastReason = typeof EvmBroadcastReason.Type

/**
 * A node refused the transaction for a `reason` the sender can act on: `cause` is the {@link EvmRpc.EvmRpcError}
 * holding the node's message. Any other refusal stays an `EvmRpcError`.
 *
 * @since 0.3.0
 * @category errors
 */
export class EvmBroadcastError extends Schema.TaggedError<EvmBroadcastError>()("EvmBroadcastError", {
  reason: EvmBroadcastReason,
  cause: Schema.Defect()
}) {}

/**
 * @since 0.3.0
 * @category services
 */
export class EvmRelayer extends Context.Service<EvmRelayer, {
  /**
   * Signs an EIP-1559 call of `to` from `signer.address` without sending it. Without `to` it signs the creation of a
   * contract from the init code in `data`, which deploys to `createdAddress({ sender, nonce })`. A missing `nonce`
   * is the sender's pending transaction count, a missing `gas` is `eth_estimateGas` times the layer's `gasMultiplier`
   * (a call the node refuses to estimate, as one that reverts, fails with an {@link EvmSimulationError}), and missing
   * `fees` come from the layer's fee strategy. Given the three, it sends no request. Without `to` and without `data`
   * it fails with an `EvmSimulationError` of reason `MissingInitCode`, before any request.
   */
  readonly sign: (options: {
    readonly signer: EvmSigner
    readonly to?: EvmAddress | undefined
    readonly data?: EvmHexData | undefined
    readonly value?: bigint | undefined
    readonly nonce?: bigint | undefined
    readonly gas?: bigint | undefined
    readonly fees?: EvmFees | undefined
  }) => Effect.Effect<EvmSignedTransaction, EvmRpc.EvmRpcError | EvmSignerError | EvmSimulationError>
  /**
   * The `gas` and `fees` `sign` would use for the same call from `signer.address` or `address`: `eth_estimateGas`
   * times the layer's `gasMultiplier`, and the layer's fee strategy. Pass them to `sign` to skip its own estimates. A
   * call the node refuses to estimate, as one that reverts, fails with an {@link EvmSimulationError}. So does a
   * creation, which has no `to`, whose init code reverts, is larger than the chain allows
   * ([EIP-3860](https://eips.ethereum.org/EIPS/eip-3860)) or returns more code than the chain allows
   * ([EIP-170](https://eips.ethereum.org/EIPS/eip-170)), and a call without `to` and without `data`.
   *
   * @since 0.14.0
   */
  readonly estimateFees: (
    options: ({ readonly signer: EvmSigner } | { readonly address: EvmAddress }) & {
      readonly to?: EvmAddress | undefined
      readonly data?: EvmHexData | undefined
      readonly value?: bigint | undefined
    }
  ) => Effect.Effect<{ readonly gas: bigint; readonly fees: EvmFees }, EvmRpc.EvmRpcError | EvmSimulationError>
  /**
   * The nonce `sign` uses for `address` when none is given: its pending transaction count, which counts the
   * transactions of the answering node's pool.
   *
   * @since 0.14.0
   */
  readonly fetchNonce: (options: { readonly address: EvmAddress }) => Effect.Effect<bigint, EvmRpc.EvmRpcError>
  /**
   * The transaction count of `address` at the end of the last confirmed block, with that `block`: every nonce below
   * `nonce` is used by a transaction in a block that {@link fetchTransactionStatus} reports as `Confirmed` or
   * `Failed`. A `block` older than the endpoint's state history, as with a large `confirmations`, needs an archive
   * endpoint.
   *
   * @since 0.14.0
   */
  readonly fetchConfirmedNonce: (options: {
    readonly address: EvmAddress
  }) => Effect.Effect<{ readonly nonce: bigint; readonly block: bigint }, EvmRpc.EvmRpcError>
  /**
   * Sends a signed transaction with `eth_sendRawTransaction` and returns its hash. Sending the same bytes again is
   * safe: a node answering that it already has the transaction, or that the nonce is used while it knows this hash,
   * is a success. A hash does not prove that the node keeps the transaction: go-ethereum drops without an error what
   * exceeds the 64 transactions it queues behind a nonce gap of one account.
   */
  readonly broadcast: (options: {
    readonly signed: EvmHexData
  }) => Effect.Effect<EvmTransactionHash, EvmBroadcastError | EvmRpc.EvmRpcError>
  /**
   * The status of the transaction as the answering endpoint sees it. An endpoint behind the head, or one that never
   * received the transaction, answers `Pending` or `NotFound` for a transaction another one has in a block.
   */
  readonly fetchTransactionStatus: (
    options: EvmTransactionStatusOptions
  ) => Effect.Effect<EvmTransactionStatus, EvmRpc.EvmRpcError>
  /**
   * Reads {@link fetchTransactionStatus} on `poll` until it is `Confirmed` or `Failed`, and returns it. `NotFound`
   * keeps polling, so bound the wait with a timeout. `poll` and errors work as in
   * {@link Confirmations.awaitConfirmation}.
   */
  readonly awaitConfirmation: (
    options: EvmTransactionStatusOptions & { readonly poll?: Schedule.Schedule<unknown> | undefined }
  ) => Effect.Effect<EvmTransactionStatus, EvmRpc.EvmRpcError>
}>()("@effect-blockchain/evm/EvmRelayer") {}

/**
 * The default `poll` spacing of {@link EvmRelayer.Service.awaitConfirmation}: 10 seconds.
 *
 * @since 0.4.0
 * @category constants
 */
export const DEFAULT_POLL_INTERVAL: Duration.Duration = Confirmations.DEFAULT_POLL_INTERVAL

// geth's default `miner.gasprice` (0.001 gwei): the lowest tip its block producers take
const PRIORITY_FEE_FLOOR = BigInt(1_000_000)

// Bor's default `txpool.pricelimit` and `miner.gasprice` (`BorDefaultTxPoolPriceLimit`, `params/protocol_params.go`,
// Bor 2.13.2): a Polygon node answers `transaction gas price below minimum` under it, and a block without a
// transaction reports a reward of 0
const MINIMUM_PRIORITY_FEES: ReadonlyMap<number, bigint> = new Map([
  [137, BigInt(25_000_000_000)],
  [80002, BigInt(25_000_000_000)]
])

const FEE_HISTORY = { blockCount: 10, newestBlock: "latest", rewardPercentiles: [25, 50, 75] } as const

/**
 * The library's fee strategy: the priority fee is the median over the blocks of their 50th percentile reward, at
 * least 0.001 gwei and `minimumPriorityFeePerGas`, and `maxFeePerGas` is twice the next base fee plus that priority
 * fee. Doubling the base fee keeps the transaction includable through 5 full blocks in a row, each raising the base
 * fee by 12.5%.
 *
 * @since 0.3.0
 * @category fees
 */
export const defaultFees = (estimate: EvmFeeEstimate): EvmFees => {
  const medians = Arr.sort(
    Arr.filter(estimate.rewards.map((rewards) => rewards[1]), (reward) => reward !== undefined),
    Order.BigInt
  )
  const maxPriorityFeePerGas = BigInt_.max(
    medians[Math.floor(medians.length / 2)] ?? PRIORITY_FEE_FLOOR,
    BigInt_.max(PRIORITY_FEE_FLOOR, estimate.minimumPriorityFeePerGas ?? BigInt(0))
  )
  return { maxFeePerGas: estimate.baseFeePerGas * BigInt(2) + maxPriorityFeePerGas, maxPriorityFeePerGas }
}

// What each client answers to `eth_sendRawTransaction`, by reason. The first pattern that matches an answer wins, and
// the answers of several endpoints are read together: a reason that proves more comes first. The messages were
// measured on go-ethereum 1.17.12, Bor 2.13.2, reth 2.12.1, Nitro 3.13.0, octez-evm-node 0.69 and Anvil 1.9.0, read
// in the binaries of Erigon 3.8.3 and Besu 26.12.1, and reported for Nethermind 2.3.0:
// `packages/evm/test/EvmRefusals.test.ts` lists them by client.
const alreadyKnown = /already known|AlreadyKnown|known transaction|already imported/i
const refusals: ReadonlyArray<readonly [RegExp, () => EvmBroadcastReason]> = [
  [/nonce too low|OldNonce/i, () => new InvalidNonce()],
  // `could not replace existing tx` is Erigon's `NotReplaced`
  [
    /replacement transaction underpriced|ReplacementNotAllowed|could not replace existing tx/i,
    () => new ReplacementUnderpriced()
  ],
  // `Cannot prepay transaction` is the kernel of Etherlink
  [
    /insufficient funds|InsufficientFunds|exceeds (transaction sender )?account balance|cannot prepay/i,
    () => new InsufficientFunds()
  ],
  // `gas price below minimum` is geth's `ErrTxGasPriceTooLow`, for a priority fee under the node's `miner.gasprice`,
  // and `underpriced` alone is what a full pool answers to a transaction cheaper than all it holds
  [
    /underpriced|(less than|below) (block|current) base fee|fee ?too ?low|gas price below (configured )?minimum/i,
    () => new FeeTooLow()
  ],
  // Nitro, Erigon (a nonce more than 64 above the account's) and Besu
  [/nonce too high|nonce gap too large|nonce is too distant/i, () => new NonceTooHigh()],
  // the last one is the 16 transactions octez-evm-node keeps per sender (`--tx-pool-tx-per-addr-limit`)
  [/pool is full|limit of transaction for a user was reached/i, () => new PoolFull()],
  [/exceeds the configured cap|fee cap exceeded/i, () => new FeeTooHigh()],
  // A wrong chain ID is left out: it tells that the endpoint serves another chain, where the bytes may be valid.
  // `gas limit ... is insufficient`, `Invalid EIP-1559 transaction` and `initcode exceeded the allowed size` are
  // octez-evm-node's. `max initcode size exceeded` is EIP-3860 on go-ethereum, reth, Nitro and Anvil
  [
    new RegExp(
      [
        "intrinsic ?gas",
        "exceeds (block )?gas limit",
        "gas limit (is )?too high",
        "gas limit cap exceeded",
        "gas limit reached",
        "gas limit \\(\\d+\\) is insufficient",
        "max initcode size exceeded",
        "initcode exceeded the allowed size",
        "max priority fee per gas (higher than|exceeds) max fee per gas",
        "InvalidMaxPriorityFeePerGas",
        "transaction type not supported",
        "invalid transaction type",
        "only replay-protected",
        "\\brlp\\b",
        "failed to decode",
        "invalid EIP-1559 transaction"
      ].join("|"),
      "i"
    ),
    () => new InvalidTransaction()
  ]
]

// octez-evm-node 0.69 refuses an estimate with the code -32005, which `EvmRpc` reads as `Unavailable`: `execution
// reverted` for a call that reverts, `Invalid run transaction: transaction validation error: lack of funds` for one
// the sender cannot pay, the same with `create initcode size limit` for init code above 49152 bytes, and `The
// transaction failed: Halt { reason: CreateContractSizeLimit, ... }` for one that halts, as a creation that returns
// more than 24576 bytes of code. The message proves that the node ran the call
const executionRefused = /execution reverted|transaction validation error|transaction failed: Halt/i

const missingInitCode = new EvmSimulationError({ reason: new MissingInitCode(), cause: MISSING_INIT_CODE })

const messagesOf = (error: unknown) => JsonRpc.errorsOf(error).map(({ message }) => message).join("\n")

const LayerOptions = Schema.Struct({
  confirmations: Schema.optional(Options.NonNegativeInt),
  gasMultiplier: Schema.optional(Options.Multiplier)
})

/**
 * Builds an {@link EvmRelayer} over the provided {@link EvmRpc.EvmRpc}. `confirmations` overrides the network's
 * default, as in `EvmIndexer.layer`: both agree on the last confirmed block. `fees` (default {@link defaultFees})
 * prices the transactions signed without explicit fees, and `gasMultiplier` (default 1.2, at least 1) is the margin
 * applied to an estimated gas limit. Fails with a `Config.ConfigError` naming the option when an option is out of its
 * range.
 *
 * @since 0.3.0
 * @category layers
 */
export const layer = (options: {
  readonly confirmations?: number | undefined
  readonly fees?: ((estimate: EvmFeeEstimate) => EvmFees) | undefined
  readonly gasMultiplier?: number | undefined
} = {}): Layer.Layer<EvmRelayer, Config.ConfigError, EvmRpc.EvmRpc> =>
  Layer.effect(
    EvmRelayer,
    Effect.gen(function*() {
      yield* Options.validateLayer(LayerOptions, options)
      const rpc = yield* EvmRpc.EvmRpc
      const chainId = rpc.network.chainId
      const confirmations = options.confirmations ?? rpc.network.confirmations
      const gasPercent = BigInt(Math.round((options.gasMultiplier ?? 1.2) * 100))
      const minimumPriorityFeePerGas = MINIMUM_PRIORITY_FEES.get(chainId)
      const strategyFees = Effect.map(rpc.feeHistory(FEE_HISTORY), (history) =>
        (options.fees ?? defaultFees)({
          baseFeePerGas: Arr.lastNonEmpty(history.baseFeePerGas),
          rewards: history.reward ?? [],
          ...(minimumPriorityFeePerGas === undefined ? {} : { minimumPriorityFeePerGas })
        }))
      const estimateGas = (call: EvmRpc.EvmCallRequest) =>
        rpc.estimateGas(call).pipe(
          Effect.map((estimate) => estimate * gasPercent / BigInt(100)),
          Effect.catchIf(
            (cause) => cause.reason._tag === "Rejected" || executionRefused.test(messagesOf(cause.cause)),
            (cause) =>
              Effect.fail(
                new EvmSimulationError({ reason: new SimulationFailed({ error: messagesOf(cause.cause) }), cause })
              )
          )
        )
      const fetchNonce = ({ address }: { readonly address: EvmAddress }) =>
        rpc.getTransactionCount({ address, blockTag: "pending" })
      const recordSign = Confirmations.recordOutcome(Confirmations.signsMetric, rpc.network.name)
      const recordBroadcast = Confirmations.recordOutcome(Confirmations.broadcastsMetric, rpc.network.name)
      const sign = Effect.fn("EvmRelayer.sign")(
        function*({ signer, to, data, value, ...given }: Parameters<EvmRelayer["Service"]["sign"]>[0]) {
          if (isCreationWithoutInitCode({ to, data })) return yield* missingInitCode
          const { fees, gas, nonce } = yield* Effect.all({
            nonce: given.nonce === undefined ? fetchNonce({ address: signer.address }) : Effect.succeed(given.nonce),
            gas: given.gas === undefined
              ? estimateGas({ from: signer.address, to, value, data })
              : Effect.succeed(given.gas),
            fees: given.fees === undefined ? strategyFees : Effect.succeed(given.fees)
          }, { concurrency: "unbounded" })
          const signed = yield* signer.signTransaction({ chainId, nonce, to, value, data, gas, ...fees })
          return { hash: EvmTransactionHash.make(keccak256(signed)), signed, nonce }
        }
      )
      const estimateFees = Effect.fn("EvmRelayer.estimateFees")(
        function*({ to, data, value, ...sender }: Parameters<EvmRelayer["Service"]["estimateFees"]>[0]) {
          if (isCreationWithoutInitCode({ to, data })) return yield* missingInitCode
          const from = "signer" in sender ? sender.signer.address : sender.address
          return yield* Effect.all({
            gas: estimateGas({ from, to, value, data }),
            fees: strategyFees
          }, { concurrency: "unbounded" })
        }
      )
      const fetchConfirmedNonce = Effect.fn("EvmRelayer.fetchConfirmedNonce")(
        function*({ address }: { readonly address: EvmAddress }) {
          const block = Confirmations.lastConfirmedBlock(yield* rpc.blockNumber, confirmations)
          return { nonce: yield* rpc.getTransactionCount({ address, blockNumber: block }), block }
        }
      )
      const broadcast = Effect.fn("EvmRelayer.broadcast")(
        function*({ signed }: { readonly signed: EvmHexData }) {
          const sent = yield* Effect.result(rpc.sendRawTransaction({ signed }))
          if (sent._tag === "Success") return sent.success
          const cause = sent.failure
          const hash = EvmTransactionHash.make(keccak256(signed))
          const messages = messagesOf(cause)
          if (alreadyKnown.test(messages)) return hash
          const reason = refusals.find(([pattern]) => pattern.test(messages))?.[1]()
          if (reason === undefined) return yield* cause
          // a node that has this transaction in a block answers that its nonce is used
          if (reason._tag === "InvalidNonce" && (yield* rpc.getTransactionByHash({ hash })) !== null) return hash
          return yield* new EvmBroadcastError({ reason, cause })
        }
      )
      const fetchTransactionStatus = Effect.fn("EvmRelayer.fetchTransactionStatus")(
        function*({ hash }: EvmTransactionStatusOptions) {
          const receipt = yield* rpc.getTransactionReceipt({ hash })
          if (receipt === null) {
            const transaction = yield* rpc.getTransactionByHash({ hash })
            return transaction === null ? { _tag: "NotFound" } as const : { _tag: "Pending" } as const
          }
          // read after the receipt: a head older than the receipt's block could only delay `Confirmed`
          const confirmed = Confirmations.lastConfirmedBlock(yield* rpc.blockNumber, confirmations)
          const block = receipt.blockNumber
          if (block > confirmed) return { _tag: "Included", block } as const
          return receipt.status === 1
            ? { _tag: "Confirmed", block } as const
            : { _tag: "Failed", block, reason: undefined } as const
        }
      )
      return EvmRelayer.of({
        sign: (options) => sign(options).pipe(recordSign),
        estimateFees,
        fetchNonce: (options) => fetchNonce(options).pipe(Effect.withSpan("EvmRelayer.fetchNonce")),
        fetchConfirmedNonce,
        broadcast: (options) => broadcast(options).pipe(recordBroadcast),
        fetchTransactionStatus,
        awaitConfirmation: ({ hash, poll }) =>
          Confirmations.awaitConfirmation({
            fetch: fetchTransactionStatus({ hash }),
            isFinal: Confirmations.isFinal,
            poll
          }).pipe(Effect.withSpan("EvmRelayer.awaitConfirmation"))
      })
    })
  )

/**
 * Builds an {@link EvmRelayer} like {@link layer}, reading `confirmations` and `gasMultiplier` from `Config`. The fee
 * strategy is {@link defaultFees}.
 *
 * @example
 * ```ts
 * import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
 * import * as Config from "effect/Config"
 *
 * const RelayerLive = EvmRelayer.layerConfig({ confirmations: Config.Int("ETHEREUM_CONFIRMATIONS") })
 * ```
 *
 * @since 0.4.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<Omit<NonNullable<Parameters<typeof layer>[0]>, "fees">>
): Layer.Layer<EvmRelayer, Config.ConfigError, EvmRpc.EvmRpc> => Layer.unwrap(Effect.map(Config.unwrap(options), layer))
