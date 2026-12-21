/**
 * The Starknet JSON-RPC methods over an ordered list of endpoints with fallback, one request per call. Methods are
 * named after the JSON-RPC method without its namespace (`starknet_getEvents` is `getEvents`). The fallback rules,
 * the error reasons and the routing of a `getEvents` cursor are described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#endpoint-fallback).
 *
 * @example
 * ```ts
 * import type { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
 * import type { StarknetEvent } from "@effect-blockchain/starknet/StarknetEvent"
 * import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
 * import * as Effect from "effect/Effect"
 *
 * declare const address: StarknetAddress
 *
 * // every event of `address` in blocks 100 to 200, page by page
 * const events = Effect.gen(function*() {
 *   const rpc = yield* StarknetRpc.StarknetRpc
 *   const all: Array<StarknetEvent> = []
 *   let cursor: StarknetRpc.StarknetEventsCursor | undefined
 *   do {
 *     const page = yield* rpc.getEvents({ address, fromBlock: BigInt(100), toBlock: BigInt(200), cursor })
 *     all.push(...page.events)
 *     cursor = page.cursor
 *   } while (cursor !== undefined)
 *   return all
 * })
 * ```
 *
 * @since 0.1.0
 */
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Arr from "effect/Array"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as RpcMethods from "./internal/rpcMethods.ts"
import type { StarknetAddress } from "./StarknetAddress.ts"
import type { StarknetBlock } from "./StarknetBlock.ts"
import type { StarknetEvent } from "./StarknetEvent.ts"
import * as StarknetNetwork from "./StarknetNetwork.ts"
import type {
  StarknetDeclareTransaction,
  StarknetDeployAccountTransaction,
  StarknetInvokeTransaction,
  StarknetResourceBounds,
  StarknetTransaction
} from "./StarknetTransaction.ts"
import type { StarknetTransactionHash } from "./StarknetTransactionHash.ts"

/**
 * A JSON-RPC endpoint. The `name` is shown in errors and spans, and a `getEvents` cursor goes to the first endpoint
 * with the name of the one that issued it. The `url` is never logged.
 *
 * @since 0.1.0
 * @category models
 */
export interface StarknetRpcEndpoint {
  readonly name: string
  readonly url: Redacted.Redacted<string>
}

/**
 * A failed call, with a {@link JsonRpc.Reason} as `reason`.
 *
 * On Starknet, `Unavailable` includes the codes 63 (`UNEXPECTED_ERROR`), -32603, -32005 and 429, `InvalidResponse` an
 * event outside the `getEvents` filter, and `Lagging` a head below the requested block, `BLOCK_NOT_FOUND` (24) and
 * `TXN_HASH_NOT_FOUND` (29).
 *
 * @since 0.1.0
 * @category errors
 */
export class StarknetRpcError extends Schema.TaggedError<StarknetRpcError>()("StarknetRpcError", {
  reason: JsonRpc.Reason,
  method: Schema.String,
  endpoint: Schema.String,
  code: Schema.optional(Schema.Number),
  cause: Schema.Defect()
}) {
  /**
   * @since 0.1.0
   */
  override get message(): string {
    return `${this.method} failed on ${this.endpoint}: ${this.reason._tag}${
      this.code === undefined ? "" : ` (${this.code})`
    }`
  }
}

/**
 * Where to continue a `starknet_getEvents` range: the provider's continuation token and the endpoint that issued it.
 * Opaque: only pass it back to {@link StarknetRpc} `getEvents` with the same filter.
 *
 * @since 0.1.0
 * @category schemas
 */
export const StarknetEventsCursor = Schema.Struct({
  endpoint: Schema.String,
  cursor: Schema.String
}).pipe(Schema.brand("StarknetEventsCursor"))

/**
 * @since 0.1.0
 * @category models
 */
export type StarknetEventsCursor = typeof StarknetEventsCursor.Type

/**
 * A `starknet_getEvents` filter over the inclusive block range `[fromBlock, toBlock]`.
 *
 * - `keys` filters by position, an empty position matches any key.
 * - `chunkSize` is the page size, default 1000 (providers commonly cap it at 1024).
 * - `cursor` continues the range from a previous page.
 *
 * @since 0.1.0
 * @category models
 */
export interface StarknetEventsFilter {
  readonly address: StarknetAddress
  readonly fromBlock: bigint
  readonly toBlock: bigint
  readonly keys?: ReadonlyArray<ReadonlyArray<string>> | undefined
  readonly chunkSize?: number | undefined
  readonly cursor?: StarknetEventsCursor | undefined
}

/**
 * One page of events. `cursor` is `undefined` when the range is done.
 *
 * @since 0.1.0
 * @category models
 */
export interface StarknetEventsPage {
  readonly events: ReadonlyArray<StarknetEvent>
  readonly cursor: StarknetEventsCursor | undefined
}

/**
 * A confirmed transaction receipt. `actualFee` is in wei (ETH) or in fri (10^-18 STRK, every V3 transaction), `events`
 * are in emission order, and `raw` holds every other field under its JSON-RPC name, as the node returned it.
 *
 * @since 0.1.0
 * @category models
 */
