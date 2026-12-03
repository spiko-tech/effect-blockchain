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
import * as BigInt_ from "effect/BigInt"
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
 * The block a state read is made at: `latest` is the head, `pending` adds the transactions of the node's pool.
 *
 * @since 0.3.0
 * @category models
 */
export type EvmBlockTag = "latest" | "pending"

/**
 * The block a state read is made at: a moving `blockTag`, or the end of a `blockNumber`, which only an endpoint whose
 * head has reached it answers.
 *
 * @since 0.8.0
 * @category models
 */
export type EvmBlockPosition = { readonly blockTag: EvmBlockTag } | { readonly blockNumber: bigint }

/**
 * @since 0.1.0
 * @category services
 */
export class EvmRpc extends Context.Service<EvmRpc, {
  readonly network: EvmNetwork.EvmNetwork
  /** `eth_chainId`, verified against `network` once per endpoint then served from that check. */
  readonly chainId: Effect.Effect<EvmNetwork.EvmChainId, EvmRpcError>
  /** `eth_blockNumber` */
  readonly blockNumber: Effect.Effect<bigint, EvmRpcError>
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
   * `eth_estimateGas`: the gas a call from `from` to `to` needs at the head. A call that reverts is `Rejected`, with
   * the node's message in `cause`.
   *
   * @since 0.3.0
   */
  readonly estimateGas: (options: {
    readonly from: EvmAddress
    readonly to: EvmAddress
    readonly value?: bigint | undefined
    readonly data?: EvmHexData | undefined
  }) => Effect.Effect<bigint, EvmRpcError>
  /**
   * `eth_call`: the data returned by a call from `from` to `to` with `data` at `blockTag`, without a transaction. A
   * call that reverts is `Rejected` (code 3 on geth and its forks), with the node's message in `cause`.
   *
   * @since 0.5.0
   */
  readonly call: (options: {
    readonly to: EvmAddress
    readonly data: EvmHexData
    readonly from?: EvmAddress | undefined
    readonly blockTag: EvmBlockTag
  }) => Effect.Effect<EvmHexData, EvmRpcError>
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

/**
 * Builds an {@link EvmRpc} over `endpoints`, tried in order, sending requests with the provided `HttpClient`
 * (e.g. `FetchHttpClient.layer`). `timeout` (default 30 seconds) bounds each attempt, `retries` (default 3) and
 * `retryDelay` (default 500 millis) set the backoff before falling back: see {@link JsonRpc.Unavailable}.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: {
  readonly network: EvmNetwork.EvmNetwork
  readonly endpoints: Arr.NonEmptyReadonlyArray<EvmRpcEndpoint>
  readonly timeout?: Duration.Input | undefined
  readonly retries?: number | undefined
  readonly retryDelay?: Duration.Input | undefined
}): Layer.Layer<EvmRpc, never, HttpClient.HttpClient> =>
  Layer.effect(
    EvmRpc,
    Effect.gen(function*() {
      const { network } = options
      const expectedChainId = EvmNetwork.toChainId(network)
      const rpc = yield* JsonRpc.make({
        spanPrefix: "EvmRpc",
        network,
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
                    cause: new Error(`expected chain ID ${expectedChainId} for ${network}, got ${chainId}`)
                  })
                )
            )
          ),
        makeError: (fields: JsonRpc.ErrorFields) => new EvmRpcError(fields)
      })
      type Endpoint = JsonRpc.Endpoint<EvmNetwork.EvmChainId, EvmRpcError>

      const blockNumberOn = (endpoint: Endpoint) =>
        rpc.call(endpoint, RpcMethods.blockNumber, []).pipe(
          Effect.tap((head) => Ref.update(endpoint.head, BigInt_.max(head)))
        )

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
          yield* rpc.requireHead(endpoint, method.name, blockNumber, blockNumberOn(endpoint))
          const result = yield* rpc.call(endpoint, method, params)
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
          yield* rpc.requireHead(endpoint, method, filter.toBlock, blockNumberOn(endpoint))
          const { addresses, ...range } = filter
          const logs = yield* rpc.call(endpoint, RpcMethods.getLogs, [{ ...range, address: addresses }])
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

      const callOn = <Params, A>(method: JsonRpc.Method<Params, A>, params: Params) =>
        rpc.withFallback((endpoint) => rpc.call(endpoint, method, params))

      const callAtBlock = <Params, A>(method: JsonRpc.Method<Params, A>, params: Params, blockNumber: bigint) =>
        rpc.withFallback((endpoint) =>
          rpc.requireHead(endpoint, method.name, blockNumber, blockNumberOn(endpoint)).pipe(
            Effect.andThen(rpc.call(endpoint, method, params))
          )
        )

      return EvmRpc.of({
        network,
        chainId: rpc.withFallback(rpc.checkNetwork),
        blockNumber: rpc.withFallback(blockNumberOn),
        getBlockByNumber,
        getBlockReceipts: ({ blockNumber }) =>
          rpc.withFallback((endpoint) => getBlockReceiptsOn(endpoint, blockNumber)),
        getBalance: ({ address, blockNumber }) =>
          callAtBlock(RpcMethods.getBalance, [address, blockNumber], blockNumber),
        getCode: ({ address, blockNumber }) => callAtBlock(RpcMethods.getCode, [address, blockNumber], blockNumber),
        getLogs: (filter) =>
          filter.fromBlock > filter.toBlock
            ? Effect.succeed([])
            : rpc.withFallback((endpoint) => getLogsOn(endpoint, filter)),
        getTransactionByHash: ({ hash }) => callOn(RpcMethods.getTransactionByHash, [hash]),
        getTransactionReceipt: ({ hash }) => callOn(RpcMethods.getTransactionReceipt, [hash]),
        sendRawTransaction: ({ signed }) => callOn(RpcMethods.sendRawTransaction, [signed]),
        getTransactionCount: (options) =>
          "blockNumber" in options
            ? callAtBlock(
              RpcMethods.getTransactionCount,
              [options.address, options.blockNumber],
              options.blockNumber
            )
            : callOn(RpcMethods.getTransactionCount, [options.address, options.blockTag]),
        estimateGas: (call) => callOn(RpcMethods.estimateGas, [call]),
        call: ({ blockTag, ...call }) => callOn(RpcMethods.call, [call, blockTag]),
        feeHistory: ({ blockCount, newestBlock, rewardPercentiles }) =>
          callOn(RpcMethods.feeHistory, [blockCount, newestBlock, rewardPercentiles]),
        traceTransaction: ({ hash }) => callOn(RpcMethods.traceTransaction, [hash, callTracer]),
        traceBlockByNumber: ({ blockNumber }) =>
          callAtBlock(RpcMethods.traceBlockByNumber, [blockNumber, callTracer], blockNumber)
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
