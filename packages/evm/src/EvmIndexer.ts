/**
 * Reads the logs of a set of contracts, and the native balance and movements of an address, over confirmed blocks, on
 * top of {@link EvmRpc.EvmRpc}, once or as a stream following the confirmed head. The stream options are described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 *
 * A log range is split into ranges of at most `maxBlockRange` blocks, with one `eth_getLogs` each. A range failing
 * after its `retry` fails the whole call, and the caller retries the same range.
 *
 * @example
 * ```ts
 * import * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
 * import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 * import * as Stream from "effect/Stream"
 *
 * declare const filter: Omit<EvmIndexer.EvmIndexerFilter, "fromBlock" | "toBlock">
 * declare const cursor: bigint
 * declare const save: (block: bigint) => Effect.Effect<void>
 *
 * const program = Effect.gen(function*() {
 *   const rpc = yield* EvmRpc.EvmRpc
 *   const indexer = yield* EvmIndexer.EvmIndexer
 *   yield* Effect.log(`head: ${yield* rpc.blockNumber}`)
 *   yield* indexer.streamLogs({ filter, fromBlock: cursor + BigInt(1) }).pipe(
 *     Stream.runForEach((batch) => save(batch.toBlock))
 *   )
 * })
 *
 * const RpcLive = EvmRpc.layerConfig({
 *   network: Config.succeed("Ethereum"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("ETHEREUM_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(EvmIndexer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
 * )
 * ```
 *
 * @since 0.1.0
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
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { EvmAddress } from "./EvmAddress.ts"
import type { EvmLog } from "./EvmLog.ts"
import * as EvmNetwork from "./EvmNetwork.ts"
import * as EvmRpc from "./EvmRpc.ts"
import type { EvmCallFrame } from "./EvmTrace.ts"
import type { EvmTransactionHash } from "./EvmTransactionHash.ts"
import * as NativeMovements from "./internal/nativeMovements.ts"

/**
 * A {@link EvmIndexer} `fetchLogs` filter: an `eth_getLogs` filter over the inclusive block range
 * `[fromBlock, toBlock]`.
 *
 * @since 0.1.0
 * @category models
 */
export type EvmIndexerFilter = EvmRpc.EvmLogsFilter

/**
 * The logs of `[fromBlock, toBlock]` (both inclusive), in chain order, emitted by
 * {@link EvmIndexer.Service.streamLogs}.
 *
 * A batch is emitted for every range, even without logs. Delivery is at-least-once: save `batch.toBlock` once the
 * batch is handled and resume from `toBlock + 1`.
 *
 * @since 0.1.0
 * @category models
 */
export interface EvmIndexerBatch {
  readonly fromBlock: bigint
  readonly toBlock: bigint
  readonly logs: ReadonlyArray<EvmLog>
}

/**
 * The {@link EvmIndexer.Service.streamLogs} options. `toBlock`, `poll` and `retry` are described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 *
 * @since 0.1.0
 * @category models
 */
export interface EvmIndexerStreamOptions {
  readonly filter: Omit<EvmIndexerFilter, "fromBlock" | "toBlock">
  readonly fromBlock: bigint
  readonly toBlock?: bigint | undefined
  readonly poll?: Schedule.Schedule<unknown> | undefined
  readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
}

/**
 * The native balance of an address in wei at the end of `block`, emitted by
 * {@link EvmIndexer.Service.streamNativeBalance}.
 *
 * @since 0.3.0
 * @category models
 */
export interface EvmNativeBalance {
  readonly block: bigint
  readonly balance: bigint
}

/**
 * The {@link EvmIndexer.Service.streamNativeBalance} options: one sample at `fromBlock`, then every `step` blocks.
 * `step` is a positive safe integer, else the stream fails with a `Schema.SchemaError` naming it. `poll` and `retry`
 * work as in {@link EvmIndexerStreamOptions}.
 *
 * @since 0.3.0
 * @category models
 */
export interface EvmIndexerNativeBalanceOptions {
  readonly address: EvmAddress
  readonly fromBlock: bigint
  readonly toBlock?: bigint | undefined
  readonly step: number
  readonly poll?: Schedule.Schedule<unknown> | undefined
  readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
}