export interface StarknetTransactionReceipt {
  readonly transactionHash: StarknetTransactionHash
  readonly blockNumber: bigint
  readonly blockHash: string
  readonly actualFee: { readonly amount: bigint; readonly unit: "WEI" | "FRI" }
  readonly executionStatus: "SUCCEEDED" | "REVERTED"
  readonly events: ReadonlyArray<Pick<StarknetEvent, "fromAddress" | "keys" | "data">>
  readonly raw: { readonly [field: string]: Schema.Json }
}

/**
 * The `starknet_getTransactionStatus` result of the JSON-RPC spec v0.9. `executionStatus` is absent until the
 * transaction is executed (`RECEIVED`, `CANDIDATE`), and `failureReason` is the node's revert message of a `REVERTED`
 * transaction.
 *
 * @since 0.2.0
 * @category models
 */
export interface StarknetTransactionStatusResult {
  readonly finalityStatus: "RECEIVED" | "CANDIDATE" | "PRE_CONFIRMED" | "ACCEPTED_ON_L2" | "ACCEPTED_ON_L1"
  readonly executionStatus?: "SUCCEEDED" | "REVERTED" | undefined
  readonly failureReason?: string | undefined
}

/**
 * The block a state read is made at: the latest accepted block, the pre-confirmed block being built on top of it, or
 * the latest block whose state update is final on L1 (`l1_accepted`, JSON-RPC spec v0.10).
 *
 * @since 0.2.0
 * @category models
 */
export type StarknetBlockTag = "latest" | "pre_confirmed" | "l1_accepted"

/**
 * The block a call reads: a `blockNumber`, only answered by an endpoint whose head has reached it, a `blockHash`, or a
 * moving `blockTag`.
 *
 * @since 0.9.0
 * @category models
 */
export type StarknetBlockId =
  | { readonly blockNumber: bigint }
  | { readonly blockHash: string }
  | { readonly blockTag: StarknetBlockTag }

/**
 * A {@link StarknetBlockId} of a closed block: every tag but `pre_confirmed`, whose block has no hash yet.
 *
 * @since 0.9.0
 * @category models
 */
export type StarknetClosedBlockId =
  | { readonly blockNumber: bigint }
  | { readonly blockHash: string }
  | { readonly blockTag: "latest" | "l1_accepted" }

/**
 * A JSON object left undecoded, under its JSON-RPC field names: a contract class, a trace, a storage proof.
 *
 * @since 0.9.0
 * @category models
 */
export type StarknetJsonObject = { readonly [field: string]: Schema.Json }

/**
 * A transaction as a node returns it (`TXN_WITH_HASH`): its hash and type, and in `raw` every other field of its
 * variant under its JSON-RPC name.
 *
 * @since 0.9.0
 * @category models
 */
export interface StarknetTransactionWithHash {
  readonly transactionHash: StarknetTransactionHash
  readonly type: "INVOKE" | "L1_HANDLER" | "DECLARE" | "DEPLOY" | "DEPLOY_ACCOUNT"
  readonly raw: StarknetJsonObject
}

/**
 * A closed block with its transactions, in block order.
 *
 * @since 0.9.0
 * @category models
 */
export interface StarknetBlockWithTransactions extends Omit<StarknetBlock, "transactions"> {
  readonly transactions: ReadonlyArray<StarknetTransactionWithHash>
}

/**
 * A closed block with each transaction and its receipt, in block order, both under their JSON-RPC names.
 *
 * @since 0.9.0
 * @category models
 */
export interface StarknetBlockWithReceipts extends Omit<StarknetBlock, "transactions"> {
  readonly transactions: ReadonlyArray<
    { readonly transaction: StarknetJsonObject; readonly receipt: StarknetJsonObject }
  >
}

/**
 * A class hash and the hash of its compiled CASM.
 *
 * @since 0.9.0
 * @category models
 */
export interface StarknetClassHashes {
  readonly classHash: string
  readonly compiledClassHash: string
}

/**
 * The state changes of a closed block. `migratedCompiledClasses` lists the classes whose compiled class hash was
 * recomputed, on nodes that return it (JSON-RPC spec v0.10).
 *
 * @since 0.9.0
 * @category models
 */
export interface StarknetStateUpdate {
  readonly blockHash: string
  readonly oldRoot: string
  readonly newRoot: string
  readonly stateDiff: {
    readonly storageDiffs: ReadonlyArray<{
      readonly address: StarknetAddress
      readonly storageEntries: ReadonlyArray<{ readonly key: string; readonly value: string }>
    }>
    readonly deprecatedDeclaredClasses: ReadonlyArray<string>
    readonly declaredClasses: ReadonlyArray<StarknetClassHashes>
    readonly migratedCompiledClasses?: ReadonlyArray<StarknetClassHashes>
    readonly replacedClasses: ReadonlyArray<{ readonly contractAddress: StarknetAddress; readonly classHash: string }>
    readonly deployedContracts: ReadonlyArray<{ readonly address: StarknetAddress; readonly classHash: string }>
    readonly nonces: ReadonlyArray<{ readonly contractAddress: StarknetAddress; readonly nonce: bigint }>
  }
}

