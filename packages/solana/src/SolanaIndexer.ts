/**
 * Reads the transactions touching an address, its lamport balance and its lamport movements over finalized slots, on
 * top of {@link SolanaRpc}, once or as a stream following the confirmed head. Blocks are slots. The stream options
 * are described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 *
 * `getSignaturesForAddress` takes no slot range, so a range is paged from the head backwards until it passes
 * `fromBlock`: the cost grows with the history of the address since `fromBlock`, then each transaction costs one
 * `getTransaction`. A failure left after `retry` fails the whole call, and the caller retries the same range. Over
 * consecutive ranges, `fetchTransactionBatch` returns a cursor from which the next range is paged instead of the head.
 *
 * @example
 * ```ts
 * import * as SolanaIndexer from "@effect-blockchain/solana/SolanaIndexer"
 * import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 * import * as Stream from "effect/Stream"
 *
 * declare const filter: Omit<SolanaIndexer.SolanaIndexerFilter, "fromBlock" | "toBlock">
 * declare const cursor: bigint
 * declare const save: (slot: bigint) => Effect.Effect<void>
 *
 * const program = Effect.gen(function*() {
 *   const rpc = yield* SolanaRpc.SolanaRpc
 *   const indexer = yield* SolanaIndexer.SolanaIndexer
 *   yield* Effect.log(`head: ${yield* rpc.getSlot({ commitment: "finalized" })}`)
 *   yield* indexer.streamTransactions({ filter, fromBlock: cursor + BigInt(1) }).pipe(
 *     Stream.runForEach((batch) => save(batch.toBlock))
 *   )
 * })
 *
 * const RpcLive = SolanaRpc.layerConfig({
 *   network: Config.succeed("Solana"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("SOLANA_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(SolanaIndexer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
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
import * as Order from "effect/Order"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { nativeTransfers } from "./internal/nativeTransfers.ts"
import { SolanaAddress } from "./SolanaAddress.ts"
import * as SolanaNetwork from "./SolanaNetwork.ts"
import type { SolanaSignatureInfo, SolanaTransactionEncoding, SolanaTransactionInfo } from "./SolanaRpc.ts"
import { SolanaRpc, SolanaRpcError } from "./SolanaRpc.ts"
import type { SolanaTransactionHash } from "./SolanaTransactionHash.ts"

/**
 * A transaction touching the indexed address, kept raw: the `getTransaction` result with its `signature` and the
 * `err` listed by `getSignaturesForAddress` (raw JSON, `null` when it succeeded). Failed transactions are kept: they
 * still paid their fee. `transaction` follows the requested encoding.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaIndexedTransaction<Encoding extends SolanaTransactionEncoding = "base64">
  extends SolanaTransactionInfo<Encoding>
{
  readonly signature: SolanaTransactionHash
  readonly err: Schema.Json
}

/**
 * A {@link SolanaIndexer} `fetchTransactions` filter: the address whose transactions are read, over the inclusive slot
 * range `[fromBlock, toBlock]`.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaIndexerFilter {
  readonly address: SolanaAddress
  readonly fromBlock: bigint
  readonly toBlock: bigint
}

/**
 * The transactions of slots `[fromBlock, toBlock]` (both inclusive), in chain order, emitted by
 * {@link SolanaIndexer.Service.streamTransactions}.
 *
 * A batch is emitted for every range, even without transactions. Delivery is at-least-once: save `batch.toBlock` once
 * the batch is handled and resume from `toBlock + 1`. A batch holds at most `maxBatchSize` transactions, more when a
 * single slot has more, as a slot is never split.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaIndexerBatch<Encoding extends SolanaTransactionEncoding = "base64"> {
  readonly fromBlock: bigint
  readonly toBlock: bigint
  readonly transactions: ReadonlyArray<SolanaIndexedTransaction<Encoding>>
}

/**
 * Where {@link SolanaIndexer.Service.fetchTransactionBatch} resumes listing the signatures of `address`: the last
 * signature of each full page read above the previous range, oldest first.
 *
 * A cursor only saves pages: the call skips entries at or below its `toBlock`, ignores a cursor of another address,
 * and lists from the head again when the node no longer knows the entry it starts from.
 *
 * @since 0.4.0
 * @category models
 */
export interface SolanaSignatureCursor {
  readonly address: SolanaAddress
  readonly signatures: ReadonlyArray<Pick<SolanaSignatureInfo, "signature" | "slot">>
}

/**
 * The transactions of slots `[fromBlock, toBlock]` returned by {@link SolanaIndexer.Service.fetchTransactionBatch},
 * with the cursor to pass to the call over the next range.
 *
 * @since 0.4.0
 * @category models
 */
export interface SolanaIndexerCursorBatch<Encoding extends SolanaTransactionEncoding = "base64">
  extends SolanaIndexerBatch<Encoding>
{
  readonly cursor: SolanaSignatureCursor
}

