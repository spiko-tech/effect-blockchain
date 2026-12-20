/**
 * Reads the events of a contract and the STRK balance and movements of an address, in fri, over confirmed blocks, on
 * top of {@link StarknetRpc}, once or as a stream following the confirmed head. The stream options are described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 *
 * An event range is split into ranges of at most `maxBlockRange` blocks, each paged with `starknet_getEvents`. A page
 * after a cursor is only served by the endpoint that issued the cursor, so when it fails the range restarts once from
 * its first page. Any other failure left after `retry` fails the whole call, and the caller retries the same range.
 *
 * @example
 * ```ts
 * import * as StarknetIndexer from "@effect-blockchain/starknet/StarknetIndexer"
 * import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 * import * as Stream from "effect/Stream"
 *
 * declare const filter: Omit<StarknetIndexer.StarknetIndexerFilter, "fromBlock" | "toBlock">
 * declare const cursor: bigint
 * declare const save: (block: bigint) => Effect.Effect<void>
 *
 * const program = Effect.gen(function*() {
 *   const rpc = yield* StarknetRpc.StarknetRpc
 *   const indexer = yield* StarknetIndexer.StarknetIndexer
 *   yield* Effect.log(`head: ${yield* rpc.blockNumber}`)
 *   yield* indexer.streamEvents({ filter, fromBlock: cursor + BigInt(1) }).pipe(
 *     Stream.runForEach((batch) => save(batch.toBlock))
 *   )
 * })
 *
 * const RpcLive = StarknetRpc.layerConfig({
 *   network: Config.succeed("Starknet"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STARKNET_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(StarknetIndexer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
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
import * as NativeMovements from "./internal/nativeMovements.ts"
import { StarknetAddress } from "./StarknetAddress.ts"
import type { StarknetEvent } from "./StarknetEvent.ts"
import * as StarknetNetwork from "./StarknetNetwork.ts"
import type { StarknetEventsCursor, StarknetEventsFilter } from "./StarknetRpc.ts"
import { StarknetRpc, StarknetRpcError } from "./StarknetRpc.ts"
import type { StarknetTransactionHash } from "./StarknetTransactionHash.ts"

/**
 * A {@link StarknetIndexer} `fetchEvents` filter: a `starknet_getEvents` filter without its paging fields, over the
 * inclusive block range `[fromBlock, toBlock]`.
 *
 * @since 0.1.0
 * @category models
 */
export type StarknetIndexerFilter = Omit<StarknetEventsFilter, "chunkSize" | "cursor">

/**
 * The events of `[fromBlock, toBlock]` (both inclusive), in chain order, emitted by
 * {@link StarknetIndexer.Service.streamEvents}.
 *
 * A batch is emitted for every range, even without events. Delivery is at-least-once: save `batch.toBlock` once the
 * batch is handled and resume from `toBlock + 1`.
 *
 * @since 0.1.0
 * @category models
 */
export interface StarknetIndexerBatch {
  readonly fromBlock: bigint
  readonly toBlock: bigint
  readonly events: ReadonlyArray<StarknetEvent>
}

/**
 * The default `maxBlockRange`. Starknet nodes do not limit the block range of `starknet_getEvents` (they cap the page
 * size), so a range only bounds the work a restart redoes: 10000 blocks is a few hours of mainnet.
 *
 * @since 0.1.0
 * @category constants
 */
export const DEFAULT_MAX_BLOCK_RANGE = 10_000

/**
 * The {@link StarknetIndexer.Service.streamEvents} options. `toBlock`, `poll` and `retry` are described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 *
 * @since 0.1.0
 * @category models
 */
export interface StarknetIndexerStreamOptions {
  readonly filter: Omit<StarknetIndexerFilter, "fromBlock" | "toBlock">
  readonly fromBlock: bigint
  readonly toBlock?: bigint | undefined
  readonly poll?: Schedule.Schedule<unknown> | undefined
  readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined
}