/**
 * How {@link EvmIndexer.Service.fetchNativeMovements} finds the blocks that changed the balance of an address with
 * code: `"everyBlock"` reads its balance at every block, `"bisect"` halves a range until its two ends have the same
 * balance.
 *
 * @since 0.9.0
 * @category models
 */
export type EvmIndexerCodeScan = "everyBlock" | "bisect"

/**
 * One transfer of native coin of a transaction, in wei. `internal` is `false` for the value of the transaction itself
 * and `true` for a value moved by a contract call.
 *
 * @since 0.8.0
 * @category models
 */
export interface EvmNativeTransfer {
  readonly from: EvmAddress
  readonly to: EvmAddress
  readonly value: bigint
  readonly internal: boolean
}

/**
 * What one transaction moved of the native coin of an address, in wei, returned by
 * {@link EvmIndexer.Service.fetchNativeMovements}. `transfers` lists the transfers from or to the address in
 * execution order: `valueIn` and `valueOut` are its sums, and `fee` is what the address paid for the transaction, 0
 * when another account sent it. A `failed` transaction reverted: it only pays its fee. `blockTimestamp` is the
 * `timestamp` of the block, in seconds since the Unix epoch, read from the block the call already fetches.
 *
 * @since 0.8.0
 * @category models
 */
export interface EvmNativeMovement {
  readonly transactionHash: EvmTransactionHash
  readonly block: bigint
  readonly blockTimestamp: bigint
  readonly transactionIndex: number
  readonly valueIn: bigint
  readonly valueOut: bigint
  readonly fee: bigint
  readonly failed: boolean
  readonly transfers: ReadonlyArray<EvmNativeTransfer>
}

/**
 * The movements read for `address` over `[fromBlock, toBlock]` do not add up to the change of its balance: `expected`
 * is the balance at `toBlock` minus the balance at `fromBlock - 1`, `actual` the sum of `valueIn - valueOut - fee`
 * over the movements. Nothing read for this range can be trusted.
 *
 * @since 0.8.0
 * @category errors
 */
export class EvmNativeMovementsMismatch
  extends Schema.TaggedError<EvmNativeMovementsMismatch>()("EvmNativeMovementsMismatch", {
    address: EvmAddress,
    fromBlock: Schema.BigInt,
    toBlock: Schema.BigInt,
    expected: Schema.BigInt,
    actual: Schema.BigInt
  })
{
  /**
   * @since 0.8.0
   */
  override get message(): string {
    return `the native movements of ${this.address} over [${this.fromBlock}, ${this.toBlock}] add up to ${this.actual}` +
      `, its balance changed by ${this.expected}`
  }
}

/**
 * Lists the transfers of native coin from or to `address` in the call tree of `frame`, in execution order. Only a
 * `CALL`, `CREATE` or `CREATE2` frame with a value moves it, and a frame with an `error` is skipped with every call
 * under it.
 *
 * @since 0.8.0
 * @category native movements
 */
export const nativeTransfersOf = (address: EvmAddress, frame: EvmCallFrame): Array<EvmNativeTransfer> =>
  NativeMovements.transfersOf(address, frame)

/**
 * @since 0.1.0
 * @category services
 */