/**
 * The {@link SolanaIndexer.Service.streamTransactions} options, `encoding` aside. `toBlock`, `poll` and `retry` are
 * described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaIndexerStreamOptions {
  readonly filter: Omit<SolanaIndexerFilter, "fromBlock" | "toBlock">
  readonly fromBlock: bigint
  readonly toBlock?: bigint | undefined
  readonly poll?: Schedule.Schedule<unknown> | undefined
  /** A step is the signature paging of a range, or the transactions of one batch. */
  readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined
}

/**
 * The lamports of an address at the end of slot `block`, emitted by {@link SolanaIndexer.Service.streamNativeBalance}.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaNativeBalance {
  readonly block: bigint
  readonly balance: bigint
}

/**
 * The {@link SolanaIndexer.Service.streamNativeBalance} options: a sample of the balance of `address` at `fromBlock`,
 * `fromBlock + step`, `fromBlock + 2 * step`... `step` is a positive safe integer, else the stream fails with a
 * `Schema.SchemaError` naming it. `poll` and `retry` behave as in {@link SolanaIndexerStreamOptions}.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaIndexerNativeBalanceOptions {
  readonly address: SolanaAddress
  readonly fromBlock: bigint
  readonly toBlock?: bigint | undefined
  /** The slots between two samples, a positive safe integer. */
  readonly step: number
  readonly poll?: Schedule.Schedule<unknown> | undefined
  readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined
}

/**
 * One lamport transfer of a transaction, decoded from a System `CreateAccount`, `CreateAccountWithSeed`, `Transfer`,
 * `TransferWithSeed` or `WithdrawNonceAccount`, a Stake `Withdraw`, or a Token or Token-2022 `CloseAccount`
 * instruction. `instructionIndex` is its top-level instruction and `innerIndex` its position among the inner
 * instructions of that one, `null` for the top-level instruction itself. A `null` `from` or `to` is lamports moved by a
 * program the library does not decode, after the last instruction.
 *
 * @since 0.9.0
 * @category models
 */
export interface SolanaNativeTransfer {
  readonly from: SolanaAddress | null
  readonly to: SolanaAddress | null
  readonly value: bigint
  readonly instructionIndex: number
  readonly innerIndex: number | null
}

/**
 * The lamports one transaction moved for an address, returned by {@link SolanaIndexer.Service.fetchNativeMovements}.
 * `transfers` lists the transfers from or to the address in execution order, without the fee: `valueIn` and
 * `valueOut` are its sums, and `change`, equal to `valueIn - valueOut`, is the signed net change of its balance with
 * the fee excluded. `fee` is the fee it paid, 0 when it is not the fee payer. A `failed` transaction only pays its fee.
 * `blockTimestamp` is the `blockTime` of its slot, in seconds since the Unix epoch: the one of `getTransaction`, else
 * the one of its `getSignaturesForAddress` entry.
 *
 * @since 0.8.0
 * @category models
 */
export interface SolanaNativeMovement {
  readonly transactionHash: SolanaTransactionHash
  readonly block: bigint
  readonly blockTimestamp: bigint
  readonly change: bigint
  readonly valueIn: bigint
  readonly valueOut: bigint
  readonly fee: bigint
  readonly failed: boolean
  readonly transfers: ReadonlyArray<SolanaNativeTransfer>
}

/**
 * The records of {@link SolanaIndexer.Service.fetchNativeMovements} do not add up to the balance change of `address`.
 * `expected` is its balance at the end of `toBlock` minus its balance at the end of `fromBlock - 1`, and `actual` the
 * sum of `change - fee` over the records.
 *
 * @since 0.8.0
 * @category errors
 */
export class SolanaNativeMovementsMismatch
  extends Schema.TaggedError<SolanaNativeMovementsMismatch>()("SolanaNativeMovementsMismatch", {
    address: SolanaAddress,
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
    return `the native movements of ${this.address} over [${this.fromBlock}, ${this.toBlock}] sum to ${this.actual}` +
      `, its balance changed by ${this.expected}`
  }
}

/**
 * @since 0.1.0
 * @category services
 */