/**
 * The STRK balance of an address in fri at the end of `block`, emitted by
 * {@link StarknetIndexer.Service.streamNativeBalance}.
 *
 * @since 0.2.0
 * @category models
 */
export interface StarknetNativeBalance {
  readonly block: bigint
  readonly balance: bigint
}

/**
 * The {@link StarknetIndexer.Service.streamNativeBalance} options: one sample every `step` blocks from `fromBlock`.
 * `step` is a positive safe integer, else the stream fails with a `Schema.SchemaError` naming it. `poll` and `retry`
 * behave as in {@link StarknetIndexerStreamOptions}.
 *
 * @since 0.2.0
 * @category models
 */
export interface StarknetIndexerNativeBalanceOptions {
  readonly address: StarknetAddress
  readonly fromBlock: bigint
  readonly toBlock?: bigint | undefined
  readonly step: number
  readonly poll?: Schedule.Schedule<unknown> | undefined
  readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined
}

/**
 * One STRK `Transfer` of a transaction, in fri.
 *
 * @since 0.8.0
 * @category models
 */
export interface StarknetNativeTransfer {
  readonly from: StarknetAddress
  readonly to: StarknetAddress
  readonly value: bigint
}

/**
 * What one transaction moved of the STRK of an address, in fri, returned by
 * {@link StarknetIndexer.Service.fetchNativeMovements}. `transfers` lists the transfers from or to the address in
 * execution order, without the fee transfer: `valueIn` and `valueOut` are its sums, and `fee` is what the address
 * paid for the transaction, 0 when another account paid. A `failed` transaction reverted: it only pays its fee.
 *
 * @since 0.8.0
 * @category models
 */
export interface StarknetNativeMovement {
  readonly transactionHash: StarknetTransactionHash
  readonly block: bigint
  readonly valueIn: bigint
  readonly valueOut: bigint
  readonly fee: bigint
  readonly failed: boolean
  readonly transfers: ReadonlyArray<StarknetNativeTransfer>
}

/**
 * The movements read for `address` over `[fromBlock, toBlock]` do not add up to the change of its STRK balance:
 * `expected` is the balance at `toBlock` minus the balance at `fromBlock - 1`, `actual` the sum of `valueIn - valueOut
 * - fee` over the movements. Nothing read for this range can be trusted.
 *
 * @since 0.8.0
 * @category errors
 */