/**
 * The sync progress of a node: the block it started from, the one it reached and the highest one it knows.
 *
 * @since 0.9.0
 * @category models
 */
export interface StarknetSyncStatus {
  readonly startingBlockHash: string
  readonly startingBlockNumber: bigint
  readonly currentBlockHash: string
  readonly currentBlockNumber: bigint
  readonly highestBlockHash: string
  readonly highestBlockNumber: bigint
}

/**
 * The status of the L2 transaction of one L1 to L2 message. `failureReason` is the revert message of a `REVERTED`
 * transaction.
 *
 * @since 0.9.0
 * @category models
 */
export interface StarknetMessageStatus {
  readonly transactionHash: StarknetTransactionHash
  readonly finalityStatus: "RECEIVED" | "CANDIDATE" | "PRE_CONFIRMED" | "ACCEPTED_ON_L2" | "ACCEPTED_ON_L1"
  readonly executionStatus: "SUCCEEDED" | "REVERTED"
  readonly failureReason?: string
}

/**
 * One `starknet_simulateTransactions` result: the trace of the transaction under its JSON-RPC names and its fee
 * estimate.
 *
 * @since 0.9.0
 * @category models
 */
export interface StarknetSimulatedTransaction {
  readonly trace: StarknetJsonObject
  readonly feeEstimate: StarknetFeeEstimate
}

/**
 * One `starknet_estimateFee` result: the amount of each resource a transaction consumes and its price, in FRI (10^-18
 * STRK) per unit. `overallFee` is their total.
 *
 * @since 0.2.0
 * @category models
 */
export interface StarknetFeeEstimate {
  readonly l1GasConsumed: bigint
  readonly l1GasPrice: bigint
  readonly l1DataGasConsumed: bigint
  readonly l1DataGasPrice: bigint
  readonly l2GasConsumed: bigint
  readonly l2GasPrice: bigint
  readonly overallFee: bigint
}

/**
 * @since 0.1.0
 * @category services
 */