export class SolanaIndexer extends Context.Service<SolanaIndexer, {
  /** The `finalized` slot minus the confirmations, never below 0. */
  readonly lastConfirmedBlock: Effect.Effect<bigint, SolanaRpcError>
  /**
   * The transactions touching `address` in slots `fromBlock..toBlock` (both inclusive), in chain order. Empty when
   * `fromBlock > toBlock`. `encoding` defaults to `base64`. Costs one `getSignaturesForAddress` per 1000 signatures of
   * `address` since `fromBlock`, then one `getTransaction` per transaction of the range. `retry` retries a request
   * failing with a transient reason ({@link JsonRpc.isTransient}), and is off by default.
   */
  readonly fetchTransactions: {
    (
      filter: SolanaIndexerFilter,
      options?: {
        readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined
        readonly encoding?: "base64" | undefined
      }
    ): Effect.Effect<ReadonlyArray<SolanaIndexedTransaction>, SolanaRpcError>
    <Encoding extends SolanaTransactionEncoding>(
      filter: SolanaIndexerFilter,
      options: { readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined; readonly encoding: Encoding }
    ): Effect.Effect<ReadonlyArray<SolanaIndexedTransaction<Encoding>>, SolanaRpcError>
  }
  /**
   * The transactions of `fetchTransactions`, with a cursor for the next range. Over consecutive ascending ranges,
   * passing each returned `cursor` to the next call lists every signature page about once instead of paging from the
   * head each time. Costs as `fetchTransactions`, the signatures counted from the cursor instead of the head.
   * `retry` retries a request failing with a transient reason ({@link JsonRpc.isTransient}), and is off by default.
   */
  readonly fetchTransactionBatch: {
    (
      filter: SolanaIndexerFilter,
      options?: {
        readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined
        readonly encoding?: "base64" | undefined
        readonly cursor?: SolanaSignatureCursor | undefined
      }
    ): Effect.Effect<SolanaIndexerCursorBatch, SolanaRpcError>
    <Encoding extends SolanaTransactionEncoding>(
      filter: SolanaIndexerFilter,
      options: {
        readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined
        readonly encoding: Encoding
        readonly cursor?: SolanaSignatureCursor | undefined
      }
    ): Effect.Effect<SolanaIndexerCursorBatch<Encoding>, SolanaRpcError>
  }
  /**
   * The transactions touching `filter.address` from slot `fromBlock` on, in batches of at most `maxBatchSize`
   * signatures, following the confirmed head. `encoding` defaults to `base64`.
   */
  readonly streamTransactions: {
    (
      options: SolanaIndexerStreamOptions & { readonly encoding?: "base64" | undefined }
    ): Stream.Stream<SolanaIndexerBatch, SolanaRpcError>
    <Encoding extends SolanaTransactionEncoding>(
      options: SolanaIndexerStreamOptions & { readonly encoding: Encoding }
    ): Stream.Stream<SolanaIndexerBatch<Encoding>, SolanaRpcError>
  }
  /**
   * The lamports of `address` at the end of slot `block`: the `postBalances` of its newest transaction at or before
   * `block`, else the `preBalances` of its first one after. At or above the confirmed head with no newer transaction,
   * its `getBalance`: an address without any transaction reads its current balance there and 0 below. Costs one
   * `getSignaturesForAddress` per 1000 signatures of `address` since `block`, plus at most one `getTransaction`, one
   * `getBalance` and the head read. `retry` retries a request failing with a transient reason
   * ({@link JsonRpc.isTransient}), and is off by default.
   */
  readonly fetchNativeBalance: (
    options: {
      readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined
      readonly address: SolanaAddress
      readonly block: bigint
    }
  ) => Effect.Effect<bigint, SolanaRpcError>
  /**
   * The lamports of `address` at the end of each of `blocks`, in the order of `blocks`, each read as by
   * {@link fetchNativeBalance}. Costs one `getSignaturesForAddress` per 1000 signatures of `address` since the lowest
   * block, plus one `getTransaction` per distinct transaction read, at most one `getBalance` and the head read, and
   * nothing for an empty `blocks`. `retry` works as in {@link fetchNativeBalance}.
   *
   * @since 0.7.0
   */
  readonly fetchNativeBalances: (
    options: {
      readonly address: SolanaAddress
      readonly blocks: ReadonlyArray<bigint>
      readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined
    }
  ) => Effect.Effect<ReadonlyArray<bigint>, SolanaRpcError>
  /**
   * Fetches one record per transaction of slots `fromBlock..toBlock` (both inclusive) that changed the lamports of
   * `address`, moved lamports from or to it, or that it paid for, ordered by slot, then in the listing order within a
   * slot (the reverse of `getSignaturesForAddress`). Each record is read from the `preBalances`, `postBalances`, `fee`
   * and instructions of a listed transaction, and the call fails with {@link SolanaNativeMovementsMismatch} unless the
   * sum of `change - fee` equals the balance at the end of `toBlock` minus the balance at the end of `fromBlock - 1`.
   *
   * Costs two `getSignaturesForAddress` per 1000 signatures of `address` since `fromBlock`, one `getTransaction` per
   * transaction of the range plus at most two, at most one `getBalance` and the head read, and nothing when
   * `fromBlock > toBlock`. It fails with an `InvalidResponse` {@link SolanaRpcError} naming the slot when neither
   * `getTransaction` nor `getSignaturesForAddress` has a `blockTime` for a transaction. Below the confirmed head both
   * balances are rebuilt from the same listing, so the check is strongest when `toBlock` is the last confirmed slot. Epoch rewards change stake and vote accounts without a
   * transaction: a range holding one fails the check for such an account. `retry` retries a request failing with a
   * transient reason ({@link JsonRpc.isTransient}), and is off by default.
   *
   * @since 0.8.0
   */
  readonly fetchNativeMovements: (
    options: {
      readonly address: SolanaAddress
      readonly fromBlock: bigint
      readonly toBlock: bigint
      readonly retry?: Schedule.Schedule<unknown, SolanaRpcError> | undefined
    }
  ) => Effect.Effect<ReadonlyArray<SolanaNativeMovement>, SolanaRpcError | SolanaNativeMovementsMismatch>
  /**
   * The lamports of `address` at every `step` slots from `fromBlock`, following the confirmed head. A sample only
   * reads the meta of the newest transaction since the previous one, so epoch rewards, which change a balance without
   * a transaction, show from the next transaction on.
   */
  readonly streamNativeBalance: (
    options: SolanaIndexerNativeBalanceOptions
  ) => Stream.Stream<SolanaNativeBalance, SolanaRpcError | Schema.SchemaError>
}>()("@effect-blockchain/solana/SolanaIndexer") {}