export class EvmIndexer extends Context.Service<EvmIndexer, {
  /** The head block number minus the confirmations, never below 0. */
  readonly lastConfirmedBlock: Effect.Effect<bigint, EvmRpc.EvmRpcError>
  /**
   * The logs matching `filter` between `fromBlock` and `toBlock` (both inclusive), in chain order: sorted by block then
   * log index. `fromBlock > toBlock` returns `[]`. A `toBlock` above {@link lastConfirmedBlock} is accepted. Costs one
   * `eth_getLogs` per `maxBlockRange` blocks of the range. `retry` retries a request failing with a transient reason
   * ({@link JsonRpc.isTransient}), and is off by default.
   */
  readonly fetchLogs: (
    filter: EvmIndexerFilter,
    options?: { readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined }
  ) => Effect.Effect<ReadonlyArray<EvmLog>, EvmRpc.EvmRpcError>
  /**
   * The logs matching `filter` from `fromBlock` on, in batches of at most `maxBlockRange` confirmed blocks, following
   * the confirmed head.
   */
  readonly streamLogs: (options: EvmIndexerStreamOptions) => Stream.Stream<EvmIndexerBatch, EvmRpc.EvmRpcError>
  /**
   * The native balance of `address` in wei at the end of `block`, which needs an archive endpoint for an old block.
   * Costs one `eth_getBalance` at `block`. `retry` retries a request failing with a transient reason
   * ({@link JsonRpc.isTransient}), and is off by default.
   *
   * @since 0.3.0
   */
  readonly fetchNativeBalance: (
    options: {
      readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
      readonly address: EvmAddress
      readonly block: bigint
    }
  ) => Effect.Effect<bigint, EvmRpc.EvmRpcError>
  /**
   * The native balances of `address` in wei at the end of each of `blocks`, in the order of `blocks`. Costs one
   * `eth_getBalance` per distinct block, none for an empty `blocks`. `concurrency` is the number of blocks read at
   * once, 1 by default, and `retry` works as in {@link fetchNativeBalance}.
   *
   * @since 0.7.0
   */
  readonly fetchNativeBalances: (
    options: {
      readonly address: EvmAddress
      readonly blocks: ReadonlyArray<bigint>
      readonly concurrency?: number | undefined
      readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
    }
  ) => Effect.Effect<ReadonlyArray<bigint>, EvmRpc.EvmRpcError>
  /**
   * One record per transaction that moved native coin from or to `address` or made it pay a fee in
   * `[fromBlock, toBlock]`, ordered by block, then by position in the block. `fromBlock > toBlock` returns no record.
   * Finds the blocks that changed the balance or the transaction count of `address`, by bisection for an address
   * without code and, for an address with code, as `codeScan` says: `"everyBlock"`, the default, reads the balance at
   * every block, and `"bisect"` bisects on the balance alone. Then reads the transactions and the receipts of each
   * changed block, and its call traces when they do not explain its balance change. Each range of at most
   * `maxBlockRange` blocks is checked against the change of the balance of `address`, and fails with
   * {@link EvmNativeMovementsMismatch} when they differ.
   *
   * Costs one `eth_getBalance`, one `eth_getTransactionCount` and one `eth_getCode` per range plus one of each, and
   * nothing more for a range without a change. A changed block costs one `eth_getBlockByNumber`, one
   * `eth_getBlockReceipts` and, for internal transfers, one `debug_traceBlockByNumber`. Finding it costs two requests
   * per halving of the range for an address without code. For an address with code it costs one `eth_getBalance` per
   * block of the range with `"everyBlock"`, and one `eth_getBalance` per halving with `"bisect"`: at most
   * `ceil(log2(n))` per changed block of a range of `n` blocks. `retry` works as in {@link fetchNativeBalance}.
   *
   * The state reads need the range to be within the state history of an endpoint (near the head, or an archive
   * endpoint), else they fail as {@link EvmRpc.EvmRpc.Service.getBalance} does, and internal transfers need an endpoint
   * serving the `debug` namespace, else the call fails with `Rejected`.
   *
   * Blind spots: on an address with code, a block whose transfers in and out are equal is not read, and with `"bisect"`
   * neither are the blocks of transfers in and out that cancel between two blocks read with the same balance: the check
   * still passes. A balance change without a transaction is not a movement and its range fails the check: a validator
   * withdrawal, the fees credited to a block producer, a `SELFDESTRUCT` credit, and a fee `EvmTransaction.totalFee`
   * does not count.
   *
   * @since 0.8.0
   */
  readonly fetchNativeMovements: (
    options: {
      readonly address: EvmAddress
      readonly fromBlock: bigint
      readonly toBlock: bigint
      readonly codeScan?: EvmIndexerCodeScan | undefined
      readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
    }
  ) => Effect.Effect<ReadonlyArray<EvmNativeMovement>, EvmRpc.EvmRpcError | EvmNativeMovementsMismatch>
  /**
   * The native balance of `address` at `fromBlock`, `fromBlock + step`, ... (a sample at every step, changed or not),
   * each read once its block is confirmed, following the confirmed head.
   *
   * @since 0.3.0
   */
  readonly streamNativeBalance: (
    options: EvmIndexerNativeBalanceOptions
  ) => Stream.Stream<EvmNativeBalance, EvmRpc.EvmRpcError | Schema.SchemaError>
}>()("@effect-blockchain/evm/EvmIndexer") {}