export class StarknetRpc extends Context.Service<StarknetRpc, {
  /** The network resolved from the `network` option of {@link layer}. */
  readonly network: StarknetNetwork.StarknetNetwork
  /** `starknet_chainId`, verified against `network` once per endpoint then served from that check. */
  readonly chainId: Effect.Effect<StarknetNetwork.StarknetChainId, StarknetRpcError>
  /** `starknet_blockNumber` */
  readonly blockNumber: Effect.Effect<bigint, StarknetRpcError>
  /**
   * Sends `method`, a JSON-RPC method this service does not wrap, with fallback, and decodes its result. See
   * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#methods-the-library-does-not-wrap).
   *
   * @since 0.10.0
   */
  readonly request: <Params, A>(method: JsonRpc.Method<Params, A>, params: Params) => Effect.Effect<A, StarknetRpcError>
  /**
   * `request`, only answered by an endpoint whose head has reached `toBlock`.
   *
   * @since 0.10.0
   */
  readonly requestAt: <Params, A>(
    method: JsonRpc.Method<Params, A>,
    params: Params,
    toBlock: bigint
  ) => Effect.Effect<A, StarknetRpcError>
  /**
   * `starknet_getBlockWithTxHashes`, only answered by an endpoint whose head has reached `blockNumber`. A pre-confirmed
   * block fails with `InvalidResponse`.
   */
  readonly getBlockWithTxHashes: (
    options: { readonly blockNumber: bigint }
  ) => Effect.Effect<StarknetBlock, StarknetRpcError>
  /**
   * `starknet_getEvents`, one page, only answered by an endpoint whose head has reached `toBlock`. Events keep the
   * provider's order, which is chain order (`event_index` is not always returned to sort them). A pre-confirmed or
   * out-of-filter event fails with `InvalidResponse`, and an empty range returns no events.
   */
  readonly getEvents: (filter: StarknetEventsFilter) => Effect.Effect<StarknetEventsPage, StarknetRpcError>
  /**
   * `starknet_call`, the raw felts a view function returns at the end of `blockNumber`, only answered by an endpoint
   * whose head has reached `blockNumber`.
   */
  readonly call: (options: {
    readonly contractAddress: StarknetAddress
    readonly entryPointSelector: string
    readonly calldata: ReadonlyArray<string>
    readonly blockNumber: bigint
  }) => Effect.Effect<ReadonlyArray<string>, StarknetRpcError>
  /** `starknet_getTransactionReceipt`. A pre-confirmed receipt fails with `InvalidResponse`. */
  readonly getTransactionReceipt: (
    options: { readonly transactionHash: StarknetTransactionHash }
  ) => Effect.Effect<StarknetTransactionReceipt, StarknetRpcError>
  /**
   * `starknet_getTransactionStatus`, `null` when no endpoint knows the transaction: at least one answered
   * `TXN_HASH_NOT_FOUND` (29) and every other one failed with a transient reason (`JsonRpc.isTransient`).
   */
  readonly getTransactionStatus: (
    options: { readonly transactionHash: StarknetTransactionHash }
  ) => Effect.Effect<StarknetTransactionStatusResult | null, StarknetRpcError>
  /**
   * `starknet_getNonce`: the nonce of the next transaction of the account at `address`, at the end of a block.
   * `pre_confirmed` counts the transactions of the block being built, not the ones still waiting in the mempool. An
   * address without a contract at that block is `Rejected` with the code 20 (`CONTRACT_NOT_FOUND`).
   *
   * @since 0.2.0
   */
  readonly getNonce: (
    options: { readonly address: StarknetAddress } & StarknetBlockId
  ) => Effect.Effect<bigint, StarknetRpcError>
  /**
   * `starknet_getClassHashAt`: the hash of the class of the contract at `address`, as a 64-digit felt. An address
   * without a contract is `Rejected` with the code 20 (`CONTRACT_NOT_FOUND`), as in `getNonce`.
   *
   * @since 0.5.0
   */
  readonly getClassHashAt: (options: {
    readonly address: StarknetAddress
    readonly blockTag: StarknetBlockTag
  }) => Effect.Effect<string, StarknetRpcError>
  /**
   * `starknet_estimateFee`: one estimate per transaction, each executed on top of the previous ones at `blockTag`
   * (a reply without an estimate is an `InvalidResponse`).
   * `skipValidate` sends the `SKIP_VALIDATE` flag, which accepts unsigned transactions. A transaction that fails is
   * `Rejected` with the code 41 (`TRANSACTION_EXECUTION_ERROR`) and the node's message in `cause`.
   *
   * @since 0.2.0
   */
  readonly estimateFee: (options: {
    readonly transactions: Arr.NonEmptyReadonlyArray<StarknetTransaction>
    readonly skipValidate?: boolean | undefined
    readonly blockTag: StarknetBlockTag
  }) => Effect.Effect<Arr.NonEmptyReadonlyArray<StarknetFeeEstimate>, StarknetRpcError>
  /**
   * `starknet_addInvokeTransaction`: submits a signed `INVOKE` transaction and returns its hash. A retry or a fallback
   * sends the same transaction, so it never creates a second one, but a node that already has it refuses the second
   * copy. A refusal (`DUPLICATE_TX`, `INVALID_TRANSACTION_NONCE`, `INSUFFICIENT_ACCOUNT_BALANCE`...) is `Rejected`,
   * with the spec's error code as `code`.
   *
   * @since 0.2.0
   */
  readonly addInvokeTransaction: (options: {
    readonly transaction: StarknetInvokeTransaction
  }) => Effect.Effect<StarknetTransactionHash, StarknetRpcError>
  /**
   * `starknet_addDeployAccountTransaction`: submits a signed `DEPLOY_ACCOUNT` transaction and returns its hash and
   * the address of the account. Retries, fallback and refusals are those of `addInvokeTransaction`.
   *
   * @since 0.2.0
   */
  readonly addDeployAccountTransaction: (options: {
    readonly transaction: StarknetDeployAccountTransaction
  }) => Effect.Effect<
    { readonly transactionHash: StarknetTransactionHash; readonly contractAddress: StarknetAddress },
    StarknetRpcError
  >
  /**
   * `starknet_addDeclareTransaction`: submits a signed `DECLARE` transaction and returns its hash and the hash of the
   * declared class. Retries, fallback and refusals are those of `addInvokeTransaction`.
   *
   * @since 0.9.0
   */
  readonly addDeclareTransaction: (options: {
    readonly transaction: StarknetDeclareTransaction
  }) => Effect.Effect<
    { readonly transactionHash: StarknetTransactionHash; readonly classHash: string },
    StarknetRpcError
  >
  /**
   * `starknet_specVersion`: the JSON-RPC spec version of the answering endpoint.
   *
   * @since 0.9.0
   */
  readonly specVersion: Effect.Effect<string, StarknetRpcError>
  /**
   * `starknet_blockHashAndNumber`: the hash and number of the answering endpoint's latest block.
   *
   * @since 0.9.0
   */
  readonly blockHashAndNumber: Effect.Effect<
    { readonly blockHash: string; readonly blockNumber: bigint },
    StarknetRpcError
  >
  /**
   * `starknet_syncing`: the sync progress of the answering endpoint, `false` when it is synced.
   *
   * @since 0.9.0
   */
  readonly syncing: Effect.Effect<StarknetSyncStatus | false, StarknetRpcError>
  /**
   * `starknet_getBlockWithTxs`: a closed block with its transactions. A block a node does not have fails `Lagging`
   * with the code 24 (`BLOCK_NOT_FOUND`), then falls back.
   *
   * @since 0.9.0
   */
  readonly getBlockWithTxs: (
    options: StarknetClosedBlockId
  ) => Effect.Effect<StarknetBlockWithTransactions, StarknetRpcError>
  /**
   * `starknet_getBlockWithReceipts`: a closed block with each transaction and its receipt, failing like
   * `getBlockWithTxs`.
   *
   * @since 0.9.0
   */
  readonly getBlockWithReceipts: (
    options: StarknetClosedBlockId
  ) => Effect.Effect<StarknetBlockWithReceipts, StarknetRpcError>
  /**
   * `starknet_getBlockTransactionCount`: the number of transactions of a block.
   *
   * @since 0.9.0
   */
  readonly getBlockTransactionCount: (options: StarknetBlockId) => Effect.Effect<number, StarknetRpcError>
  /**
   * `starknet_getStateUpdate`: the state changes of a closed block. `contractAddresses` keeps the changes of these
   * contracts only, class declarations included.
   *
   * @since 0.9.0
   */
  readonly getStateUpdate: (
    options: StarknetClosedBlockId & { readonly contractAddresses?: ReadonlyArray<StarknetAddress> | undefined }
  ) => Effect.Effect<StarknetStateUpdate, StarknetRpcError>
  /**
   * `starknet_getStorageAt`: the value of the storage `key` of the contract at `address`, as a 64-digit felt. An
   * address without a contract is `Rejected` with the code 20 (`CONTRACT_NOT_FOUND`).
   *
   * @since 0.9.0
   */
  readonly getStorageAt: (
    options: { readonly address: StarknetAddress; readonly key: string } & StarknetBlockId
  ) => Effect.Effect<string, StarknetRpcError>
  /**
   * `starknet_getTransactionByHash`: a transaction, pending or included. A transaction a node does not know fails
   * `Lagging` with the code 29 (`TXN_HASH_NOT_FOUND`), then falls back.
   *
   * @since 0.9.0
   */
  readonly getTransactionByHash: (
    options: { readonly transactionHash: StarknetTransactionHash }
  ) => Effect.Effect<StarknetTransactionWithHash, StarknetRpcError>
  /**
   * `starknet_getTransactionByBlockIdAndIndex`: the transaction at `index` of a block. An index past the last
   * transaction is `Rejected` with the code 27 (`INVALID_TXN_INDEX`).
   *
   * @since 0.9.0
   */
  readonly getTransactionByBlockIdAndIndex: (
    options: { readonly index: number } & StarknetBlockId
  ) => Effect.Effect<StarknetTransactionWithHash, StarknetRpcError>
  /**
   * `starknet_getClass`: the class `classHash` declared at a block, Sierra (`CONTRACT_CLASS`) or Cairo 0
   * (`DEPRECATED_CONTRACT_CLASS`). An unknown class is `Rejected` with the code 28 (`CLASS_HASH_NOT_FOUND`).
   *
   * @since 0.9.0
   */
  readonly getClass: (
    options: { readonly classHash: string } & StarknetBlockId
  ) => Effect.Effect<StarknetJsonObject, StarknetRpcError>
  /**
   * `starknet_getClassAt`: the class of the contract at `address`, like `getClass`. An address without a contract is
   * `Rejected` with the code 20 (`CONTRACT_NOT_FOUND`).
   *
   * @since 0.9.0
   */
  readonly getClassAt: (
    options: { readonly address: StarknetAddress } & StarknetBlockId
  ) => Effect.Effect<StarknetJsonObject, StarknetRpcError>
  /**
   * `starknet_getStorageProof`: the Merkle proofs of the classes, contracts and storage keys at a closed block,
   * against its global roots. A node that does not keep the block's tries is `Rejected` with the code 42
   * (`STORAGE_PROOF_NOT_SUPPORTED`), and the next endpoint is tried.
   *
   * @since 0.9.0
   */
  readonly getStorageProof: (
    options: StarknetClosedBlockId & {
      readonly classHashes?: ReadonlyArray<string> | undefined
      readonly contractAddresses?: ReadonlyArray<StarknetAddress> | undefined
      readonly contractsStorageKeys?:
        | ReadonlyArray<{ readonly contractAddress: StarknetAddress; readonly storageKeys: ReadonlyArray<string> }>
        | undefined
    }
  ) => Effect.Effect<StarknetJsonObject, StarknetRpcError>
  /**
   * `starknet_getMessagesStatus`: the L2 transactions of the L1 to L2 messages sent by the L1 transaction
   * `l1TransactionHash`, in sending order.
   *
   * @since 0.9.0
   */
  readonly getMessagesStatus: (
    options: { readonly l1TransactionHash: string }
  ) => Effect.Effect<ReadonlyArray<StarknetMessageStatus>, StarknetRpcError>
  /**
   * `starknet_estimateMessageFee`: the fee of the L2 transaction an L1 to L2 message from `fromAddress` (an L1
   * address) would run, in wei.
   *
   * @since 0.9.0
   */
  readonly estimateMessageFee: (
    options: {
      readonly fromAddress: string
      readonly toAddress: StarknetAddress
      readonly entryPointSelector: string
      readonly payload: ReadonlyArray<string>
    } & StarknetBlockId
  ) => Effect.Effect<StarknetFeeEstimate, StarknetRpcError>
  /**
   * `starknet_traceTransaction`: the execution trace of an included transaction. A node without the trace is
   * `Rejected` with the code 10 (`NO_TRACE_AVAILABLE`), and the next endpoint is tried.
   *
   * @since 0.9.0
   */
  readonly traceTransaction: (
    options: { readonly transactionHash: StarknetTransactionHash }
  ) => Effect.Effect<StarknetJsonObject, StarknetRpcError>
  /**
   * `starknet_traceBlockTransactions`: the trace of each transaction of a closed block, in block order.
   *
   * @since 0.9.0
   */
  readonly traceBlockTransactions: (
    options: StarknetClosedBlockId
  ) => Effect.Effect<
    ReadonlyArray<{ readonly transactionHash: StarknetTransactionHash; readonly trace: StarknetJsonObject }>,
    StarknetRpcError
  >
  /**
   * `starknet_simulateTransactions`: runs `transactions` in order on top of a block without sending them, returning
   * the trace and fee estimate of each. `skipValidate` accepts unsigned transactions, `skipFeeCharge` runs them
   * without charging the fee.
   *
   * @since 0.9.0
   */
  readonly simulateTransactions: (
    options: {
      readonly transactions: ReadonlyArray<StarknetTransaction>
      readonly skipValidate?: boolean | undefined
      readonly skipFeeCharge?: boolean | undefined
    } & StarknetBlockId
  ) => Effect.Effect<ReadonlyArray<StarknetSimulatedTransaction>, StarknetRpcError>
}>()("@effect-blockchain/starknet/StarknetRpc") {}