// the node's maximum `limit`
const PAGE_SIZE = 1000
const COMMITMENT = "finalized"

/**
 * The default `maxBatchSize`: each signature costs one sequential `getTransaction`, so 100 keeps a batch to a few
 * dozen seconds of calls and about 100 transactions in memory between two saved cursors.
 *
 * @since 0.1.0
 * @category constants
 */
export const DEFAULT_MAX_BATCH_SIZE = 100

/**
 * The default `poll` spacing of {@link SolanaIndexer.Service.streamTransactions}: 10 seconds.
 *
 * @since 0.1.0
 * @category constants
 */
export const DEFAULT_POLL_INTERVAL: Duration.Duration = Confirmations.DEFAULT_POLL_INTERVAL

// consecutive groups of at most `max` signatures, a slot never split: a full group still takes its last slot's others
const groupBySlot = (
  signatures: ReadonlyArray<SolanaSignatureInfo>,
  max: number
): Array<Arr.NonEmptyArray<SolanaSignatureInfo>> => {
  const groups: Array<Arr.NonEmptyArray<SolanaSignatureInfo>> = []
  for (const info of signatures) {
    const last = groups.at(-1)
    if (last !== undefined && (last.length < max || Arr.lastNonEmpty(last).slot === info.slot)) last.push(info)
    else groups.push([info])
  }
  return groups
}

// a stream position: the next slot to emit, then either nothing pending (read the head and page the signatures) or
// the groups of `[next, cap]` still to fetch, one per step
interface StreamPosition {
  readonly next: bigint
  readonly cap: bigint
  readonly groups: ReadonlyArray<Arr.NonEmptyReadonlyArray<SolanaSignatureInfo>>
}
// a sample, then the next stream position: the previous sample, none for the first
type Sample = readonly [ReadonlyArray<SolanaNativeBalance>, Option.Option<Option.Option<SolanaNativeBalance>>]
type Step = readonly [ReadonlyArray<SolanaIndexerBatch<SolanaTransactionEncoding>>, Option.Option<StreamPosition>]

// the lamports of `address` before and after `transaction`, none when it is not one of its accounts. An account's
// index runs over the static account keys, then the addresses loaded from lookup tables, writable then readonly
// (https://solana.com/docs/advanced/versions)
const balanceChange = (
  { meta, transaction }: SolanaTransactionInfo<"json">,
  address: SolanaAddress
): Option.Option<{ readonly pre: bigint; readonly post: bigint }> => {
  if (meta === null) return Option.none()
  const index = [
    ...transaction.message.accountKeys,
    ...meta.loadedAddresses?.writable ?? [],
    ...meta.loadedAddresses?.readonly ?? []
  ].indexOf(address)
  const pre = meta.preBalances[index]
  const post = meta.postBalances[index]
  return pre === undefined || post === undefined ? Option.none() : Option.some({ pre, post })
}

/**
 * Returns the lamports `address` gained or lost in `transaction`, the fee included when it paid it: `postBalances`
 * minus `preBalances` at its account index. None when `address` is not an account of the transaction, or when the node
 * has no `meta` for it.
 *
 * @since 0.8.0
 * @category getters
 */
export const nativeChange = (
  transaction: SolanaTransactionInfo<"json">,
  address: SolanaAddress
): Option.Option<bigint> => Option.map(balanceChange(transaction, address), ({ post, pre }) => post - pre)

// the fee payer is the first account key (https://solana.com/docs/core/fees)
const nativeMovement = (
  indexed: SolanaIndexedTransaction<"json">,
  address: SolanaAddress,
  blockTimestamp: bigint
): Option.Option<SolanaNativeMovement> => {
  const { meta, signature, slot, transaction } = indexed
  const change = nativeChange(indexed, address)
  if (meta === null || Option.isNone(change)) return Option.none()
  const fee = transaction.message.accountKeys[0] === address ? meta.fee : BigInt(0)
  const { transfers, valueIn, valueOut } = nativeTransfers(indexed, address, change.value + fee)
  return Option.some({
    transactionHash: signature,
    block: slot,
    blockTimestamp,
    change: change.value + fee,
    valueIn,
    valueOut,
    fee,
    failed: meta.err !== null,
    transfers
  })
}

const moved = ({ change, fee, transfers }: SolanaNativeMovement): boolean =>
  change !== BigInt(0) || fee !== BigInt(0) || transfers.length > 0

const noBalance = (signature: SolanaTransactionHash, address: SolanaAddress) =>
  new SolanaRpcError({
    reason: new JsonRpc.InvalidResponse(),
    method: "getTransaction",
    endpoint: "SolanaIndexer",
    cause: new Error(`transaction ${signature} has no balance for ${address}`)
  })

