/**
 * The EVM JSON-RPC methods over an ordered list of endpoints with fallback, one request per call. Methods are named
 * after the JSON-RPC method without its namespace (`eth_getLogs` is `getLogs`). The fallback rules and the error
 * reasons are described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#endpoint-fallback).
 *
 * @example
 * ```ts
 * import type { EvmLog } from "@effect-blockchain/evm/EvmLog"
 * import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
 * import * as Effect from "effect/Effect"
 *
 * // dates logs with one `eth_getBlockByNumber` per distinct block
 * const withTimestamps = (logs: ReadonlyArray<EvmLog>) =>
 *   Effect.gen(function*() {
 *     const rpc = yield* EvmRpc.EvmRpc
 *     const blocks = yield* Effect.forEach(
 *       new Set(logs.map((log) => log.blockNumber)),
 *       (blockNumber) => rpc.getBlockByNumber({ blockNumber }),
 *       { concurrency: 4 }
 *     )
 *     const timestamps = new Map(blocks.map((block) => [block.number, block.timestamp]))
 *     return logs.map((log) => ({ ...log, timestamp: timestamps.get(log.blockNumber) }))
 *   })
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
import * as Order from "effect/Order"
import type * as Redacted from "effect/Redacted"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import type { EvmAddress } from "./EvmAddress.ts"
import type { EvmBlock, EvmBlockWithTransactions } from "./EvmBlock.ts"
import type { EvmFeeHistory } from "./EvmFeeHistory.ts"
import type { EvmHexData } from "./EvmHexData.ts"
import type { EvmLog } from "./EvmLog.ts"
import * as EvmNetwork from "./EvmNetwork.ts"
import type { EvmCallFrame, EvmTransactionTrace } from "./EvmTrace.ts"
import type { EvmTransaction, EvmTransactionReceipt } from "./EvmTransaction.ts"
import type { EvmTransactionHash } from "./EvmTransactionHash.ts"
import * as RpcMethods from "./internal/rpcMethods.ts"

/**
 * A JSON-RPC endpoint. The `name` is shown in errors and spans, the `url` is never logged.
 *
 * @since 0.1.0
 * @category models
 */
export interface EvmRpcEndpoint {
  readonly name: string
  readonly url: Redacted.Redacted<string>
}

/**
 * A failed call, with a {@link JsonRpc.Reason} as `reason`.
 *
 * On EVM, `Unavailable` includes the codes -32005, -32603, -32007, -1 and 429, `InvalidResponse` a log outside the
 * `getLogs` filter, and `Lagging` a head below the requested block.
 *
 * @since 0.1.0
 * @category errors
 */