const TXN_HASH_NOT_FOUND = 29

// error codes from the Starknet JSON-RPC spec v0.10 (starknet_api_openrpc.json), plus the common provider ones
const codes: ReadonlyMap<number, JsonRpc.CodeReason> = new Map([
  // UNEXPECTED_ERROR, JSON-RPC internal error and provider rate limits: the endpoint is struggling, retry then fall back
  [63, "Unavailable"],
  [-32603, "Unavailable"],
  [-32005, "Unavailable"],
  [429, "Unavailable"],
  // BLOCK_NOT_FOUND, TXN_HASH_NOT_FOUND: another endpoint may be further ahead
  [24, "Lagging"],
  [TXN_HASH_NOT_FOUND, "Lagging"]
])

const bound = (bound: StarknetResourceBounds["l1Gas"]) => ({
  max_amount: bound.maxAmount,
  max_price_per_unit: bound.maxPricePerUnit
})

const v3 = (transaction: StarknetTransaction | StarknetDeclareTransaction) => ({
  version: "0x3" as const,
  signature: transaction.signature,
  nonce: transaction.nonce,
  resource_bounds: {
    l1_gas: bound(transaction.resourceBounds.l1Gas),
    l2_gas: bound(transaction.resourceBounds.l2Gas),
    l1_data_gas: bound(transaction.resourceBounds.l1DataGas)
  },
  tip: transaction.tip,
  paymaster_data: [] as const,
  nonce_data_availability_mode: "L1" as const,
  fee_data_availability_mode: "L1" as const
})