/**
 * The default `maxBlockRange`: most RPC providers accept `eth_getLogs` over 1000 blocks, lower it for stricter ones.
 *
 * @since 0.1.0
 * @category constants
 */
export const DEFAULT_MAX_BLOCK_RANGE = 1000

/**
 * The default `poll` spacing of {@link EvmIndexer.Service.streamLogs}: 10 seconds.
 *
 * @since 0.1.0
 * @category constants
 */
export const DEFAULT_POLL_INTERVAL: Duration.Duration = Confirmations.DEFAULT_POLL_INTERVAL

// the confirmed blocks [next, head] not indexed yet, empty once the stream reaches the head it last read
interface StreamPosition {
  readonly next: bigint
  readonly head: bigint
}

type Page<A> = readonly [ReadonlyArray<A>, Option.Option<StreamPosition>]

const retrying = <A>(
  effect: Effect.Effect<A, EvmRpc.EvmRpcError>,
  retry: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
) =>
  retry === undefined
    ? effect
    : Effect.retry(effect, { schedule: retry, while: (error) => JsonRpc.isTransient(error.reason) })

const LayerOptions = Schema.Struct({
  confirmations: Schema.optional(Options.NonNegativeInt),
  maxBlockRange: Schema.optional(Options.PositiveInt)
})

const NativeBalanceOptions = Schema.Struct({ step: Options.PositiveInt })