export class EvmRpcError extends Schema.TaggedError<EvmRpcError>()("EvmRpcError", {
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
 * An `eth_getLogs` filter over the inclusive block range `[fromBlock, toBlock]`, matching the logs of any of
 * `addresses`. The addresses are always sent as the JSON-RPC `address` array.
 *
 * @since 0.1.0
 * @category models
 */
export interface EvmLogsFilter {
  readonly addresses: Arr.NonEmptyReadonlyArray<EvmAddress>
  readonly fromBlock: bigint
  readonly toBlock: bigint
  readonly topics?: ReadonlyArray<EvmHexData | ReadonlyArray<EvmHexData> | null> | undefined
}

/**
 * The block a state read is made at: `latest` is the head, `pending` adds the transactions of the node's pool, `safe`
 * and `finalized` are the heads the consensus layer marks safe and finalized, and `earliest` is the genesis block.
 *
 * @since 0.3.0
 * @category models
 */
export type EvmBlockTag = "latest" | "pending" | "safe" | "finalized" | "earliest"

/**
 * The block a state read is made at: a moving `blockTag`, or the end of a `blockNumber`, which only an endpoint whose
 * head has reached it answers.
 *
 * @since 0.8.0
 * @category models
 */
export type EvmBlockPosition = { readonly blockTag: EvmBlockTag } | { readonly blockNumber: bigint }

/**
 * An {@link EvmBlockPosition}, or the end of the block `blockHash`
 * ([EIP-1898](https://eips.ethereum.org/EIPS/eip-1898)).
 *
 * @since 0.11.0
 * @category models
 */
export type EvmBlockId = EvmBlockPosition | { readonly blockHash: EvmHexData }

/**
 * A JSON object left undecoded, under its JSON-RPC field names: a block or state override, a bad block.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmJsonObject = { readonly [field: string]: Schema.Json }

/**
 * The addresses and storage keys a transaction reads, which it can declare to pay less gas for them
 * ([EIP-2930](https://eips.ethereum.org/EIPS/eip-2930)).
 *
 * @since 0.11.0
 * @category models
 */
export type EvmAccessList = ReadonlyArray<{
  readonly address: EvmAddress
  readonly storageKeys: ReadonlyArray<EvmHexData>
}>

/**
 * A call that is not sent: every field is optional, as in the `GenericTransaction` of the execution-apis spec. Fees and
 * `value` are in wei.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmCallRequest {
  readonly from?: EvmAddress | undefined
  readonly to?: EvmAddress | undefined
  readonly gas?: bigint | undefined
  readonly gasPrice?: bigint | undefined
  readonly maxFeePerGas?: bigint | undefined
  readonly maxPriorityFeePerGas?: bigint | undefined
  readonly value?: bigint | undefined
  readonly nonce?: bigint | undefined
  readonly data?: EvmHexData | undefined
  readonly accessList?: EvmAccessList | undefined
}

/**
 * The Merkle proof of an account and of some of its storage slots
 * ([EIP-1186](https://eips.ethereum.org/EIPS/eip-1186)), against the state root of the block.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmAccountProof {
  readonly address: EvmAddress
  readonly accountProof: ReadonlyArray<EvmHexData>
  readonly balance: bigint
  readonly codeHash: EvmHexData
  readonly nonce: bigint
  readonly storageHash: EvmHexData
  readonly storageProof: ReadonlyArray<{
    readonly key: bigint
    readonly value: bigint
    readonly proof: ReadonlyArray<EvmHexData>
  }>
}

/**
 * One call of an `eth_simulateV1` block: `status` is 1 for a success and 0 for a revert, with the node's `error`.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmSimulatedCall {
  readonly status: number
  readonly returnData: EvmHexData
  readonly gasUsed: bigint
  readonly logs: ReadonlyArray<EvmLog>
  readonly error?: { readonly code: number; readonly message: string; readonly data?: string }
}

/**
 * One block of an `eth_simulateV1` result, with the result of each of its calls in order.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmSimulatedBlock {
  readonly number: bigint
  readonly hash: EvmHexData
  readonly parentHash: EvmHexData
  readonly timestamp: bigint
  readonly calls: ReadonlyArray<EvmSimulatedCall>
}

/**
 * The calls of one simulated block, run in order, with the block fields (`number`, `time`, `baseFeePerGas`...) and the
 * account state (`balance`, `nonce`, `code`, `state`...) replaced first, as in the execution-apis spec.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmBlockStateCalls {
  readonly calls: ReadonlyArray<EvmCallRequest>
  readonly blockOverrides?: EvmJsonObject | undefined
  readonly stateOverrides?: EvmJsonObject | undefined
}

/**
 * The sync progress of a node: the block it started from, the one it reached and the highest one it knows.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmSyncStatus {
  readonly startingBlock: bigint
  readonly currentBlock: bigint
  readonly highestBlock: bigint
}

/**
 * A block a node refused: its hash, its RLP encoding and the block as the node decoded it.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmBadBlock {
  readonly hash: EvmHexData
  readonly rlp: EvmHexData
  readonly block: EvmJsonObject
}

/**
 * The EVM JSON-RPC service: one member per method, and `request` and `requestAt` for a method it does not wrap.
 *
 * @example
 * ```ts
 * import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
 * import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
 * import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 *
 * // `trace_filter` of the Erigon and Reth `trace` namespace: the traces of the calls to some addresses
 * const traceFilter = JsonRpc.method({
 *   name: "trace_filter",
 *   params: Schema.Tuple([
 *     Schema.Struct({ fromBlock: Schema.String, toBlock: Schema.String, toAddress: Schema.Array(Schema.String) })
 *   ]),
 *   result: Schema.Array(Schema.Struct({ blockNumber: Schema.Number, transactionHash: Schema.optional(Schema.String) }))
 * })
 *
 * declare const contract: EvmAddress
 *
 * // the calls to `contract` in blocks 100 to 200, only from an endpoint whose head has reached block 200
 * const calls = Effect.gen(function*() {
 *   const rpc = yield* EvmRpc.EvmRpc
 *   return yield* rpc.requestAt(
 *     traceFilter,
 *     [{ fromBlock: "0x64", toBlock: "0xc8", toAddress: [contract] }],
 *     BigInt(200)
 *   )
 * })
 * ```
 *
 * @since 0.1.0
 * @category services
 */
export class EvmRpc extends Context.Service<EvmRpc, {
  /** The network resolved from the `network` option of {@link layer}. */
  readonly network: EvmNetwork.EvmNetwork
  /** `eth_chainId`, verified against `network` once per endpoint then served from that check. */
  readonly chainId: Effect.Effect<EvmNetwork.EvmChainId, EvmRpcError>
  /** `eth_blockNumber` */
  readonly blockNumber: Effect.Effect<bigint, EvmRpcError>
  /**
   * Sends `method`, a JSON-RPC method this service does not wrap, with fallback, and decodes its result. See
   * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#methods-the-library-does-not-wrap).
   *
   * @since 0.12.0
   */
  readonly request: <Params, A>(method: JsonRpc.Method<Params, A>, params: Params) => Effect.Effect<A, EvmRpcError>
  /**
   * `request`, only answered by an endpoint whose head has reached `toBlock`.
   *
   * @since 0.12.0
   */
  readonly requestAt: <Params, A>(
    method: JsonRpc.Method<Params, A>,
    params: Params,
    toBlock: bigint
  ) => Effect.Effect<A, EvmRpcError>
  /**
   * `eth_getBlockByNumber`, only answered by an endpoint whose head has reached `blockNumber`, with the transaction
   * hashes or, when `fullTransactions` is `true`, the transactions. A block unknown to an endpoint past it (`null`)
   * fails with `Lagging`: every node keeps the headers of its chain, so the reply came from a backend node behind the
   * provider's head. A block whose `number` is not the requested one fails with `InvalidResponse`.
   */
  readonly getBlockByNumber: {
    (options: {
      readonly blockNumber: bigint
      readonly fullTransactions?: false | undefined
    }): Effect.Effect<EvmBlock, EvmRpcError>
    (options: {
      readonly blockNumber: bigint
      readonly fullTransactions: true
    }): Effect.Effect<EvmBlockWithTransactions, EvmRpcError>
  }
  /**
   * `eth_getBlockReceipts`: the receipts of the transactions of `blockNumber`, in block order, only answered by an
   * endpoint whose head has reached it. A block unknown to an endpoint past it (`null`) fails with `Lagging`, a
   * receipt of another block with `InvalidResponse`.
   *
   * @since 0.8.0
   */
  readonly getBlockReceipts: (options: {
    readonly blockNumber: bigint
  }) => Effect.Effect<ReadonlyArray<EvmTransactionReceipt>, EvmRpcError>
  /**
   * `eth_getBalance`: the balance of `address` in wei at the end of `blockNumber`, only answered by an endpoint whose
   * head has reached `blockNumber`. A block older than the endpoint's state history needs an archive endpoint: pruned
   * nodes answer with provider-specific codes (-32000, -32602, -32603), which fall back but never map to `Pruned`.
   *
   * @since 0.3.0
   */
  readonly getBalance: (options: {
    readonly address: EvmAddress
    readonly blockNumber: bigint
  }) => Effect.Effect<bigint, EvmRpcError>
  /**
   * `eth_getCode`: the code of `address` at the end of `blockNumber`, `0x` for an address without code, only answered
   * by an endpoint whose head has reached `blockNumber`. An account delegating to a contract
   * ([EIP-7702](https://eips.ethereum.org/EIPS/eip-7702)) has the code `0xef0100` followed by the contract address.
   *
   * @since 0.8.0
   */
  readonly getCode: (options: {
    readonly address: EvmAddress
    readonly blockNumber: bigint
  }) => Effect.Effect<EvmHexData, EvmRpcError>
  /**
   * `eth_getLogs`, only answered by an endpoint whose head has reached `toBlock`. Logs are returned in chain order:
   * sorted by block then log index. A removed, pending or out-of-filter log fails with `InvalidResponse`. An empty
   * range returns `[]`.
   */
  readonly getLogs: (filter: EvmLogsFilter) => Effect.Effect<ReadonlyArray<EvmLog>, EvmRpcError>
  /**
   * `eth_getTransactionByHash`: the transaction, pending or included, or `null` when the answering endpoint does not
   * know it. `null` does not fall back: an endpoint behind the head or with another pool answers it too.
   *
   * @since 0.3.0
   */
  readonly getTransactionByHash: (options: {
    readonly hash: EvmTransactionHash
  }) => Effect.Effect<EvmTransaction | null, EvmRpcError>
  /**
   * `eth_getTransactionReceipt`: the receipt, or `null` until the answering endpoint has the transaction in a block.
   * `null` does not fall back.
   *
   * @since 0.3.0
   */
  readonly getTransactionReceipt: (options: {
    readonly hash: EvmTransactionHash
  }) => Effect.Effect<EvmTransactionReceipt | null, EvmRpcError>
  /**
   * `eth_sendRawTransaction`: submits a signed transaction and returns its hash. A retry or a fallback sends the same
   * bytes, so it never creates a second transaction, but a node that already has them refuses the second copy. A
   * refusal (`already known`, `nonce too low`, `replacement transaction underpriced`, `insufficient funds`...) is
   * `Rejected`, with the node's message in `cause`.
   *
   * @since 0.3.0
   */
  readonly sendRawTransaction: (options: {
    readonly signed: EvmHexData
  }) => Effect.Effect<EvmTransactionHash, EvmRpcError>
  /**
   * `eth_getTransactionCount`: the number of transactions sent by `address` at `blockTag` or at the end of
   * `blockNumber`, which is the nonce of its next one. `pending` counts the transactions of the answering node's pool,
   * which differs between nodes. A `blockNumber` older than the endpoint's state history needs an archive endpoint.
   *
   * @since 0.3.0
   */
  readonly getTransactionCount: (
    options: { readonly address: EvmAddress } & EvmBlockPosition
  ) => Effect.Effect<bigint, EvmRpcError>
  /**
   * `eth_estimateGas`: the gas a call needs at a block. A `blockNumber` is only sent to an endpoint whose head has
   * reached it. Without a block, the request leaves it out and the answering node chooses it: the execution-apis spec
   * sets no default, and geth 1.17 uses `latest` (`internal/ethapi/api.go`). A call that reverts is `Rejected`, with
   * the node's message in `cause`.
   *
   * @since 0.3.0
   */
  readonly estimateGas: (options: EvmCallRequest & Partial<EvmBlockId>) => Effect.Effect<bigint, EvmRpcError>
  /**
   * `eth_call`: the data a call returns at a block, without a transaction. A `blockNumber` is only sent to an endpoint
   * whose head has reached it. A call that reverts is `Rejected` (code 3 on geth and its forks), with the node's
   * message in `cause`.
   *
   * @example
   * ```ts
   * import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
   * import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
   * import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
   * import * as Effect from "effect/Effect"
   *
   * // USDC `decimals()` at the end of block 26083549
   * const decimals = Effect.gen(function*() {
   *   const rpc = yield* EvmRpc.EvmRpc
   *   return yield* rpc.call({
   *     to: EvmAddress.make("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
   *     data: EvmHexData.make("0x313ce567"),
   *     blockNumber: BigInt(26083549)
   *   })
   * })
   * ```
   *
   * @since 0.5.0
   */
  readonly call: (options: EvmCallRequest & EvmBlockId) => Effect.Effect<EvmHexData, EvmRpcError>
  /**
   * `eth_feeHistory`: the fees of the `blockCount` blocks ending at `newestBlock`, with the priority fees at
   * `rewardPercentiles` (each between 0 and 100, in ascending order). A node may return fewer blocks.
   *
   * @since 0.3.0
   */
  readonly feeHistory: (options: {
    readonly blockCount: number
    readonly newestBlock: EvmBlockTag
    readonly rewardPercentiles: ReadonlyArray<number>
  }) => Effect.Effect<EvmFeeHistory, EvmRpcError>
  /**
   * `debug_traceTransaction` with the `callTracer`: the calls of an included transaction as a tree, internal value
   * transfers included. An endpoint without the `debug` namespace, or without the state of the block, answers
   * `Rejected` and the next one is tried.
   *
   * @since 0.8.0
   */
  readonly traceTransaction: (options: {
    readonly hash: EvmTransactionHash
  }) => Effect.Effect<EvmCallFrame, EvmRpcError>
  /**
   * `debug_traceBlockByNumber` with the `callTracer`: one trace per transaction of `blockNumber`, in block order, only
   * answered by an endpoint whose head has reached it. An endpoint without the `debug` namespace, or without the state
   * of the block, answers `Rejected` and the next one is tried.
   *
   * @since 0.8.0
   */
  readonly traceBlockByNumber: (options: {
    readonly blockNumber: bigint
  }) => Effect.Effect<ReadonlyArray<EvmTransactionTrace>, EvmRpcError>
  /**
   * `eth_getBlockByHash`, with the transaction hashes or, when `fullTransactions` is `true`, the transactions, or
   * `null` when the answering endpoint does not know the block. `null` does not fall back: a block off the canonical
   * chain is unknown to every endpoint.
   *
   * @since 0.11.0
   */
  readonly getBlockByHash: {
    (options: {
      readonly blockHash: EvmHexData
      readonly fullTransactions?: false | undefined
    }): Effect.Effect<EvmBlock | null, EvmRpcError>
    (options: {
      readonly blockHash: EvmHexData
      readonly fullTransactions: true
    }): Effect.Effect<EvmBlockWithTransactions | null, EvmRpcError>
  }
  /**
   * `eth_getBlockTransactionCountByHash`: the number of transactions of the block `blockHash`, or `null` when the
   * answering endpoint does not know it. `null` does not fall back.
   *
   * @since 0.11.0
   */
  readonly getBlockTransactionCountByHash: (options: {
    readonly blockHash: EvmHexData
  }) => Effect.Effect<number | null, EvmRpcError>
  /**
   * `eth_getBlockTransactionCountByNumber`: the number of transactions of a block. A block unknown to an endpoint past
   * it fails with `Lagging`, like `getBlockByNumber`.
   *
   * @since 0.11.0
   */
  readonly getBlockTransactionCountByNumber: (options: EvmBlockPosition) => Effect.Effect<number, EvmRpcError>
  /**
   * `eth_getTransactionByBlockHashAndIndex`: the transaction at `index` of the block `blockHash`, or `null` when the
   * answering endpoint does not know the block or the block has no such index. `null` does not fall back.
   *
   * @since 0.11.0
   */
  readonly getTransactionByBlockHashAndIndex: (options: {
    readonly blockHash: EvmHexData
    readonly index: number
  }) => Effect.Effect<EvmTransaction | null, EvmRpcError>
  /**
   * `eth_getTransactionByBlockNumberAndIndex`: the transaction at `index` of a block, or `null` when the block has no
   * such index, only answered by an endpoint whose head has reached `blockNumber`.
   *
   * @since 0.11.0
   */
  readonly getTransactionByBlockNumberAndIndex: (
    options: { readonly index: number } & EvmBlockPosition
  ) => Effect.Effect<EvmTransaction | null, EvmRpcError>
  /**
   * `eth_getStorageAt`: the 32 bytes of the storage `slot` of `address`. A block older than the endpoint's state
   * history needs an archive endpoint, as in `getBalance`.
   *
   * @since 0.11.0
   */
  readonly getStorageAt: (
    options: { readonly address: EvmAddress; readonly slot: bigint } & EvmBlockId
  ) => Effect.Effect<EvmHexData, EvmRpcError>
  /**
   * `eth_getProof`: the Merkle proof of `address` and of its `storageKeys` slots. A node without the state of the
   * block answers `Rejected` and the next endpoint is tried.
   *
   * @since 0.11.0
   */
  readonly getProof: (
    options: { readonly address: EvmAddress; readonly storageKeys: ReadonlyArray<bigint> } & EvmBlockId
  ) => Effect.Effect<EvmAccountProof, EvmRpcError>
  /**
   * `eth_gasPrice`: the gas price the answering endpoint suggests for a legacy transaction, in wei.
   *
   * @since 0.11.0
   */
  readonly gasPrice: Effect.Effect<bigint, EvmRpcError>
  /**
   * `eth_maxPriorityFeePerGas`: the priority fee the answering endpoint suggests, in wei.
   *
   * @since 0.11.0
   */
  readonly maxPriorityFeePerGas: Effect.Effect<bigint, EvmRpcError>
  /**
   * `eth_blobBaseFee`: the base fee per blob gas of the next block, in wei
   * ([EIP-4844](https://eips.ethereum.org/EIPS/eip-4844)).
   *
   * @since 0.11.0
   */
  readonly blobBaseFee: Effect.Effect<bigint, EvmRpcError>
  /**
   * `eth_createAccessList`: the access list `call` reads and the gas it uses with that list. A call that reverts keeps
   * its list, with the node's message in `error`.
   *
   * @since 0.11.0
   */
  readonly createAccessList: (
    options: { readonly call: EvmCallRequest } & EvmBlockId
  ) => Effect.Effect<
    { readonly accessList: EvmAccessList; readonly gasUsed: bigint; readonly error?: string },
    EvmRpcError
  >
  /**
   * `eth_simulateV1`: runs `blockStateCalls` as consecutive blocks on top of a block, without sending them.
   * `validation` checks nonces, balances and fees as for a real transaction, `traceTransfers` adds a log for each
   * native transfer. A node without the method answers `Rejected` and the next endpoint is tried.
   *
   * @since 0.11.0
   */
  readonly simulateV1: (
    options: {
      readonly blockStateCalls: ReadonlyArray<EvmBlockStateCalls>
      readonly validation?: boolean | undefined
      readonly traceTransfers?: boolean | undefined
    } & EvmBlockId
  ) => Effect.Effect<ReadonlyArray<EvmSimulatedBlock>, EvmRpcError>
  /**
   * `eth_syncing`: the sync progress of the answering endpoint, `false` when it is synced.
   *
   * @since 0.11.0
   */
  readonly syncing: Effect.Effect<EvmSyncStatus | false, EvmRpcError>
  /**
   * `net_version`: the network ID of the answering endpoint, as a decimal string.
   *
   * @since 0.11.0
   */
  readonly version: Effect.Effect<string, EvmRpcError>
  /**
   * `net_listening`: whether the answering endpoint accepts peer connections.
   *
   * @since 0.11.0
   */
  readonly listening: Effect.Effect<boolean, EvmRpcError>
  /**
   * `net_peerCount`: the number of peers of the answering endpoint.
   *
   * @since 0.11.0
   */
  readonly peerCount: Effect.Effect<number, EvmRpcError>
  /**
   * `web3_clientVersion`: the client name and version of the answering endpoint.
   *
   * @since 0.11.0
   */
  readonly clientVersion: Effect.Effect<string, EvmRpcError>
  /**
   * `web3_sha3`: the Keccak-256 hash of `data`, computed by the answering endpoint.
   *
   * @since 0.11.0
   */
  readonly sha3: (options: { readonly data: EvmHexData }) => Effect.Effect<EvmHexData, EvmRpcError>
  /**
   * `debug_getRawBlock`: the RLP encoding of a block. An endpoint without the `debug` namespace answers `Rejected`
   * and the next one is tried, as for the other `debug` methods.
   *
   * @since 0.11.0
   */
  readonly getRawBlock: (options: EvmBlockId) => Effect.Effect<EvmHexData, EvmRpcError>
  /**
   * `debug_getRawHeader`: the RLP encoding of a block header.
   *
   * @since 0.11.0
   */
  readonly getRawHeader: (options: EvmBlockId) => Effect.Effect<EvmHexData, EvmRpcError>
  /**
   * `debug_getRawReceipts`: the binary encoding of each receipt of a block, in block order
   * ([EIP-2718](https://eips.ethereum.org/EIPS/eip-2718)).
   *
   * @since 0.11.0
   */
  readonly getRawReceipts: (options: EvmBlockId) => Effect.Effect<ReadonlyArray<EvmHexData>, EvmRpcError>
  /**
   * `debug_getRawTransaction`: the binary encoding of a transaction, as signed.
   *
   * @since 0.11.0
   */
  readonly getRawTransaction: (options: {
    readonly hash: EvmTransactionHash
  }) => Effect.Effect<EvmHexData, EvmRpcError>
  /**
   * `debug_getBadBlocks`: the blocks the answering endpoint refused since it started.
   *
   * @since 0.11.0
   */
  readonly getBadBlocks: Effect.Effect<ReadonlyArray<EvmBadBlock>, EvmRpcError>
}>()("@effect-blockchain/evm/EvmRpc") {}

// the JSON-RPC codes viem 2.57.11 retries (`utils/buildRequest.ts`, `shouldRetry`): limit exceeded, internal error,
// QuickNode rate limit, unknown error and Alchemy's batch rate limit. The endpoint is struggling: retry then fall back
const codes: ReadonlyMap<number, JsonRpc.CodeReason> = new Map(
  [-32005, -32603, -32007, -1, 429].map((code) => [code, "Unavailable"])
)

const callTracer = { tracer: "callTracer" } as const

const byTransactionIndex = Order.mapInput(Order.Number, (receipt: EvmTransactionReceipt) => receipt.transactionIndex)

const byBlockThenIndex = Order.combine(
  Order.mapInput(Order.BigInt, (log: EvmLog) => log.blockNumber),
  Order.mapInput(Order.Number, (log: EvmLog) => log.logIndex)
)

const blockParamOf = (id: EvmBlockId) =>
  "blockNumber" in id ? id.blockNumber : "blockHash" in id ? { blockHash: id.blockHash } : id.blockTag

const rawBlockOf = (id: EvmBlockId) =>
  "blockNumber" in id ? id.blockNumber : "blockHash" in id ? id.blockHash : id.blockTag

const numberOrTagOf = (position: EvmBlockPosition) =>
  "blockNumber" in position ? position.blockNumber : position.blockTag

type BlockFields = {
  readonly blockTag?: EvmBlockTag | undefined
  readonly blockNumber?: bigint | undefined
  readonly blockHash?: EvmHexData | undefined
}

// `eth_call` and `eth_estimateGas` take the call fields and the block in one object
const callOf = (
  { blockTag: _blockTag, blockNumber: _blockNumber, blockHash: _blockHash, ...call }: EvmCallRequest & BlockFields
): EvmCallRequest => call

const blockIdOf = ({ blockHash, blockNumber, blockTag }: BlockFields): EvmBlockId | undefined =>
  blockNumber !== undefined
    ? { blockNumber }
    : blockHash !== undefined
    ? { blockHash }
    : blockTag !== undefined
    ? { blockTag }
    : undefined

/**
 * Builds an {@link EvmRpc} over `endpoints`, tried in order, sending requests with the provided `HttpClient`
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
  readonly network: EvmNetwork.EvmNetworkInput
  readonly endpoints: Arr.NonEmptyReadonlyArray<EvmRpcEndpoint>
  readonly timeout?: Duration.Input | undefined
  readonly retries?: number | undefined
  readonly retryDelay?: Duration.Input | undefined
}): Layer.Layer<EvmRpc, Config.ConfigError, HttpClient.HttpClient> =>
  Layer.effect(
    EvmRpc,
    Effect.gen(function*() {
      const network = EvmNetwork.make(options.network)
      const expectedChainId = network.chainId
      const rpc = yield* JsonRpc.make({
        spanPrefix: "EvmRpc",
        network: network.name,
        endpoints: options.endpoints,
        timeout: options.timeout,
        retries: options.retries,
        retryDelay: options.retryDelay,
        codes,
        checkNetwork: (send, endpoint) =>
          send(RpcMethods.chainId, []).pipe(
            Effect.flatMap((chainId) =>
              chainId === expectedChainId ?
                Effect.succeed(expectedChainId) :
                Effect.fail(
                  new EvmRpcError({
                    reason: new JsonRpc.WrongNetwork({ expected: String(expectedChainId), actual: String(chainId) }),
                    method: RpcMethods.chainId.name,
                    endpoint,
                    cause: new Error(`expected chain ID ${expectedChainId} for ${network.name}, got ${chainId}`)
                  })
                )
            )
          ),
        latest: (call) => call(RpcMethods.blockNumber, []),
        makeError: (fields: JsonRpc.ErrorFields) => new EvmRpcError(fields)
      })
      type Endpoint = JsonRpc.Endpoint<EvmNetwork.EvmChainId, EvmRpcError>

      const invalidBlock = (endpoint: Endpoint, method: string, answered: bigint, blockNumber: bigint) =>
        rpc.fail(
          endpoint,
          method,
          new JsonRpc.InvalidResponse(),
          new Error(`block ${answered} answered for block ${blockNumber}`)
        )

      // a read of `blockNumber` that every node past it can answer: `null` is `Lagging`
      const knownBlockOn = <Params, A>(
        endpoint: Endpoint,
        method: JsonRpc.Method<Params, A | null>,
        params: Params,
        blockNumber: bigint
      ) =>
        Effect.gen(function*() {
          const result = yield* rpc.callAt(endpoint, method, params, blockNumber)
          if (result === null) {
            const head = yield* Ref.get(endpoint.head)
            return yield* rpc.fail(
              endpoint,
              method.name,
              new JsonRpc.Lagging({ head, toBlock: blockNumber }),
              new Error(`block ${blockNumber} is unknown below head ${head}`)
            )
          }
          return result
        })

      const getBlockByNumberOn = <Params, A extends { readonly number: bigint }>(
        endpoint: Endpoint,
        method: JsonRpc.Method<Params, A | null>,
        params: Params,
        blockNumber: bigint
      ) =>
        Effect.flatMap(
          knownBlockOn(endpoint, method, params, blockNumber),
          (block) =>
            block.number === blockNumber
              ? Effect.succeed(block)
              : Effect.fail(invalidBlock(endpoint, method.name, block.number, blockNumber))
        )

      function getBlockByNumber(options: {
        readonly blockNumber: bigint
        readonly fullTransactions?: false | undefined
      }): Effect.Effect<EvmBlock, EvmRpcError>
      function getBlockByNumber(options: {
        readonly blockNumber: bigint
        readonly fullTransactions: true
      }): Effect.Effect<EvmBlockWithTransactions, EvmRpcError>
      function getBlockByNumber({ blockNumber, fullTransactions }: {
        readonly blockNumber: bigint
        readonly fullTransactions?: boolean | undefined
      }): Effect.Effect<EvmBlock | EvmBlockWithTransactions, EvmRpcError> {
        return rpc.withFallback((endpoint) =>
          fullTransactions === true
            ? getBlockByNumberOn(endpoint, RpcMethods.getBlockByNumberFull, [blockNumber, true], blockNumber)
            : getBlockByNumberOn(endpoint, RpcMethods.getBlockByNumber, [blockNumber, false], blockNumber)
        )
      }

      const getBlockReceiptsOn = (endpoint: Endpoint, blockNumber: bigint) =>
        Effect.flatMap(
          knownBlockOn(endpoint, RpcMethods.getBlockReceipts, [blockNumber], blockNumber),
          (receipts) => {
            const invalid = receipts.find((receipt) => receipt.blockNumber !== blockNumber)
            return invalid === undefined
              ? Effect.succeed(Arr.sort(receipts, byTransactionIndex))
              : Effect.fail(invalidBlock(endpoint, RpcMethods.getBlockReceipts.name, invalid.blockNumber, blockNumber))
          }
        )

      const getLogsOn = (endpoint: Endpoint, filter: EvmLogsFilter) =>
        Effect.gen(function*() {
          const method = RpcMethods.getLogs.name
          const { addresses, ...range } = filter
          const logs = yield* rpc.callAt(
            endpoint,
            RpcMethods.getLogs,
            [{ ...range, address: addresses }],
            filter.toBlock
          )
          const allowed = new Set<string>(addresses)
          const invalid = logs.find((log) =>
            log.blockNumber < filter.fromBlock || log.blockNumber > filter.toBlock ||
            !allowed.has(log.address)
          )
          if (invalid !== undefined) {
            return yield* rpc.fail(
              endpoint,
              method,
              new JsonRpc.InvalidResponse(),
              new Error(`log ${invalid.transactionHash}#${invalid.logIndex} is outside the filter`)
            )
          }
          return Arr.sort(logs.map(({ removed: _removed, ...log }) => log), byBlockThenIndex)
        })

      // a block number is only asked to an endpoint whose head has reached it
      const atBlock = <Params, A>(method: JsonRpc.Method<Params, A>, params: Params, id: EvmBlockId) =>
        "blockNumber" in id ? rpc.requestAt(method, params, id.blockNumber) : rpc.request(method, params)

      // a read of a block every node past it can answer: `null` is `Lagging`
      const knownAt = <Params, A>(
        method: JsonRpc.Method<Params, A | null>,
        params: Params,
        position: EvmBlockPosition
      ) =>
        rpc.withFallback((endpoint) =>
          "blockNumber" in position
            ? knownBlockOn(endpoint, method, params, position.blockNumber)
            : rpc.call(endpoint, method, params).pipe(
              Effect.flatMap((result) =>
                result === null
                  ? Effect.fail(
                    rpc.fail(endpoint, method.name, new JsonRpc.Lagging({}), new Error(`no ${position.blockTag} block`))
                  )
                  : Effect.succeed(result)
              )
            )
        )

      function getBlockByHash(options: {
        readonly blockHash: EvmHexData
        readonly fullTransactions?: false | undefined
      }): Effect.Effect<EvmBlock | null, EvmRpcError>
      function getBlockByHash(options: {
        readonly blockHash: EvmHexData
        readonly fullTransactions: true
      }): Effect.Effect<EvmBlockWithTransactions | null, EvmRpcError>
      function getBlockByHash({ blockHash, fullTransactions }: {
        readonly blockHash: EvmHexData
        readonly fullTransactions?: boolean | undefined
      }): Effect.Effect<EvmBlock | EvmBlockWithTransactions | null, EvmRpcError> {
        return fullTransactions === true
          ? rpc.request(RpcMethods.getBlockByHashFull, [blockHash, true])
          : rpc.request(RpcMethods.getBlockByHash, [blockHash, false])
      }

      return EvmRpc.of({
        network,
        chainId: rpc.withFallback(rpc.checkNetwork),
        blockNumber: rpc.withFallback(rpc.head),
        request: rpc.request,
        requestAt: rpc.requestAt,
        getBlockByNumber,
        getBlockReceipts: ({ blockNumber }) =>
          rpc.withFallback((endpoint) => getBlockReceiptsOn(endpoint, blockNumber)),
        getBalance: ({ address, blockNumber }) =>
          rpc.requestAt(RpcMethods.getBalance, [address, blockNumber], blockNumber),
        getCode: ({ address, blockNumber }) => rpc.requestAt(RpcMethods.getCode, [address, blockNumber], blockNumber),
        getLogs: (filter) =>
          filter.fromBlock > filter.toBlock
            ? Effect.succeed([])
            : rpc.withFallback((endpoint) => getLogsOn(endpoint, filter)),
        getTransactionByHash: ({ hash }) => rpc.request(RpcMethods.getTransactionByHash, [hash]),
        getTransactionReceipt: ({ hash }) => rpc.request(RpcMethods.getTransactionReceipt, [hash]),
        sendRawTransaction: ({ signed }) => rpc.request(RpcMethods.sendRawTransaction, [signed]),
        getTransactionCount: (options) =>
          "blockNumber" in options
            ? rpc.requestAt(
              RpcMethods.getTransactionCount,
              [options.address, options.blockNumber],
              options.blockNumber
            )
            : rpc.request(RpcMethods.getTransactionCount, [options.address, options.blockTag]),
        estimateGas: (options) => {
          const id = blockIdOf(options)
          return id === undefined
            ? rpc.request(RpcMethods.estimateGas, [callOf(options)])
            : atBlock(RpcMethods.estimateGasAt, [callOf(options), blockParamOf(id)], id)
        },
        call: (options) => atBlock(RpcMethods.call, [callOf(options), blockParamOf(options)], options),
        feeHistory: ({ blockCount, newestBlock, rewardPercentiles }) =>
          rpc.request(RpcMethods.feeHistory, [blockCount, newestBlock, rewardPercentiles]),
        traceTransaction: ({ hash }) => rpc.request(RpcMethods.traceTransaction, [hash, callTracer]),
        traceBlockByNumber: ({ blockNumber }) =>
          rpc.requestAt(RpcMethods.traceBlockByNumber, [blockNumber, callTracer], blockNumber),
        getBlockByHash,
        getBlockTransactionCountByHash: ({ blockHash }) =>
          rpc.request(RpcMethods.getBlockTransactionCountByHash, [blockHash]),
        getBlockTransactionCountByNumber: (position) =>
          knownAt(RpcMethods.getBlockTransactionCountByNumber, [numberOrTagOf(position)], position),
        getTransactionByBlockHashAndIndex: ({ blockHash, index }) =>
          rpc.request(RpcMethods.getTransactionByBlockHashAndIndex, [blockHash, index]),
        getTransactionByBlockNumberAndIndex: (options) =>
          atBlock(RpcMethods.getTransactionByBlockNumberAndIndex, [numberOrTagOf(options), options.index], options),
        getStorageAt: (options) =>
          atBlock(RpcMethods.getStorageAt, [options.address, options.slot, blockParamOf(options)], options),
        getProof: (options) =>
          atBlock(RpcMethods.getProof, [options.address, options.storageKeys, blockParamOf(options)], options),
        gasPrice: rpc.request(RpcMethods.gasPrice, []),
        maxPriorityFeePerGas: rpc.request(RpcMethods.maxPriorityFeePerGas, []),
        blobBaseFee: rpc.request(RpcMethods.blobBaseFee, []),
        createAccessList: (options) =>
          atBlock(RpcMethods.createAccessList, [options.call, blockParamOf(options)], options),
        simulateV1: (options) =>
          atBlock(RpcMethods.simulateV1, [{
            blockStateCalls: options.blockStateCalls,
            validation: options.validation,
            traceTransfers: options.traceTransfers
          }, blockParamOf(options)], options),
        syncing: rpc.request(RpcMethods.syncing, []),
        version: rpc.request(RpcMethods.netVersion, []),
        listening: rpc.request(RpcMethods.netListening, []),
        peerCount: rpc.request(RpcMethods.netPeerCount, []),
        clientVersion: rpc.request(RpcMethods.clientVersion, []),
        sha3: ({ data }) => rpc.request(RpcMethods.sha3, [data]),
        getRawBlock: (id) => atBlock(RpcMethods.getRawBlock, [rawBlockOf(id)], id),
        getRawHeader: (id) => atBlock(RpcMethods.getRawHeader, [rawBlockOf(id)], id),
        getRawReceipts: (id) => atBlock(RpcMethods.getRawReceipts, [rawBlockOf(id)], id),
        getRawTransaction: ({ hash }) => rpc.request(RpcMethods.getRawTransaction, [hash]),
        getBadBlocks: rpc.request(RpcMethods.getBadBlocks, [])
      })
    })
  )

/**
 * Builds an {@link EvmRpc} like {@link layer}, reading the options from `Config`. Endpoint URLs stay `Redacted`.
 *
 * @example
 * ```ts
 * import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
 * import * as Config from "effect/Config"
 *
 * const RpcLive = EvmRpc.layerConfig({
 *   network: Config.succeed("Ethereum"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("ETHEREUM_RPC_URL") })])
 * })
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<Parameters<typeof layer>[0]>
): Layer.Layer<EvmRpc, Config.ConfigError, HttpClient.HttpClient> =>
  Layer.unwrap(Effect.map(Config.unwrap(options), layer))