const invoke = (transaction: StarknetInvokeTransaction) => ({
  type: transaction.type,
  sender_address: transaction.senderAddress,
  calldata: transaction.calldata,
  account_deployment_data: [] as const,
  ...v3(transaction)
})

const deployAccount = (transaction: StarknetDeployAccountTransaction) => ({
  type: transaction.type,
  class_hash: transaction.classHash,
  contract_address_salt: transaction.contractAddressSalt,
  constructor_calldata: transaction.constructorCalldata,
  ...v3(transaction)
})

const declare = (transaction: StarknetDeclareTransaction) => ({
  type: transaction.type,
  sender_address: transaction.senderAddress,
  compiled_class_hash: transaction.compiledClassHash,
  contract_class: transaction.contractClass,
  account_deployment_data: [] as const,
  ...v3(transaction)
})

const broadcasted = (transaction: StarknetTransaction) =>
  transaction.type === "INVOKE" ? invoke(transaction) : deployAccount(transaction)

const blockIdOf = (id: StarknetBlockId) =>
  "blockNumber" in id
    ? { block_number: id.blockNumber }
    : "blockHash" in id
    ? { block_hash: id.blockHash }
    : id.blockTag

/**
 * Builds a {@link StarknetRpc} over `endpoints`, tried in order, sending requests with the provided `HttpClient`
 * (e.g. `FetchHttpClient.layer`). `timeout` (default 30 seconds) bounds each attempt, `retries` (default 3) and
 * `retryDelay` (default 500 millis) set the backoff before falling back: see {@link JsonRpc.Unavailable}.
 * `network` is a preset name or a custom network: see
 * [Networks](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#networks).
 *
 * Fails with a `Config.ConfigError` naming the option when `timeout` is not positive, `retries` is not an integer of at
 * least 0 or `retryDelay` is negative.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: {
  readonly network: StarknetNetwork.StarknetNetworkInput
  readonly endpoints: Arr.NonEmptyReadonlyArray<StarknetRpcEndpoint>
  readonly timeout?: Duration.Input | undefined
  readonly retries?: number | undefined
  readonly retryDelay?: Duration.Input | undefined
}): Layer.Layer<StarknetRpc, Config.ConfigError, HttpClient.HttpClient> =>
  Layer.effect(
    StarknetRpc,
    Effect.gen(function*() {
      const network = StarknetNetwork.make(options.network)
      const expectedChainId = network.chainId

      const rpc = yield* JsonRpc.make({
        spanPrefix: "StarknetRpc",
        network: network.name,
        endpoints: options.endpoints,
        timeout: options.timeout,
        retries: options.retries,
        retryDelay: options.retryDelay,
        codes,
        checkNetwork: (send, endpoint) =>
          send(RpcMethods.chainId, {}).pipe(
            Effect.flatMap((chainId) =>
              chainId === expectedChainId
                ? Effect.succeed(expectedChainId)
                : Effect.fail(
                  new StarknetRpcError({
                    reason: new JsonRpc.WrongNetwork({ expected: expectedChainId, actual: chainId }),
                    method: RpcMethods.chainId.name,
                    endpoint,
                    cause: new Error(`expected chain ID ${expectedChainId} for ${network.name}, got ${chainId}`)
                  })
                )
            )
          ),
        latest: (call) => call(RpcMethods.blockNumber, {}),
        makeError: (fields: JsonRpc.ErrorFields) => new StarknetRpcError(fields)
      })
      type Endpoint = JsonRpc.Endpoint<StarknetNetwork.StarknetChainId, StarknetRpcError>

      const getEventsOn = (endpoint: Endpoint, filter: StarknetEventsFilter) =>
        Effect.gen(function*() {
          const method = RpcMethods.getEvents.name
          const page = yield* rpc.callAt(endpoint, RpcMethods.getEvents, {
            filter: {
              address: filter.address,
              from_block: { block_number: filter.fromBlock },
              to_block: { block_number: filter.toBlock },
              ...(filter.keys !== undefined && { keys: filter.keys }),
              chunk_size: filter.chunkSize ?? 1000,
              ...(filter.cursor !== undefined && { continuation_token: filter.cursor.cursor })
            }
          }, filter.toBlock)
          const invalid = page.events.find((event) =>
            event.blockNumber < filter.fromBlock || event.blockNumber > filter.toBlock ||
            event.fromAddress !== filter.address
          )
          if (invalid !== undefined) {
            return yield* rpc.fail(
              endpoint,
              method,
              new JsonRpc.InvalidResponse(),
              new Error(`event of ${invalid.transactionHash} in block ${invalid.blockNumber} is outside the filter`)
            )
          }
          return {
            events: page.events,
            cursor: page.continuation_token === undefined ? undefined : StarknetEventsCursor.make({
              endpoint: endpoint.name,
              cursor: page.continuation_token
            })
          }
        })

      const getEvents = (filter: StarknetEventsFilter): Effect.Effect<StarknetEventsPage, StarknetRpcError> => {
        if (filter.fromBlock > filter.toBlock) return Effect.succeed({ events: [], cursor: undefined })
        // a cursor only means something to the endpoint that issued it
        return rpc.withCursor(RpcMethods.getEvents.name, filter.cursor, (endpoint) => getEventsOn(endpoint, filter))
      }

      // a block number is only asked to an endpoint whose head has reached it
      const atBlock = <Params, A>(method: JsonRpc.Method<Params, A>, params: Params, id: StarknetBlockId) =>
        "blockNumber" in id ? rpc.requestAt(method, params, id.blockNumber) : rpc.request(method, params)

      return StarknetRpc.of({
        network,
        chainId: rpc.withFallback(rpc.checkNetwork),
        blockNumber: rpc.withFallback(rpc.head),
        request: rpc.request,
        requestAt: rpc.requestAt,
        getBlockWithTxHashes: ({ blockNumber }) =>
          rpc.requestAt(RpcMethods.getBlockWithTxHashes, { block_id: { block_number: blockNumber } }, blockNumber),
        getEvents,
        call: (options) =>
          rpc.requestAt(RpcMethods.call, {
            request: {
              contract_address: options.contractAddress,
              entry_point_selector: options.entryPointSelector,
              calldata: options.calldata
            },
            block_id: { block_number: options.blockNumber }
          }, options.blockNumber),
        getTransactionReceipt: ({ transactionHash }) =>
          rpc.request(RpcMethods.getTransactionReceipt, { transaction_hash: transactionHash }),
        getTransactionStatus: ({ transactionHash }) =>
          rpc.request(RpcMethods.getTransactionStatus, { transaction_hash: transactionHash }).pipe(
            Effect.catchIf((error) => {
              const errors = JsonRpc.errorsOf(error).filter((each) => each instanceof StarknetRpcError)
              return errors.some((each) => each.code === TXN_HASH_NOT_FOUND) &&
                errors.every((each) => JsonRpc.isTransient(each.reason))
            }, () => Effect.succeed(null))
          ),
        getNonce: (options) =>
          atBlock(RpcMethods.getNonce, { block_id: blockIdOf(options), contract_address: options.address }, options),
        getClassHashAt: ({ address, blockTag }) =>
          rpc.request(RpcMethods.getClassHashAt, { block_id: blockTag, contract_address: address }),
        estimateFee: ({ blockTag, skipValidate, transactions }) =>
          rpc.request(RpcMethods.estimateFee, {
            request: Arr.map(transactions, broadcasted),
            simulation_flags: skipValidate === true ? ["SKIP_VALIDATE"] : [],
            block_id: blockTag
          }),
        addInvokeTransaction: ({ transaction }) =>
          rpc.request(RpcMethods.addInvokeTransaction, { invoke_transaction: invoke(transaction) }).pipe(
            Effect.map(({ transactionHash }) => transactionHash)
          ),
        addDeployAccountTransaction: ({ transaction }) =>
          rpc.request(RpcMethods.addDeployAccountTransaction, {
            deploy_account_transaction: deployAccount(transaction)
          }),
        addDeclareTransaction: ({ transaction }) =>
          rpc.request(RpcMethods.addDeclareTransaction, { declare_transaction: declare(transaction) }),
        specVersion: rpc.request(RpcMethods.specVersion, {}),
        blockHashAndNumber: rpc.request(RpcMethods.blockHashAndNumber, {}),
        syncing: rpc.request(RpcMethods.syncing, {}),
        getBlockWithTxs: (id) => atBlock(RpcMethods.getBlockWithTxs, { block_id: blockIdOf(id) }, id),
        getBlockWithReceipts: (id) => atBlock(RpcMethods.getBlockWithReceipts, { block_id: blockIdOf(id) }, id),
        getBlockTransactionCount: (id) => atBlock(RpcMethods.getBlockTransactionCount, { block_id: blockIdOf(id) }, id),
        getStateUpdate: (options) =>
          atBlock(
            RpcMethods.getStateUpdate,
            { block_id: blockIdOf(options), contract_addresses: options.contractAddresses },
            options
          ),
        getStorageAt: (options) =>
          atBlock(
            RpcMethods.getStorageAt,
            { contract_address: options.address, key: options.key, block_id: blockIdOf(options) },
            options
          ),
        getTransactionByHash: ({ transactionHash }) =>
          rpc.request(RpcMethods.getTransactionByHash, { transaction_hash: transactionHash }),
        getTransactionByBlockIdAndIndex: (options) =>
          atBlock(
            RpcMethods.getTransactionByBlockIdAndIndex,
            { block_id: blockIdOf(options), index: options.index },
            options
          ),
        getClass: (options) =>
          atBlock(RpcMethods.getClass, { block_id: blockIdOf(options), class_hash: options.classHash }, options),
        getClassAt: (options) =>
          atBlock(RpcMethods.getClassAt, { block_id: blockIdOf(options), contract_address: options.address }, options),
        getStorageProof: (options) =>
          atBlock(RpcMethods.getStorageProof, {
            block_id: blockIdOf(options),
            class_hashes: options.classHashes,
            contract_addresses: options.contractAddresses,
            contracts_storage_keys: options.contractsStorageKeys?.map((each) => ({
              contract_address: each.contractAddress,
              storage_keys: each.storageKeys
            }))
          }, options),
        getMessagesStatus: ({ l1TransactionHash }) =>
          rpc.request(RpcMethods.getMessagesStatus, { transaction_hash: l1TransactionHash }),
        estimateMessageFee: (options) =>
          atBlock(RpcMethods.estimateMessageFee, {
            message: {
              from_address: options.fromAddress,
              to_address: options.toAddress,
              entry_point_selector: options.entryPointSelector,
              payload: options.payload
            },
            block_id: blockIdOf(options)
          }, options),
        traceTransaction: ({ transactionHash }) =>
          rpc.request(RpcMethods.traceTransaction, { transaction_hash: transactionHash }),
        traceBlockTransactions: (id) => atBlock(RpcMethods.traceBlockTransactions, { block_id: blockIdOf(id) }, id),
        simulateTransactions: (options) =>
          atBlock(RpcMethods.simulateTransactions, {
            block_id: blockIdOf(options),
            transactions: options.transactions.map(broadcasted),
            simulation_flags: [
              ...(options.skipValidate === true ? ["SKIP_VALIDATE" as const] : []),
              ...(options.skipFeeCharge === true ? ["SKIP_FEE_CHARGE" as const] : [])
            ]
          }, options)
      })
    })
  )

/**
 * Builds a {@link StarknetRpc} like {@link layer}, reading the options from `Config`. Endpoint URLs stay `Redacted`.
 *
 * @example
 * ```ts
 * import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
 * import * as Config from "effect/Config"
 *
 * const RpcLive = StarknetRpc.layerConfig({
 *   network: Config.succeed("Starknet"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STARKNET_RPC_URL") })])
 * })
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<Parameters<typeof layer>[0]>
): Layer.Layer<StarknetRpc, Config.ConfigError, HttpClient.HttpClient> =>
  Layer.unwrap(Effect.map(Config.unwrap(options), layer))