const noBlockTime = (signature: SolanaTransactionHash, slot: bigint) =>
  new SolanaRpcError({
    reason: new JsonRpc.InvalidResponse(),
    method: "getTransaction",
    endpoint: "SolanaIndexer",
    cause: new Error(`transaction ${signature} has no block time for slot ${slot}`)
  })

type Retry = Schedule.Schedule<unknown, SolanaRpcError> | undefined

const retrying = <A>(effect: Effect.Effect<A, SolanaRpcError>, retry: Retry) =>
  retry === undefined
    ? effect
    : Effect.retry(effect, { schedule: retry, while: (error) => JsonRpc.isTransient(error.reason) })

const LayerOptions = Schema.Struct({
  confirmations: Schema.optional(Options.NonNegativeInt),
  maxBatchSize: Schema.optional(Options.PositiveInt)
})

const NativeBalanceOptions = Schema.Struct({ step: Options.PositiveInt })

/**
 * Builds a {@link SolanaIndexer} on the provided {@link SolanaRpc}.
 *
 * - `confirmations` defaults to `SolanaNetwork.defaultConfirmations` for the RPC's network.
 * - `maxBatchSize`, a positive integer, the signatures per `streamTransactions` batch, defaults to
 *   {@link DEFAULT_MAX_BATCH_SIZE}.
 *
 * Fails with a `Config.ConfigError` naming the option when an option is out of its range.
 *
 * There is no `maxBlockRange`: `getSignaturesForAddress` takes no slot range to split.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: {
  readonly confirmations?: number | undefined
  readonly maxBatchSize?: number | undefined
} = {}): Layer.Layer<SolanaIndexer, Config.ConfigError, SolanaRpc> =>
  Layer.effect(
    SolanaIndexer,
    Effect.gen(function*() {
      yield* Options.validateLayer(LayerOptions, options)
      const rpc = yield* SolanaRpc
      const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE
      const confirmations = options.confirmations ?? SolanaNetwork.defaultConfirmations(rpc.network)
      const lastConfirmedBlock = rpc.getSlot({ commitment: "finalized" }).pipe(
        Effect.map((slot) => Confirmations.lastConfirmedBlock(slot, confirmations)),
        Effect.withSpan("SolanaIndexer.lastConfirmedBlock")
      )
      // the signature pages of `address` older than `before` (from the head when none), newest first, a page read only
      // when the previous one is consumed
      const pages = (
        address: SolanaAddress,
        minContextSlot: bigint,
        before: Option.Option<SolanaTransactionHash>,
        retry: Retry
      ) =>
        Stream.paginate(
          before,
          (before) =>
            retrying(
              rpc.getSignaturesForAddress({
                address,
                before: Option.getOrUndefined(before),
                limit: PAGE_SIZE,
                commitment: COMMITMENT,
                minContextSlot
              }),
              retry
            ).pipe(Effect.map((page) => {
              const last = page.at(-1)
              return [
                [page],
                last === undefined || page.length < PAGE_SIZE ? Option.none() : Option.some(Option.some(last.signature))
              ] as const
            }))
        )
      const signatures = (address: SolanaAddress, minContextSlot: bigint, retry: Retry) =>
        pages(address, minContextSlot, Option.none(), retry).pipe(Stream.flattenIterable)
      // the pages down to the first short page or the first page reaching below `fromBlock`
      const listPages = (filter: SolanaIndexerFilter, before: Option.Option<SolanaTransactionHash>, retry: Retry) =>
        pages(filter.address, filter.toBlock, before, retry).pipe(
          Stream.takeUntil((page) => {
            const last = page.at(-1)
            return last === undefined || last.slot < filter.fromBlock
          }),
          Stream.runCollect
        )
      // the signatures of `[fromBlock, toBlock]` in chain order, and the cursor past them. A listing from a cursor
      // entry above `toBlock` reads the same signatures of the range as a listing from the head
      const fetchSignatures = Effect.fnUntraced(function*(
        filter: SolanaIndexerFilter,
        cursor: SolanaSignatureCursor["signatures"],
        retry: Retry
      ) {
        const above = Arr.filter(cursor, ({ slot }) => slot > filter.toBlock)
        const resumed = Arr.isReadonlyArrayNonEmpty(above)
          ? yield* listPages(filter, Option.some(above[0].signature), retry)
          : []
        // Agave answers an unknown `before` with an empty page (`get_confirmed_signatures_for_address2` in
        // `ledger/src/blockstore.rs`), so an empty first page lists from the head again
        const known = (resumed[0]?.length ?? 0) > 0
        const read = known ? resumed : yield* listPages(filter, Option.none(), retry)
        // each page but the last was followed by the page older than its last signature
        const ends = read.slice(0, -1).flatMap((page) => {
          const last = page.at(-1)
          return last !== undefined && last.slot > filter.toBlock
            ? [{ signature: last.signature, slot: last.slot }]
            : []
        })
        return {
          // newest first, so reversed slots ascend. The order within a slot is undocumented: reversing it is a best
          // guess at execution order (`transactionIndex`, which some providers add, is not in the RPC model)
          signatures: Arr.reverse(
            Arr.filter(read.flat(), ({ slot }) => slot >= filter.fromBlock && slot <= filter.toBlock)
          ),
          cursor: [...Arr.reverse(ends), ...(known ? above : [])]
        }
      })
      const fetchEach = <Encoding extends SolanaTransactionEncoding>(
        signatures: ReadonlyArray<SolanaSignatureInfo>,
        encoding: Encoding,
        retry: Retry
      ) =>
        Effect.forEach(signatures, ({ err, signature }) =>
          retrying(rpc.getTransaction({ signature, commitment: COMMITMENT, encoding }), retry).pipe(
            Effect.map((tx) => ({ signature, err, ...tx }))
          ))
      const fetchRange = Effect.fn("SolanaIndexer.fetchTransactions")(
        function*(filter: SolanaIndexerFilter, encoding: SolanaTransactionEncoding, retry: Retry) {
          if (filter.fromBlock > filter.toBlock) {
            return []
          }
          return yield* fetchEach((yield* fetchSignatures(filter, [], retry)).signatures, encoding, retry)
        }
      )
      const fetchBatch = Effect.fn("SolanaIndexer.fetchTransactionBatch")(
        function*(
          filter: SolanaIndexerFilter,
          encoding: SolanaTransactionEncoding,
          cursor: SolanaSignatureCursor | undefined,
          retry: Retry
        ) {
          const { fromBlock, toBlock } = filter
          const entries = cursor?.address === filter.address ? cursor.signatures : []
          if (fromBlock > toBlock) {
            return { fromBlock, toBlock, transactions: [], cursor: { address: filter.address, signatures: entries } }
          }
          const listed = yield* fetchSignatures(filter, entries, retry)
          const transactions = yield* fetchEach(listed.signatures, encoding, retry)
          return { fromBlock, toBlock, transactions, cursor: { address: filter.address, signatures: listed.cursor } }
        }
      )

      function fetchTransactions(
        filter: SolanaIndexerFilter,
        options?: {
          readonly retry?: Retry
          readonly encoding?: "base64" | undefined
        }
      ): Effect.Effect<ReadonlyArray<SolanaIndexedTransaction>, SolanaRpcError>
      function fetchTransactions<Encoding extends SolanaTransactionEncoding>(
        filter: SolanaIndexerFilter,
        options: {
          readonly retry?: Retry
          readonly encoding: Encoding
        }
      ): Effect.Effect<ReadonlyArray<SolanaIndexedTransaction<Encoding>>, SolanaRpcError>
      function fetchTransactions(
        filter: SolanaIndexerFilter,
        { encoding = "base64", retry }: {
          readonly retry?: Retry
          readonly encoding?: SolanaTransactionEncoding | undefined
        } = {}
      ): Effect.Effect<ReadonlyArray<SolanaIndexedTransaction<SolanaTransactionEncoding>>, SolanaRpcError> {
        return fetchRange(filter, encoding, retry)
      }

      function fetchTransactionBatch(
        filter: SolanaIndexerFilter,
        options?: {
          readonly retry?: Retry
          readonly encoding?: "base64" | undefined
          readonly cursor?: SolanaSignatureCursor | undefined
        }
      ): Effect.Effect<SolanaIndexerCursorBatch, SolanaRpcError>
      function fetchTransactionBatch<Encoding extends SolanaTransactionEncoding>(
        filter: SolanaIndexerFilter,
        options: {
          readonly retry?: Retry
          readonly encoding: Encoding
          readonly cursor?: SolanaSignatureCursor | undefined
        }
      ): Effect.Effect<SolanaIndexerCursorBatch<Encoding>, SolanaRpcError>
      function fetchTransactionBatch(
        filter: SolanaIndexerFilter,
        { cursor, encoding = "base64", retry }: {
          readonly retry?: Retry
          readonly encoding?: SolanaTransactionEncoding | undefined
          readonly cursor?: SolanaSignatureCursor | undefined
        } = {}
      ): Effect.Effect<SolanaIndexerCursorBatch<SolanaTransactionEncoding>, SolanaRpcError> {
        return fetchBatch(filter, encoding, cursor, retry)
      }

      function streamTransactions(
        options: SolanaIndexerStreamOptions & { readonly encoding?: "base64" | undefined }
      ): Stream.Stream<SolanaIndexerBatch, SolanaRpcError>
      function streamTransactions<Encoding extends SolanaTransactionEncoding>(
        options: SolanaIndexerStreamOptions & { readonly encoding: Encoding }
      ): Stream.Stream<SolanaIndexerBatch<Encoding>, SolanaRpcError>
      function streamTransactions(
        options: SolanaIndexerStreamOptions & { readonly encoding?: SolanaTransactionEncoding | undefined }
      ): Stream.Stream<SolanaIndexerBatch<SolanaTransactionEncoding>, SolanaRpcError> {
        const { encoding = "base64", filter, fromBlock, retry, toBlock } = options
        const poll = options.poll ?? Schedule.spaced(DEFAULT_POLL_INTERVAL)
        if (toBlock !== undefined && fromBlock > toBlock) {
          return Stream.empty
        }
        const after = (end: bigint, cap: bigint, groups: StreamPosition["groups"]): Option.Option<StreamPosition> =>
          end === toBlock ? Option.none() : Option.some({ next: end + BigInt(1), cap, groups })
        // one step: the transactions of the next pending group, else the signatures up to the polled confirmed head
        const step = (position: StreamPosition): Effect.Effect<Step, SolanaRpcError> => {
          const { cap, groups, next } = position
          if (Arr.isReadonlyArrayNonEmpty(groups)) {
            const [group, ...rest] = groups
            const end = rest.length === 0 ? cap : Arr.lastNonEmpty(group).slot
            return fetchEach(group, encoding, undefined).pipe(
              Effect.map((transactions): Step => [
                [{ fromBlock: next, toBlock: end, transactions }],
                after(end, cap, rest)
              ]),
              Effect.withSpan("SolanaIndexer.streamTransactions.fetchGroup")
            )
          }
          return lastConfirmedBlock.pipe(
            Effect.repeat({
              schedule: poll,
              until: (confirmed) =>
                confirmed >= next
            }),
            Effect.flatMap((confirmed) => {
              const end = toBlock === undefined ? confirmed : BigInt_.min(confirmed, toBlock)
              if (next > end) {
                return Effect.succeed([[], Option.none()] as const)
              }
              return fetchSignatures({ address: filter.address, fromBlock: next, toBlock: end }, [], undefined).pipe(
                Effect.map(({ signatures }): Step =>
                  Arr.isReadonlyArrayNonEmpty(signatures)
                    ? [[], Option.some({ next, cap: end, groups: groupBySlot(signatures, maxBatchSize) })]
                    : [[{ fromBlock: next, toBlock: end, transactions: [] }], after(end, end, [])]
                ),
                Effect.withSpan("SolanaIndexer.streamTransactions.fetchSignatures")
              )
            })
          )
        }
        return Stream.paginate(
          { next: fromBlock, cap: fromBlock, groups: [] } satisfies StreamPosition as StreamPosition,
          (position) =>
            retrying(step(position), retry)
        )
      }

      const balanceChangeOf = (address: SolanaAddress, signature: SolanaTransactionHash, retry: Retry) =>
        retrying(rpc.getTransaction({ signature, commitment: COMMITMENT, encoding: "json" }), retry).pipe(
          Effect.flatMap((tx) =>
            Option.match(balanceChange(tx, address), {
              onSome: Effect.succeed,
              onNone: () => Effect.fail(noBalance(signature, address))
            })
          )
        )
      // the balances at the end of the non-empty `blocks`, given the sample before them when there is one
      const balancesAt = Effect.fnUntraced(function*(
        address: SolanaAddress,
        blocks: Arr.NonEmptyReadonlyArray<bigint>,
        confirmed: bigint,
        previous: Option.Option<SolanaNativeBalance>,
        retry: Retry
      ): Effect.fn.Return<Array<bigint>, SolanaRpcError> {
        const highest = Arr.max(blocks, BigInt_.Order)
        // read before the signatures, so that a transaction landing in between is listed
        const current = Option.isNone(previous) && highest >= confirmed
          ? Option.some(yield* retrying(rpc.getBalance({ address }), retry))
          : Option.none()
        // newest first, so the newest signature at or before each block is the first one at or before it
        const descending = Arr.sort(new Set(blocks), Order.flip(BigInt_.Order))
        const lowest = descending[descending.length - 1]
        const atOrBefore = new Map<bigint, SolanaSignatureInfo>()
        const { newest, oldest } = yield* signatures(address, BigInt_.min(highest, confirmed), retry).pipe(
          Stream.takeUntil(({ slot }) => slot <= lowest),
          Stream.runFold(
            () => ({ newest: Option.none<SolanaSignatureInfo>(), oldest: Option.none<SolanaSignatureInfo>() }),
            (acc, info) => {
              while (atOrBefore.size < descending.length && info.slot <= descending[atOrBefore.size]) {
                atOrBefore.set(descending[atOrBefore.size], info)
              }
              return { newest: Option.orElseSome(acc.newest, () => info), oldest: Option.some(info) }
            }
          )
        )
        // each block's balance when known without a transaction, else the transaction and side to read
        const plans = blocks.map(
          (block): bigint | { readonly signature: SolanaTransactionHash; readonly side: "pre" | "post" } => {
            if (
              Option.isSome(current) && block >= confirmed &&
              Option.match(newest, {
                onNone: () => true,
                onSome: ({ slot }) => slot <= BigInt_.min(block, current.value.slot)
              })
            ) {
              return current.value.value
            }
            const at = atOrBefore.get(block)
            if (at !== undefined) {
              return Option.isSome(previous) && at.slot <= previous.value.block
                ? previous.value.balance
                : { signature: at.signature, side: "post" }
            }
            if (Option.isSome(previous)) return previous.value.balance
            // no signature at or before `block`: the listing reached the oldest one
            return Option.match(oldest, {
              onNone: () => BigInt(0),
              onSome: ({ signature }) => ({ signature, side: "pre" as const })
            })
          }
        )
        const reads = Array.from(new Set(plans.flatMap((plan) => typeof plan === "bigint" ? [] : [plan.signature])))
        const changes = yield* Effect.forEach(reads, (signature) => balanceChangeOf(address, signature, retry))
        return plans.map((plan) => typeof plan === "bigint" ? plan : changes[reads.indexOf(plan.signature)][plan.side])
      })

      const fetchNativeBalances = Effect.fn("SolanaIndexer.fetchNativeBalances")(
        function*({ address, blocks, retry }: {
          readonly address: SolanaAddress
          readonly blocks: ReadonlyArray<bigint>
          readonly retry?: Retry
        }) {
          if (!Arr.isReadonlyArrayNonEmpty(blocks)) return []
          return yield* balancesAt(address, blocks, yield* retrying(lastConfirmedBlock, retry), Option.none(), retry)
        }
      )
      const fetchNativeBalance = Effect.fn("SolanaIndexer.fetchNativeBalance")(
        ({ address, block, retry }: {
          readonly retry?: Retry
          readonly address: SolanaAddress
          readonly block: bigint
        }) => Effect.map(fetchNativeBalances({ address, blocks: [block], retry }), (balances) => balances[0])
      )

      const fetchNativeMovements = Effect.fn("SolanaIndexer.fetchNativeMovements")(
        function*({ address, fromBlock, retry, toBlock }: {
          readonly address: SolanaAddress
          readonly fromBlock: bigint
          readonly toBlock: bigint
          readonly retry?: Retry
        }) {
          if (fromBlock > toBlock) return []
          const { signatures } = yield* fetchSignatures({ address, fromBlock, toBlock }, [], retry)
          const transactions = yield* fetchEach(signatures, "json", retry)
          const listed = yield* Effect.forEach(transactions, (transaction, index) => {
            // a node may have no time for a slot: the listing of the signature may have it
            const blockTime = transaction.blockTime ?? signatures[index].blockTime
            if (blockTime === null) return Effect.fail(noBlockTime(transaction.signature, transaction.slot))
            return Option.match(nativeMovement(transaction, address, blockTime), {
              onSome: Effect.succeed,
              onNone: () => Effect.fail(noBalance(transaction.signature, address))
            })
          })
          const [before, after] = yield* fetchNativeBalances({
            address,
            blocks: [fromBlock - BigInt(1), toBlock],
            retry
          })
          const expected = after - before
          const actual = Arr.reduce(listed, BigInt(0), (sum, { change, fee }) => sum + change - fee)
          if (actual !== expected) {
            return yield* new SolanaNativeMovementsMismatch({ address, fromBlock, toBlock, expected, actual })
          }
          return Arr.filter(listed, moved)
        }
      )

      const balanceStream = (
        { address, fromBlock, poll = Schedule.spaced(DEFAULT_POLL_INTERVAL), retry, step, toBlock }:
          SolanaIndexerNativeBalanceOptions
      ): Stream.Stream<SolanaNativeBalance, SolanaRpcError> => {
        if (toBlock !== undefined && fromBlock > toBlock) {
          return Stream.empty
        }
        const sample = (
          previous: Option.Option<SolanaNativeBalance>
        ): Effect.Effect<Sample, SolanaRpcError> => {
          const block = Option.match(previous, {
            onNone: () => fromBlock,
            onSome: (p) => p.block + BigInt(step)
          })
          return lastConfirmedBlock.pipe(
            Effect.repeat({ schedule: poll, until: (confirmed) => confirmed >= block }),
            Effect.flatMap((confirmed) =>
              confirmed < block
                ? Effect.succeed<Sample>([[], Option.none()])
                : balancesAt(address, [block], confirmed, previous, undefined).pipe(Effect.map(([balance]): Sample => {
                  const current = { block, balance }
                  return [
                    [current],
                    toBlock !== undefined && block + BigInt(step) > toBlock
                      ? Option.none()
                      : Option.some(Option.some(current))
                  ]
                }))
            ),
            Effect.withSpan("SolanaIndexer.streamNativeBalance.sample")
          )
        }
        return Stream.paginate(Option.none<SolanaNativeBalance>(), (position) => retrying(sample(position), retry))
      }
      const streamNativeBalance = (options: SolanaIndexerNativeBalanceOptions) =>
        Stream.unwrap(Effect.map(Options.validate(NativeBalanceOptions, options), balanceStream))

      return SolanaIndexer.of({
        lastConfirmedBlock,
        fetchTransactions,
        fetchTransactionBatch,
        streamTransactions,
        fetchNativeBalance,
        fetchNativeBalances,
        fetchNativeMovements,
        streamNativeBalance
      })
    })
  )

/**
 * Builds a {@link SolanaIndexer} like {@link layer}, reading the options from `Config`.
 *
 * @example
 * ```ts
 * import * as SolanaIndexer from "@effect-blockchain/solana/SolanaIndexer"
 * import * as Config from "effect/Config"
 *
 * const IndexerLive = SolanaIndexer.layerConfig({ confirmations: Config.Int("SOLANA_CONFIRMATIONS") })
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<NonNullable<Parameters<typeof layer>[0]>>
): Layer.Layer<SolanaIndexer, Config.ConfigError, SolanaRpc> => Layer.unwrap(Effect.map(Config.unwrap(options), layer))