/**
 * Builds an {@link EvmIndexer} reading through the provided {@link EvmRpc.EvmRpc}.
 *
 * - `confirmations` overrides `EvmNetwork.defaultConfirmations` for the RPC's network.
 * - `maxBlockRange`, a positive integer, defaults to {@link DEFAULT_MAX_BLOCK_RANGE}.
 *
 * Fails with a `Config.ConfigError` naming the option when an option is out of its range.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: {
  readonly confirmations?: number | undefined
  readonly maxBlockRange?: number | undefined
} = {}): Layer.Layer<EvmIndexer, Config.ConfigError, EvmRpc.EvmRpc> =>
  Layer.effect(
    EvmIndexer,
    Effect.gen(function*() {
      yield* Options.validateLayer(LayerOptions, options)
      const rpc = yield* EvmRpc.EvmRpc
      const maxBlockRange = options.maxBlockRange ?? DEFAULT_MAX_BLOCK_RANGE
      const size = BigInt(maxBlockRange)
      const confirmations = options.confirmations ?? EvmNetwork.defaultConfirmations(rpc.network)
      const lastConfirmedBlock = rpc.blockNumber.pipe(
        Effect.map((head) => Confirmations.lastConfirmedBlock(head, confirmations)),
        Effect.withSpan("EvmIndexer.lastConfirmedBlock")
      )
      // the head last read is reused while it covers `next` (the confirmed head only moves forward), else polled
      const confirmedHead = (poll: Schedule.Schedule<unknown>, { head, next }: StreamPosition) =>
        next <= head
          ? Effect.succeed(head)
          : lastConfirmedBlock.pipe(Effect.repeat({ schedule: poll, until: (confirmed) => confirmed >= next }))
      const paginate = <A>(
        start: bigint,
        retry: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined,
        step: (position: StreamPosition) => Effect.Effect<Page<A>, EvmRpc.EvmRpcError>
      ) =>
        Stream.paginate(
          // a head below `start`: the first step reads it
          { next: start, head: start - BigInt(1) },
          (position) => retrying(step(position), retry)
        )
      const fetchLogs = Effect.fn("EvmIndexer.fetchLogs")(
        (
          filter: EvmIndexerFilter,
          options?: { readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined }
        ) => {
          if (filter.fromBlock > filter.toBlock) return Effect.succeed([])
          const count = Number((filter.toBlock - filter.fromBlock) / size) + 1
          return Effect.forEach(
            Arr.makeBy(count, (i) => filter.fromBlock + BigInt(i) * size),
            (fromBlock) =>
              retrying(
                rpc.getLogs({
                  ...filter,
                  fromBlock,
                  toBlock: BigInt_.min(fromBlock + size - BigInt(1), filter.toBlock)
                }),
                options?.retry
              )
          ).pipe(Effect.map(Arr.flatten))
        }
      )
      const fetchNativeBalances = Effect.fn("EvmIndexer.fetchNativeBalances")(
        (
          { address, blocks, concurrency = 1, retry }: {
            readonly address: EvmAddress
            readonly blocks: ReadonlyArray<bigint>
            readonly concurrency?: number | undefined
            readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
          }
        ) => {
          const distinct = Array.from(new Set(blocks))
          return Effect.forEach(
            distinct,
            (block) => retrying(rpc.getBalance({ address, blockNumber: block }), retry),
            { concurrency }
          ).pipe(Effect.map((balances) => blocks.map((block) => balances[distinct.indexOf(block)])))
        }
      )
      const fetchNativeBalance = Effect.fn("EvmIndexer.fetchNativeBalance")(
        (
          { address, block, retry }: {
            readonly address: EvmAddress
            readonly block: bigint
            readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
          }
        ) => Effect.map(fetchNativeBalances({ address, blocks: [block], retry }), (balances) => balances[0])
      )
      const fetchNativeMovements = Effect.fn("EvmIndexer.fetchNativeMovements")(
        function*({ address, codeScan = "everyBlock", fromBlock, retry, toBlock }: {
          readonly address: EvmAddress
          readonly fromBlock: bigint
          readonly toBlock: bigint
          readonly codeScan?: EvmIndexerCodeScan | undefined
          readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined
        }) {
          if (fromBlock > toBlock) return []
          const one = BigInt(1)
          const balanceAt = (block: bigint) =>
            Effect.map(retrying(rpc.getBalance({ address, blockNumber: block }), retry), (balance) => ({
              block,
              balance
            }))
          const stateAt = (block: bigint) =>
            Effect.all({
              balance: retrying(rpc.getBalance({ address, blockNumber: block }), retry),
              transactionCount: retrying(rpc.getTransactionCount({ address, blockNumber: block }), retry)
            }).pipe(Effect.map((state) => ({ block, ...state })))
          const boundaryAt = (block: bigint) =>
            Effect.all({
              state: stateAt(block),
              // an account delegating to a contract (EIP-7702) has code and moves value as a contract does
              hasCode: Effect.map(retrying(rpc.getCode({ address, blockNumber: block }), retry), (code) =>
                code.length > 2)
            })
          const ranges = Arr.makeBy(Number((toBlock - fromBlock) / size) + 1, (i) => ({
            fromBlock: fromBlock + BigInt(i) * size,
            toBlock: BigInt_.min(fromBlock + BigInt(i + 1) * size - one, toBlock)
          }))
          // block 0 holds no transaction: a range starting there is measured from its end
          const start = BigInt_.max(fromBlock - one, BigInt(0))
          const boundaries = yield* Effect.forEach([
            start,
            ...ranges.map((range) =>
              range.toBlock
            )
          ], boundaryAt)
          const movementsOfBlock = Effect.fnUntraced(function*({ block, change }: NativeMovements.BlockChange) {
            const full = yield* retrying(rpc.getBlockByNumber({ blockNumber: block, fullTransactions: true }), retry)
            const receipts = yield* retrying(rpc.getBlockReceipts({ blockNumber: block }), retry)
            const movements = NativeMovements.movementsOf(address, full, receipts)
            if (NativeMovements.netOf(movements) === change) return movements
            const traces = yield* retrying(rpc.traceBlockByNumber({ blockNumber: block }), retry)
            return NativeMovements.movementsOf(address, full, receipts, traces)
          })
          const movements = yield* Effect.forEach(
            ranges,
            Effect.fnUntraced(function*(range, index) {
              const before = boundaries[index]
              const after = boundaries[index + 1]
              const first = before.state.block + one
              const changes = !before.hasCode && !after.hasCode
                ? yield* NativeMovements.changedBlocks(before.state, after.state, stateAt)
                : codeScan === "bisect"
                // the transaction count of a contract only moves on a `CREATE`: its balance alone is compared
                ? yield* NativeMovements.changedBalances(before.state, after.state, balanceAt)
                : NativeMovements.balanceChanges(before.state.block, [
                  before.state.balance,
                  ...(yield* fetchNativeBalances({
                    address,
                    blocks: Arr.makeBy(Number(range.toBlock - first), (i) => first + BigInt(i)),
                    retry
                  })),
                  after.state.balance
                ])
              const movements = Arr.flatten(yield* Effect.forEach(changes, movementsOfBlock))
              const expected = after.state.balance - before.state.balance
              const actual = NativeMovements.netOf(movements)
              return expected === actual
                ? movements
                : yield* new EvmNativeMovementsMismatch({ address, ...range, expected, actual })
            })
          )
          return Arr.flatten(movements)
        }
      )
      return EvmIndexer.of({
        lastConfirmedBlock,
        fetchLogs,
        fetchNativeMovements,
        streamLogs: ({ filter, fromBlock, poll = Schedule.spaced(DEFAULT_POLL_INTERVAL), retry, toBlock }) => {
          if (toBlock !== undefined && fromBlock > toBlock) return Stream.empty
          return paginate(fromBlock, retry, (position) =>
            confirmedHead(poll, position).pipe(Effect.flatMap((confirmed) => {
              const { next } = position
              const cap = toBlock === undefined ? confirmed : BigInt_.min(confirmed, toBlock)
              if (next > cap) {
                return Effect.succeed<Page<EvmIndexerBatch>>([[], Option.none()])
              }
              const end = BigInt_.min(next + size - BigInt(1), cap)
              return fetchLogs({ ...filter, fromBlock: next, toBlock: end }).pipe(Effect.map((logs) =>
                [
                  [{ fromBlock: next, toBlock: end, logs }],
                  end === toBlock ? Option.none() : Option.some({ next: end + BigInt(1), head: confirmed })
                ] as const
              ))
            })))
        },
        fetchNativeBalance,
        fetchNativeBalances,
        streamNativeBalance: (options) =>
          Stream.unwrap(Effect.map(Options.validate(NativeBalanceOptions, options), (
            { address, fromBlock, poll = Schedule.spaced(DEFAULT_POLL_INTERVAL), retry, step, toBlock }
          ) => {
            if (toBlock !== undefined && fromBlock > toBlock) {
              return Stream.empty
            }
            const stride = BigInt(step)
            return paginate(fromBlock, retry, (position) =>
              confirmedHead(poll, position).pipe(Effect.flatMap((confirmed) => {
                const block = position.next
                if (block > confirmed) {
                  return Effect.succeed<Page<EvmNativeBalance>>([[], Option.none()])
                }
                const next = block + stride
                return fetchNativeBalance({ address, block }).pipe(Effect.map((balance) =>
                  [
                    [{ block, balance }],
                    toBlock !== undefined && next > toBlock ? Option.none() : Option.some({ next, head: confirmed })
                  ] as const
                ))
              })))
          }))
      })
    })
  )

/**
 * Builds an {@link EvmIndexer} like {@link layer}, reading the options from `Config`.
 *
 * @example
 * ```ts
 * import * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
 * import * as Config from "effect/Config"
 *
 * const IndexerLive = EvmIndexer.layerConfig({ confirmations: Config.Int("ETHEREUM_CONFIRMATIONS") })
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<NonNullable<Parameters<typeof layer>[0]>>
): Layer.Layer<EvmIndexer, Config.ConfigError, EvmRpc.EvmRpc> => Layer.unwrap(Effect.map(Config.unwrap(options), layer))