export class StarknetNativeMovementsMismatch
  extends Schema.TaggedError<StarknetNativeMovementsMismatch>()("StarknetNativeMovementsMismatch", {
    address: StarknetAddress,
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
 * @since 0.1.0
 * @category services
 */
export class StarknetIndexer extends Context.Service<StarknetIndexer, {
  /** The latest block with at least `confirmations` blocks on top of it, never below 0. */
  readonly lastConfirmedBlock: Effect.Effect<bigint, StarknetRpcError>
  /**
   * Every event matching `filter` in `[fromBlock, toBlock]`, in chain order. `fromBlock > toBlock` returns no events. A
   * `toBlock` above `lastConfirmedBlock` is accepted. Costs one `starknet_getEvents` per page of `chunkSize` events,
   * and at least one per `maxBlockRange` blocks of the range. `retry` retries a request failing with a transient reason
   * ({@link JsonRpc.isTransient}), and is off by default.
   */
  readonly fetchEvents: (
    filter: StarknetIndexerFilter,
    options?: { readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined }
  ) => Effect.Effect<ReadonlyArray<StarknetEvent>, StarknetRpcError>
  /**
   * The events matching `filter` from `fromBlock` on, in batches of at most `maxBlockRange` confirmed blocks, following
   * the confirmed head.
   */
  readonly streamEvents: (
    options: StarknetIndexerStreamOptions
  ) => Stream.Stream<StarknetIndexerBatch, StarknetRpcError>
  /**
   * The STRK balance of `address` in fri at the end of `block`. A `block` above `lastConfirmedBlock` is accepted. Costs
   * one `starknet_call` at `block`. `retry` retries a request failing with a transient reason
   * ({@link JsonRpc.isTransient}), and is off by default.
   */
  readonly fetchNativeBalance: (
    options: {
      readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined
      readonly address: StarknetAddress
      readonly block: bigint
    }
  ) => Effect.Effect<bigint, StarknetRpcError>
  /**
   * The STRK balances of `address` in fri at the end of each of `blocks`, in the order of `blocks`. Costs one
   * `starknet_call` per distinct block, none for an empty `blocks`. `concurrency` is the number of blocks read at once,
   * 1 by default, and `retry` works as in {@link fetchNativeBalance}.
   *
   * @since 0.7.0
   */
  readonly fetchNativeBalances: (
    options: {
      readonly address: StarknetAddress
      readonly blocks: ReadonlyArray<bigint>
      readonly concurrency?: number | undefined
      readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined
    }
  ) => Effect.Effect<ReadonlyArray<bigint>, StarknetRpcError>
  /**
   * One record per transaction that moved STRK from or to `address` or made it pay a fee in `[fromBlock, toBlock]`,
   * ordered by block, then by position in the block. `fromBlock > toBlock` returns no record. Reads the STRK `Transfer`
   * events with `address` as sender, then as recipient, and the receipt of each of their transactions for its transfers,
   * fee and execution status. Each range of at most `maxBlockRange` blocks is checked against the change of the STRK
   * balance of `address`, and fails with {@link StarknetNativeMovementsMismatch} when they differ.
   *
   * Costs two `fetchEvents` over the range, one `starknet_getTransactionReceipt` per record, one `starknet_call` per
   * range plus one, and one `starknet_getBlockWithTxHashes` per block holding several records when the node returns no
   * `transaction_index` (before RPC 0.10). `retry` works as in {@link fetchNativeBalance}.
   *
   * Blind spots: the STRK token only emits `from` and `to` as event keys since mainnet block 8987786 and Sepolia block
   * 7987930. A node cannot filter the earlier events by address, so the movements before those blocks are not read
   * and their range fails the check, unless they add up to zero. A fee paid in ETH (before V3) is not STRK: it is not
   * counted.
   *
   * @since 0.8.0
   */
  readonly fetchNativeMovements: (
    options: {
      readonly address: StarknetAddress
      readonly fromBlock: bigint
      readonly toBlock: bigint
      readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined
    }
  ) => Effect.Effect<ReadonlyArray<StarknetNativeMovement>, StarknetRpcError | StarknetNativeMovementsMismatch>
  /**
   * The STRK balance of `address` at `fromBlock`, `fromBlock + step`, `fromBlock + 2 * step`... one sample per step
   * even when unchanged, following the confirmed head.
   */
  readonly streamNativeBalance: (
    options: StarknetIndexerNativeBalanceOptions
  ) => Stream.Stream<StarknetNativeBalance, StarknetRpcError | Schema.SchemaError>
}>()("@effect-blockchain/starknet/StarknetIndexer") {}

/**
 * The default `poll` spacing of {@link StarknetIndexer.Service.streamEvents}: 10 seconds.
 *
 * @since 0.1.0
 * @category constants
 */
export const DEFAULT_POLL_INTERVAL: Duration.Duration = Confirmations.DEFAULT_POLL_INTERVAL

// sn_keccak("balanceOf"), the ERC-20 entry point selector
const BALANCE_OF = "0x02e4263afad30923c891518314c3c95dbe830a16874e8abc5777a9a20b54c76e"

const retrying = <A>(
  effect: Effect.Effect<A, StarknetRpcError>,
  retry: Schedule.Schedule<unknown, StarknetRpcError> | undefined
) =>
  retry === undefined
    ? effect
    : Effect.retry(effect, { schedule: retry, while: (error) => JsonRpc.isTransient(error.reason) })

// the confirmed blocks [next, head] not indexed yet, empty once the stream reaches the head it last read
interface StreamPosition {
  readonly next: bigint
  readonly head: bigint
}

const LayerOptions = Schema.Struct({
  confirmations: Schema.optional(Options.NonNegativeInt),
  maxBlockRange: Schema.optional(Options.PositiveInt),
  chunkSize: Schema.optional(Options.PositiveInt)
})

const NativeBalanceOptions = Schema.Struct({ step: Options.PositiveInt })

/**
 * Builds a {@link StarknetIndexer} over the provided {@link StarknetRpc}.
 *
 * - `confirmations` defaults to {@link StarknetNetwork.defaultConfirmations} for the RPC's network.
 * - `maxBlockRange` is the largest range in blocks, a positive integer, default {@link DEFAULT_MAX_BLOCK_RANGE}.
 * - `chunkSize` is the `starknet_getEvents` page size, a positive integer, default 1000: lower it for a provider with a
 *   smaller cap.
 *
 * Fails with a `Config.ConfigError` naming the option when an option is out of its range.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: {
  readonly confirmations?: number | undefined
  readonly maxBlockRange?: number | undefined
  readonly chunkSize?: number | undefined
} = {}): Layer.Layer<StarknetIndexer, Config.ConfigError, StarknetRpc> =>
  Layer.effect(
    StarknetIndexer,
    Effect.gen(function*() {
      yield* Options.validateLayer(LayerOptions, options)
      const rpc = yield* StarknetRpc
      const maxBlockRange = options.maxBlockRange ?? DEFAULT_MAX_BLOCK_RANGE
      const size = BigInt(maxBlockRange)
      const confirmations = options.confirmations ?? StarknetNetwork.defaultConfirmations(rpc.network)
      const lastConfirmedBlock = rpc.blockNumber.pipe(
        Effect.map((head) => Confirmations.lastConfirmedBlock(head, confirmations)),
        Effect.withSpan("StarknetIndexer.lastConfirmedBlock")
      )
      // `[fromBlock, toBlock]` in ranges of at most `maxBlockRange` blocks
      const rangesOf = (fromBlock: bigint, toBlock: bigint) =>
        fromBlock > toBlock ? [] : Arr.makeBy(Number((toBlock - fromBlock) / size) + 1, (i) => {
          const start = fromBlock + BigInt(i) * size
          return { fromBlock: start, toBlock: BigInt_.min(start + size - BigInt(1), toBlock) }
        })
      const fetchEvents = Effect.fn("StarknetIndexer.fetchEvents")((
        filter: StarknetIndexerFilter,
        { retry }: { readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined } = {}
      ) =>
        Effect.forEach(
          rangesOf(filter.fromBlock, filter.toBlock),
          ({ fromBlock, toBlock }) => {
            const range = { ...filter, fromBlock, toBlock, chunkSize: options.chunkSize }
            // a cursor page has no fallback: when it fails, the range restarts once from its first page
            return Stream.paginate(
              Option.none<StarknetEventsCursor>(),
              (cursor) =>
                retrying(rpc.getEvents({ ...range, cursor: Option.getOrUndefined(cursor) }), retry).pipe(
                  Effect.mapBoth({
                    onFailure: (error) => Option.isNone(cursor) ? error : { cursorPage: error },
                    onSuccess: (page) =>
                      [page.events, Option.map(Option.fromUndefinedOr(page.cursor), Option.some)] as const
                  })
                )
            ).pipe(
              Stream.runCollect,
              Effect.retry({ times: 1, while: (error) => "cursorPage" in error }),
              Effect.mapError((error) => "cursorPage" in error ? error.cursorPage : error)
            )
          }
        ).pipe(Effect.map(Arr.flatten))
      )
      // the head last read is reused while it covers `next` (the confirmed head only moves forward), else polled
      const confirmedFor = (next: bigint, head: bigint, poll: Schedule.Schedule<unknown>) =>
        next <= head
          ? Effect.succeed(head)
          : lastConfirmedBlock.pipe(Effect.repeat({ schedule: poll, until: (confirmed) => confirmed >= next }))
      const balanceAt = (
        address: StarknetAddress,
        block: bigint,
        retry: Schedule.Schedule<unknown, StarknetRpcError> | undefined
      ) =>
        retrying(
          rpc.call({
            contractAddress: StarknetNetwork.STRK_TOKEN_ADDRESS,
            entryPointSelector: BALANCE_OF,
            calldata: [address],
            blockNumber: block
          }),
          retry
        ).pipe(Effect.flatMap((felts) =>
          felts.length === 2
            ? Effect.succeed(BigInt(felts[0]) + (BigInt(felts[1]) << BigInt(128)))
            : Effect.fail(
              new StarknetRpcError({
                reason: new JsonRpc.InvalidResponse(),
                method: "starknet_call",
                endpoint: "StarknetIndexer",
                cause: new Error(`balanceOf returned ${felts.length} felts, expected a u256 (low, high)`)
              })
            )
        ))
      const fetchNativeBalances = Effect.fn("StarknetIndexer.fetchNativeBalances")(
        ({ address, blocks, concurrency = 1, retry }: {
          readonly address: StarknetAddress
          readonly blocks: ReadonlyArray<bigint>
          readonly concurrency?: number | undefined
          readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined
        }) => {
          const distinct = Array.from(new Set(blocks))
          return Effect.forEach(distinct, (block) => balanceAt(address, block, retry), { concurrency }).pipe(
            Effect.map((balances) => blocks.map((block) => balances[distinct.indexOf(block)]))
          )
        }
      )
      const fetchNativeBalance = Effect.fn("StarknetIndexer.fetchNativeBalance")(
        ({ address, block, retry }: {
          readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined
          readonly address: StarknetAddress
          readonly block: bigint
        }) => Effect.map(fetchNativeBalances({ address, blocks: [block], retry }), (balances) => balances[0])
      )
      const fetchNativeMovements = Effect.fn("StarknetIndexer.fetchNativeMovements")(
        function*({ address, fromBlock, retry, toBlock }: {
          readonly address: StarknetAddress
          readonly fromBlock: bigint
          readonly toBlock: bigint
          readonly retry?: Schedule.Schedule<unknown, StarknetRpcError> | undefined
        }) {
          const token = StarknetNetwork.STRK_TOKEN_ADDRESS
          const ranges = rangesOf(fromBlock, toBlock)
          if (ranges.length === 0) return []
          const ends = ranges.map((range) => range.toBlock)
          // no block precedes block 0: the balance before it is 0
          const first = fromBlock === BigInt(0)
          const read = yield* fetchNativeBalances({
            address,
            blocks: first ? ends : [fromBlock - BigInt(1), ...ends],
            retry
          })
          const balances = first ? [BigInt(0), ...read] : read
          const movements = yield* Effect.forEach(ranges, (range, index) =>
            Effect.gen(function*() {
              const events = yield* Effect.forEach(
                [[[NativeMovements.TRANSFER], [address]], [[NativeMovements.TRANSFER], [], [address]]],
                (keys) => fetchEvents({ address: token, ...range, keys }, { retry })
              )
              const transactions = NativeMovements.transactionsOf(token, address, Arr.flatten(events))
              const blocks = yield* Effect.forEach(
                NativeMovements.blocksToRead(transactions),
                (blockNumber) => retrying(rpc.getBlockWithTxHashes({ blockNumber }), retry)
              )
              const movements = yield* Effect.forEach(
                NativeMovements.inChainOrder(transactions, blocks),
                ({ transactionHash }) =>
                  retrying(rpc.getTransactionReceipt({ transactionHash }), retry).pipe(
                    Effect.map((receipt) => NativeMovements.movementOf(token, address, receipt))
                  )
              )
              const expected = balances[index + 1] - balances[index]
              const actual = movements.reduce(
                (total, movement) => total + movement.valueIn - movement.valueOut - movement.fee,
                BigInt(0)
              )
              return expected === actual
                ? movements
                : yield* new StarknetNativeMovementsMismatch({ address, ...range, expected, actual })
            }))
          return Arr.flatten(movements)
        }
      )
      return StarknetIndexer.of({
        lastConfirmedBlock,
        fetchEvents,
        fetchNativeBalance,
        fetchNativeBalances,
        fetchNativeMovements,
        streamNativeBalance: (options) =>
          Stream.unwrap(Effect.map(Options.validate(NativeBalanceOptions, options), (
            { address, fromBlock, poll = Schedule.spaced(DEFAULT_POLL_INTERVAL), retry, step, toBlock }
          ) => {
            if (toBlock !== undefined && fromBlock > toBlock) return Stream.empty
            const size = BigInt(step)
            const sample = (
              { head, next }: StreamPosition
            ): Effect.Effect<
              readonly [ReadonlyArray<StarknetNativeBalance>, Option.Option<StreamPosition>],
              StarknetRpcError
            > =>
              confirmedFor(next, head, poll).pipe(Effect.flatMap((confirmed) => {
                if (next > confirmed) return Effect.succeed([[], Option.none()])
                return fetchNativeBalance({ address, block: next }).pipe(Effect.map((balance) => [
                  [{ block: next, balance }],
                  toBlock !== undefined && next + size > toBlock
                    ? Option.none()
                    : Option.some({ next: next + size, head: confirmed })
                ]))
              }))
            return Stream.paginate(
              { next: fromBlock, head: fromBlock - BigInt(1) },
              (position) => retrying(sample(position), retry)
            )
          })),
        streamEvents: ({ filter, fromBlock, poll = Schedule.spaced(DEFAULT_POLL_INTERVAL), retry, toBlock }) => {
          if (toBlock !== undefined && fromBlock > toBlock) {
            return Stream.empty
          }
          const step = (
            { head, next }: StreamPosition
          ): Effect.Effect<
            readonly [ReadonlyArray<StarknetIndexerBatch>, Option.Option<StreamPosition>],
            StarknetRpcError
          > =>
            confirmedFor(next, head, poll).pipe(Effect.flatMap((confirmed) => {
              const cap = toBlock === undefined ? confirmed : BigInt_.min(confirmed, toBlock)
              if (next > cap) {
                return Effect.succeed([[], Option.none()])
              }
              const end = BigInt_.min(next + size - BigInt(1), cap)
              return fetchEvents({ ...filter, fromBlock: next, toBlock: end }).pipe(Effect.map((events) => [
                [{ fromBlock: next, toBlock: end, events }],
                end === toBlock ? Option.none() : Option.some({ next: end + BigInt(1), head: confirmed })
              ]))
            }))
          // a head below `fromBlock`: the first step reads it
          return Stream.paginate({ next: fromBlock, head: fromBlock - BigInt(1) }, (position) =>
            retrying(step(position), retry))
        }
      })
    })
  )

/**
 * Builds a {@link StarknetIndexer} like {@link layer}, reading the options from `Config`.
 *
 * @example
 * ```ts
 * import * as StarknetIndexer from "@effect-blockchain/starknet/StarknetIndexer"
 * import * as Config from "effect/Config"
 *
 * const IndexerLive = StarknetIndexer.layerConfig({ confirmations: Config.Int("STARKNET_CONFIRMATIONS") })
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<NonNullable<Parameters<typeof layer>[0]>>
): Layer.Layer<StarknetIndexer, Config.ConfigError, StarknetRpc> =>
  Layer.unwrap(Effect.map(Config.unwrap(options), layer))
