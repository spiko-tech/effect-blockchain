/**
 * Reads the Soroban events of a set of contracts and the native (XLM) balance and movements of an account over
 * confirmed ledgers, on top of {@link StellarRpc}, once or as a stream following the confirmed head. Events older than
 * a regular endpoint's retention are read from the ledgers of the archive endpoints. The stream options are described
 * in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 *
 * An event range is split into ranges of at most `maxBlockRange` ledgers, each paged with `getEvents`, `contractIds`
 * into groups of 5 and `topics` into groups of 25, the RPC limits per request (`MaxContractIDsLimit`, and
 * `MaxFiltersLimit` filters of `MaxTopicsLimit` topic patterns, in
 * https://github.com/stellar/go-stellar-sdk/blob/main/protocols/rpc/get_events.go). A page after a cursor is only
 * served by the endpoint that issued the cursor, so when it fails the group restarts once from its first page. Stellar
 * RPC keeps no past balances: a balance is read from the account entry at the head, then back through the `getLedgers`
 * meta of each ledger that changed the account since.
 *
 * @example
 * ```ts
 * import * as StellarIndexer from "@effect-blockchain/stellar/StellarIndexer"
 * import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 * import * as Stream from "effect/Stream"
 *
 * declare const filter: Omit<StellarIndexer.StellarIndexerFilter, "fromBlock" | "toBlock">
 * declare const cursor: bigint
 * declare const save: (ledger: bigint) => Effect.Effect<void>
 *
 * const program = Effect.gen(function*() {
 *   const rpc = yield* StellarRpc.StellarRpc
 *   const indexer = yield* StellarIndexer.StellarIndexer
 *   yield* Effect.log(`head: ${(yield* rpc.getLatestLedger).sequence}`)
 *   yield* indexer.streamEvents({ filter, fromBlock: cursor + BigInt(1) }).pipe(
 *     Stream.runForEach((batch) => save(batch.toBlock))
 *   )
 * })
 *
 * const RpcLive = StellarRpc.layerConfig({
 *   network: Config.succeed("Stellar"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STELLAR_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(StellarIndexer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
 * )
 * ```
 *
 * @since 0.1.0
 */
import * as Confirmations from "@effect-blockchain/core/Confirmations"
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Options from "@effect-blockchain/core/Options"
import { Asset, Keypair, StrKey, xdr } from "@stellar/stellar-sdk"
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
import { accountBefore, accountChange, accountEntry } from "./internal/accountChange.ts"
import { ledgerEvents, matchesTopics } from "./internal/ledgerEvents.ts"
import * as NativeMovements from "./internal/nativeMovements.ts"
import { MAX_FILTERS, MAX_TOPICS } from "./internal/rpcMethods.ts"
import { StellarAccountAddress, StellarContractAddress } from "./StellarAddress.ts"
import type { StellarContractEvent } from "./StellarContractEvent.ts"
import * as StellarNetwork from "./StellarNetwork.ts"
import type { StellarEventsCursor, StellarEventsFilter, StellarLedger } from "./StellarRpc.ts"
import { StellarRpc, StellarRpcError } from "./StellarRpc.ts"
import type { StellarTransactionHash } from "./StellarTransactionHash.ts"

/**
 * The default `maxBlockRange`: 10000 ledgers, the most a Stellar RPC scans per request (`LedgerScanLimit` in
 * https://github.com/stellar/stellar-rpc/blob/main/cmd/stellar-rpc/internal/methods/get_events.go).
 *
 * @since 0.1.0
 * @category constants
 */
export const DEFAULT_MAX_BLOCK_RANGE = 10_000

/**
 * A {@link StellarEventsFilter} without its paging fields (`limit`, `cursor`), over the inclusive ledger range
 * `[fromBlock, toBlock]`. `contractIds` and `topics` have no size limit here.
 *
 * @since 0.1.0
 * @category models
 */
export interface StellarIndexerFilter extends Omit<StellarEventsFilter, "limit" | "cursor"> {
  /**
   * Keeps the events of failed transactions (`inSuccessfulContractCall: false`): since protocol 23, their `fee` events
   * on the native asset contract. Off by default. A regular endpoint on stellar-rpc v30.0.0 or later no longer sends
   * the field, and returns these events whatever this option.
   */
  readonly includeFailed?: boolean | undefined
}

/**
 * The events of the ledgers `[fromBlock, toBlock]` (both inclusive), in chain order, emitted by
 * {@link StellarIndexer.Service.streamEvents}.
 *
 * A batch is emitted for every range, even without events. Delivery is at-least-once: save `batch.toBlock` once the
 * batch is handled and resume from `toBlock + 1`. RPC nodes keep about 7 days of ledgers: an older `fromBlock` fails
 * the stream with `Pruned`.
 *
 * @since 0.1.0
 * @category models
 */
export interface StellarIndexerBatch {
  readonly fromBlock: bigint
  readonly toBlock: bigint
  readonly events: ReadonlyArray<StellarContractEvent>
}

/**
 * The {@link StellarIndexer.Service.streamEvents} options.
 *
 * @since 0.1.0
 * @category models
 */
export interface StellarIndexerStreamOptions {
  readonly filter: Omit<StellarIndexerFilter, "fromBlock" | "toBlock">
  readonly fromBlock: bigint
  /** The stream ends after the batch reaching it, and is empty when `fromBlock > toBlock`. */
  readonly toBlock?: bigint | undefined
  /**
   * When to read the head again once caught up, `Schedule.spaced(DEFAULT_POLL_INTERVAL)` by default. It restarts after
   * each batch, and its end ends the stream: `Schedule.recurs(0)` drains to the head and stops.
   */
  readonly poll?: Schedule.Schedule<unknown> | undefined
  /** Retries a step failing with a transient reason ({@link JsonRpc.isTransient}) at the same ledger. Off by default. */
  readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined
}

/**
 * The ledgers per `getLedgers` page: 10, each ledger meta being 1 to 3 MB on mainnet.
 *
 * @since 0.3.0
 * @category constants
 */
export const LEDGERS_PAGE_SIZE = 10

/**
 * The {@link StellarIndexer.Service.fetchArchivedEvents} options, over the inclusive ledger range `[fromBlock, toBlock]`.
 *
 * @since 0.3.0
 * @category models
 */
export interface StellarIndexerArchivedEventsOptions {
  readonly filter: Omit<StellarIndexerFilter, "fromBlock" | "toBlock">
  readonly fromBlock: bigint
  readonly toBlock: bigint
  /** Pages of {@link LEDGERS_PAGE_SIZE} ledgers read at once, 1 by default. Each holds up to 30 MB of metas. */
  readonly concurrency?: number | undefined
  /** Retries a page failing with a transient reason ({@link JsonRpc.isTransient}). Off by default. */
  readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined
}

/**
 * The native balance of an account at the end of a ledger, in stroops, emitted by
 * {@link StellarIndexer.Service.streamNativeBalance}.
 *
 * @since 0.2.0
 * @category models
 */
export interface StellarNativeBalance {
  readonly block: bigint
  readonly balance: bigint
}

/**
 * The {@link StellarIndexer.Service.streamNativeBalance} options: a sample at `fromBlock`, `fromBlock + step`,
 * `fromBlock + 2 * step`... up to `toBlock`. `step` is a positive safe integer, else the stream fails with a
 * `Schema.SchemaError` naming it. `poll` and `retry` work as in {@link StellarIndexerStreamOptions}.
 *
 * @since 0.2.0
 * @category models
 */
export interface StellarIndexerNativeBalanceOptions {
  readonly address: StellarAccountAddress
  readonly fromBlock: bigint
  /** The stream ends after the last sample not above it, and is empty when `fromBlock > toBlock`. */
  readonly toBlock?: bigint | undefined
  /** Ledgers between two samples, a positive safe integer. */
  readonly step: number
  /** The `archive` option of {@link StellarIndexer.Service.fetchNativeBalance}, for the first sample only. */
  readonly archive?: boolean | undefined
  readonly poll?: Schedule.Schedule<unknown> | undefined
  readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined
}

/**
 * One event of the native asset contract that moved XLM from or to an address, in stroops. `kind` is the event name
 * of CAP-67 (https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md): a `transfer` has `from` and
 * `to`, a `mint` only `to`, a `burn` and a `clawback` only `from`. An end is the strkey of an account (`G`), a contract
 * (`C`), a claimable balance (`B`) or a liquidity pool (`L`), and `operationIndex` is the operation that emitted it.
 *
 * @since 0.10.0
 * @category models
 */
export interface StellarNativeTransfer {
  readonly kind: "transfer" | "mint" | "burn" | "clawback"
  readonly from?: string
  readonly to?: string
  readonly value: bigint
  readonly operationIndex: number
}

/**
 * What one transaction moved of the XLM of an address, in stroops, returned by
 * {@link StellarIndexer.Service.fetchNativeMovements}. `transfers` lists the transfers from or to the address in
 * execution order, without the fee: `valueIn` and `valueOut` are its sums, and `fee` is what the address paid for the
 * transaction, refund deducted, 0 when another account paid. `transactionIndex` is the application order of the
 * transaction in its ledger, from 1. A `failed` transaction only pays its fee. `blockTimestamp` is the close time of the
 * ledger, in seconds since the Unix epoch: the `createdAt` of the `getTransaction` reply the call already reads.
 *
 * @since 0.10.0
 * @category models
 */
export interface StellarNativeMovement {
  readonly transactionHash: StellarTransactionHash
  readonly block: bigint
  readonly blockTimestamp: bigint
  readonly transactionIndex: number
  readonly valueIn: bigint
  readonly valueOut: bigint
  readonly fee: bigint
  readonly failed: boolean
  readonly transfers: ReadonlyArray<StellarNativeTransfer>
}

/**
 * The movements read for `address` over `[fromBlock, toBlock]` do not add up to the change of its XLM balance:
 * `expected` is the balance at `toBlock` minus the balance at `fromBlock - 1`, `actual` the sum of `valueIn - valueOut
 * - fee` over the movements. Nothing read for this range can be trusted.
 *
 * @since 0.10.0
 * @category errors
 */
export class StellarNativeMovementsMismatch
  extends Schema.TaggedError<StellarNativeMovementsMismatch>()("StellarNativeMovementsMismatch", {
    address: StellarAccountAddress,
    fromBlock: Schema.BigInt,
    toBlock: Schema.BigInt,
    expected: Schema.BigInt,
    actual: Schema.BigInt
  })
{
  /**
   * @since 0.10.0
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
export class StellarIndexer extends Context.Service<StellarIndexer, {
  /** The latest ledger minus the configured confirmations, never below 0. */
  readonly lastConfirmedBlock: Effect.Effect<bigint, StellarRpcError>
  /**
   * Every contract event matching `filter`, once and in chain order (event id order). Events of failed transactions
   * (`inSuccessfulContractCall: false`) are dropped unless `includeFailed`. `fromBlock > toBlock` returns no events.
   * Costs one `getEvents` request per page of results, and at least one per `maxBlockRange` ledgers, group of 5
   * contracts and group of 25 topic patterns. `retry` retries a request failing with a transient reason
   * ({@link JsonRpc.isTransient}), and is off by default.
   */
  readonly fetchEvents: (
    filter: StellarIndexerFilter,
    options?: { readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined }
  ) => Effect.Effect<ReadonlyArray<StellarContractEvent>, StellarRpcError>
  /**
   * The events matching `filter` from `fromBlock` on, in batches of at most `maxBlockRange` confirmed ledgers,
   * following the confirmed head.
   */
  readonly streamEvents: (options: StellarIndexerStreamOptions) => Stream.Stream<StellarIndexerBatch, StellarRpcError>
  /**
   * The events `fetchEvents` returns for `filter`, ids and indexes included, decoded from the `getLedgers` metas of the
   * endpoints flagged `archive`, for ledgers a regular endpoint no longer retains. Every ledger of the range is
   * downloaded (1 to 3 MB each on mainnet) and the range is returned as one batch. `fromBlock > toBlock` returns no
   * events.
   */
  readonly fetchArchivedEvents: (
    options: StellarIndexerArchivedEventsOptions
  ) => Effect.Effect<StellarIndexerBatch, StellarRpcError>
  /**
   * The native balance of `address` at the end of `block`, in stroops, read from the account entry at the head, then
   * back through the `getLedgers` meta of each ledger that changed the account after `block`. An account missing at
   * the head reads `0`, even if it was merged after `block`. Costs one `getLedgerEntries` request, plus one `getLedgers`
   * request for a single ledger (1 to 3 MB on mainnet) per ledger that changed the account after `block`, from an
   * endpoint flagged `archive` for a ledger the regular endpoints no longer retain. `retry` retries a request failing
   * with a transient reason ({@link JsonRpc.isTransient}), and is off by default.
   */
  readonly fetchNativeBalance: (
    options: {
      readonly address: StellarAccountAddress
      readonly block: bigint
      /**
       * Reads each ledger that changed the account from the endpoints flagged `archive` only, with one archive request
       * per change after `block` and none to the regular endpoints, and fails `Rejected` when no endpoint is flagged
       * `archive`. Off by default: a ledger goes to the archive endpoints once a regular endpoint fails `Pruned`.
       */
      readonly archive?: boolean | undefined
      readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined
    }
  ) => Effect.Effect<bigint, StellarRpcError>
  /**
   * The native balances of `address` at the end of each of `blocks`, in stroops and in the order of `blocks`, read in
   * one walk like `fetchNativeBalance` at the lowest block. Costs the requests of that single read, whatever the number
   * of blocks, and none for an empty `blocks`. `archive` and `retry` work as in `fetchNativeBalance`.
   */
  readonly fetchNativeBalances: (
    options: {
      readonly address: StellarAccountAddress
      readonly blocks: ReadonlyArray<bigint>
      readonly archive?: boolean | undefined
      readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined
    }
  ) => Effect.Effect<ReadonlyArray<bigint>, StellarRpcError>
  /**
   * One record per transaction that moved XLM from or to `address` or made it pay a fee in `[fromBlock, toBlock]`,
   * ordered by block, then by position in the block. `fromBlock > toBlock` returns no record. Reads the `transfer`,
   * `mint`, `burn`, `clawback` and `fee` events of the native asset contract that name `address` (CAP-67), those of
   * failed transactions included, and each of their transactions with `getTransaction` for its status and its position.
   * Each range of at most `maxBlockRange` ledgers is checked against the change of the balance of `address`, and fails
   * with {@link StellarNativeMovementsMismatch} when they differ.
   *
   * Costs one `fetchEvents` over the range, one `getTransaction` per record and one `fetchNativeBalances`, which reads
   * one ledger per ledger that changed the account since `fromBlock`, up to the head. `retry` works as in
   * {@link fetchNativeBalance}. A transaction the endpoint no longer holds fails `Pruned`.
   *
   * Blind spots: an endpoint retains about 7 days of events and transactions, and an older range fails `Pruned`. The
   * events of classic operations exist since protocol 23, on a node that emits them (`EMIT_CLASSIC_EVENTS` in
   * https://github.com/stellar/stellar-core/blob/master/src/transactions/EventManager.cpp): a range without them
   * fails the check. An account merged after `fromBlock` reads a
   * balance of 0 at every ledger, so its ranges fail the check unless their movements add up to 0. A contract address
   * is not supported: its XLM is a contract data entry, which the balance read does not cover. Reserves, sponsorships
   * and liabilities move no XLM and give no record. The muxed id of a destination is not returned.
   *
   * @since 0.10.0
   */
  readonly fetchNativeMovements: (
    options: {
      readonly address: StellarAccountAddress
      readonly fromBlock: bigint
      readonly toBlock: bigint
      readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined
    }
  ) => Effect.Effect<ReadonlyArray<StellarNativeMovement>, StellarRpcError | StellarNativeMovementsMismatch>
  /**
   * The native balance of `address` at every `step` ledgers from `fromBlock` on, following the confirmed head. The
   * first sample is read like `fetchNativeBalance`. A later sample reads the account entry at the head, unless an
   * earlier read already covers it, and when the account changed since the sample, every ledger since the previous
   * sample with `getLedgers` (1 to 3 MB each on mainnet): `step` does not reduce these history reads.
   */
  readonly streamNativeBalance: (
    options: StellarIndexerNativeBalanceOptions
  ) => Stream.Stream<StellarNativeBalance, StellarRpcError | Schema.SchemaError>
}>()("@effect-blockchain/stellar/StellarIndexer") {}

/**
 * The default `poll` spacing of {@link StellarIndexer.Service.streamEvents}: 10 seconds.
 *
 * @since 0.1.0
 * @category constants
 */
export const DEFAULT_POLL_INTERVAL: Duration.Duration = Confirmations.DEFAULT_POLL_INTERVAL

const MAX_CONTRACT_IDS = 5

const byId = Order.mapInput(Order.String, (event: StellarContractEvent) => event.id)

const byPosition = Order.combine(
  Order.mapInput(Order.BigInt, (movement: StellarNativeMovement) => movement.block),
  Order.mapInput(Order.Number, (movement: StellarNativeMovement) => movement.transactionIndex)
)

// a balance that holds from the ledger it was read at until `until`
interface KnownBalance {
  readonly balance: bigint
  readonly until: bigint
}

// a balance that holds from the ledger `since` until `until`
interface KnownSince extends KnownBalance {
  readonly since: bigint
}

// the next sample, the confirmed head last read, and the balance read at the previous sample
interface BalancePosition {
  readonly block: bigint
  readonly head: bigint
  readonly known: Option.Option<KnownBalance>
}

// the confirmed ledgers [next, head] not indexed yet, empty once the stream reaches the head it last read
interface StreamPosition {
  readonly next: bigint
  readonly head: bigint
}

const LayerOptions = Schema.Struct({
  confirmations: Schema.optional(Options.NonNegativeInt),
  maxBlockRange: Schema.optional(Options.PositiveInt),
  limit: Schema.optional(Options.PositiveInt.check(Schema.isLessThanOrEqualTo(10000)))
})

const NativeBalanceOptions = Schema.Struct({ step: Options.PositiveInt })

/**
 * Builds a {@link StellarIndexer} over the provided {@link StellarRpc}.
 *
 * - `confirmations`: ledgers kept behind the latest one, default `StellarNetwork.defaultConfirmations` of the
 *   RPC's network.
 * - `maxBlockRange`: ledgers per range, a positive integer, default {@link DEFAULT_MAX_BLOCK_RANGE}.
 * - `limit`: `getEvents` page size, a positive integer, default 1000, at most 10000.
 *
 * Fails with a `Config.ConfigError` naming the option when an option is out of its range.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: {
  readonly confirmations?: number | undefined
  readonly maxBlockRange?: number | undefined
  readonly limit?: number | undefined
} = {}): Layer.Layer<StellarIndexer, Config.ConfigError, StellarRpc> =>
  Layer.effect(
    StellarIndexer,
    Effect.gen(function*() {
      yield* Options.validateLayer(LayerOptions, options)
      const rpc = yield* StellarRpc
      const maxBlockRange = options.maxBlockRange ?? DEFAULT_MAX_BLOCK_RANGE
      const range = BigInt(maxBlockRange)
      const pageSize = BigInt(LEDGERS_PAGE_SIZE)
      const { limit } = options

      const confirmations = options.confirmations ?? StellarNetwork.defaultConfirmations(rpc.network)
      const lastConfirmedBlock = rpc.getLatestLedger.pipe(
        Effect.map((ledger) => Confirmations.lastConfirmedBlock(ledger.sequence, confirmations)),
        Effect.withSpan("StellarIndexer.lastConfirmedBlock")
      )
      // `effect` retried with `retry` while it fails with a transient reason
      const retrying = <A>(
        effect: Effect.Effect<A, StellarRpcError>,
        retry: Schedule.Schedule<unknown, StellarRpcError> | undefined
      ) =>
        retry === undefined
          ? effect
          : Effect.retry(effect, { schedule: retry, while: (error) => JsonRpc.isTransient(error.reason) })

      const fetchEvents = Effect.fn("StellarIndexer.fetchEvents")((
        filter: StellarIndexerFilter,
        options?: { readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined }
      ) => {
        const { includeFailed = false, topics = [], ...query } = filter
        if (query.fromBlock > query.toBlock) return Effect.succeed([])
        const topicGroups = Arr.chunksOf(topics, MAX_FILTERS * MAX_TOPICS)
        const groups = Arr.flatMap(
          Arr.chunksOf(query.contractIds, MAX_CONTRACT_IDS),
          (contractIds) =>
            topicGroups.length === 0 ? [{ contractIds }] : topicGroups.map((topics) => ({ contractIds, topics }))
        )
        const starts = Arr.makeBy(
          Number((query.toBlock - query.fromBlock) / range) + 1,
          (i) => query.fromBlock + BigInt(i) * range
        )
        return Effect.forEach(starts, (fromBlock) => {
          const toBlock = BigInt_.min(fromBlock + range - BigInt(1), query.toBlock)
          return Effect.forEach(groups, (each) => {
            const group = { ...each, fromBlock, toBlock, limit }
            // a cursor page has no fallback: when it fails, the group restarts once from its first page
            return Stream.paginate(
              Option.none<StellarEventsCursor>(),
              (cursor) =>
                retrying(rpc.getEvents({ ...group, cursor: Option.getOrUndefined(cursor) }), options?.retry).pipe(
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
          }).pipe(Effect.map((found) =>
            // an event matching the topic patterns of several groups comes once per group
            groups.length > 1
              ? Arr.dedupeAdjacentWith(Arr.sort(Arr.flatten(found), byId), (a, b) => a.id === b.id)
              : Arr.flatten(found)
          ))
        }).pipe(
          Effect.map((ranges) => Arr.flatten(ranges).filter((event) => includeFailed || event.inSuccessfulContractCall))
        )
      })

      // one `getLedgers` page: from the archive endpoints only with `archive`, else from the regular ones and, once
      // one of them fails `Pruned`, from the archive ones; with no archive endpoint, the regular error stands. The
      // fallback reports a transient reason over `Pruned`, so `Pruned` is looked for in every endpoint's error.
      const ledgersPage = (startLedger: bigint, limit: number, archive: boolean) =>
        archive
          ? rpc.getLedgers({ startLedger, limit, archive })
          : rpc.getLedgers({ startLedger, limit }).pipe(Effect.catchIf(
            (error) =>
              JsonRpc.errorsOf(error).some((each) => each instanceof StellarRpcError && each.reason._tag === "Pruned"),
            (pruned) =>
              rpc.getLedgers({ startLedger, limit, archive: true }).pipe(Effect.catchIf(
                (error) => error.reason._tag === "Rejected" && error.endpoint === "archive",
                () => Effect.fail(pruned)
              ))
          ))

      // what `read` finds in each of the ledgers [from, to], in chain order, a page at a time
      const readLedgers = <A>(
        from: bigint,
        to: bigint,
        read: (ledger: StellarLedger) => ReadonlyArray<A>,
        archive = false
      ) =>
        Stream.paginate(from, (start) =>
          ledgersPage(start, Number(BigInt_.min(pageSize, to - start + BigInt(1))), archive).pipe(
            Effect.map(({ ledgers }) => {
              const next = start + BigInt(ledgers.length)
              return [ledgers.flatMap(read), next <= to ? Option.some(next) : Option.none()] as const
            })
          ))

      // the changes of `address` in the ledgers [from, to], in chain order
      const changes = (address: StellarAccountAddress, from: bigint, to: bigint) => {
        const read = (ledger: StellarLedger) =>
          Option.toArray(
            Option.map(accountChange(ledger.metadataXdr, address), (change) => ({ ...change, ledger: ledger.sequence }))
          )
        return readLedgers(from, to, read)
      }

      // the account entry of `address` at the head, from an endpoint that has reached `block`; a malformed entry is a defect
      const account = (address: StellarAccountAddress, block: bigint) => {
        const key = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() })
        ).toXdr("base64")
        return Effect.map(rpc.getLedgerEntries({ keys: [key], minLedger: block }), ({ entries, latestLedger }) => {
          const entry = entries[0]
          if (entry === undefined) {
            return { account: undefined, latestLedger }
          }
          const data = accountEntry(entry.xdr)
          if (StrKey.encodeEd25519PublicKey(data.accountId.ed25519.toBytes()) !== address) {
            throw new Error(`getLedgerEntries returned another account than ${address}`)
          }
          return { account: { balance: data.balance, lastModifiedLedger: entry.lastModifiedLedger }, latestLedger }
        })
      }

      // the balance at each of `blocks`, and the one known at the lowest, from the account entry at the head and back
      // through each ledger that changed the account after the lowest block: the account's first change in such a
      // ledger is its state before it, which names the ledger of the previous change, or its creation
      const balancesAt = (
        address: StellarAccountAddress,
        blocks: Arr.NonEmptyReadonlyArray<bigint>,
        retry: Schedule.Schedule<unknown, StellarRpcError> | undefined,
        archive: boolean
      ): Effect.Effect<
        { readonly balances: Arr.NonEmptyArray<bigint>; readonly known: KnownBalance },
        StellarRpcError
      > => {
        const lowest = Arr.min(blocks, BigInt_.Order)
        // `later` holds the balances read so far, latest first, and `known` holds from `ledger` on
        const hop = (
          later: ReadonlyArray<KnownSince>,
          known: KnownBalance,
          ledger: bigint
        ): Effect.Effect<Arr.NonEmptyReadonlyArray<KnownSince>, StellarRpcError> =>
          ledger <= lowest ? Effect.succeed(Arr.append(later, { ...known, since: ledger })) : Effect.flatMap(
            retrying(ledgersPage(ledger, 1, archive), retry),
            ({ cursor, ledgers }) => {
              const invalid = (message: string) =>
                Effect.fail(
                  new StellarRpcError({
                    reason: new JsonRpc.InvalidResponse(),
                    method: "getLedgers",
                    endpoint: cursor.endpoint,
                    cause: new Error(message)
                  })
                )
              const read = ledgers[0]
              const before = read?.sequence === ledger ? accountBefore(read.metadataXdr, address) : Option.none()
              if (Option.isNone(before)) {
                return invalid(`ledger ${ledger} does not change ${address}`)
              }
              const until = ledger - BigInt(1)
              const steps = Arr.append(later, { ...known, since: ledger })
              if (before.value.created) {
                return Effect.succeed(Arr.append(steps, { balance: BigInt(0), until, since: lowest }))
              }
              if (before.value.lastModifiedLedger >= ledger) {
                return invalid(`ledger ${ledger} names ${before.value.lastModifiedLedger} as the previous change`)
              }
              return hop(steps, { balance: before.value.balance, until }, before.value.lastModifiedLedger)
            }
          )
        return Effect.flatMap(
          // an endpoint behind the highest block would miss its changes after the endpoint's head
          retrying(account(address, Arr.max(blocks, BigInt_.Order)), retry),
          ({ account, latestLedger }) =>
            account === undefined
              ? Effect.succeed(Arr.of({ balance: BigInt(0), until: latestLedger, since: lowest }))
              : hop([], { balance: account.balance, until: latestLedger }, account.lastModifiedLedger)
        ).pipe(Effect.map((steps) => {
          const known = Arr.lastNonEmpty(steps)
          // the last step starts at or below `lowest`, so it covers every block the later ones do not
          const balances = Arr.map(blocks, (block) =>
            (steps.find((step) =>
              step.since <= block
            ) ?? known).balance)
          return { balances, known }
        }))
      }

      // the balance at `block` from the one known at an earlier sample
      const advance = (
        address: StellarAccountAddress,
        block: bigint,
        known: KnownBalance
      ): Effect.Effect<KnownBalance, StellarRpcError> =>
        block <= known.until ? Effect.succeed(known) : Effect.flatMap(
          account(address, block),
          ({ account, latestLedger }) =>
            account !== undefined && account.lastModifiedLedger <= block
              ? Effect.succeed({ balance: account.balance, until: latestLedger })
              : Stream.runLast(changes(address, known.until + BigInt(1), block)).pipe(Effect.map((last) => ({
                balance: Option.match(last, {
                  onNone: () => known.balance,
                  onSome: (change) => change.after
                }),
                until: block
              })))
        )

      const fetchNativeBalances = Effect.fn("StellarIndexer.fetchNativeBalances")((
        { address, archive = false, blocks, retry }: {
          readonly address: StellarAccountAddress
          readonly blocks: ReadonlyArray<bigint>
          readonly archive?: boolean | undefined
          readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined
        }
      ): Effect.Effect<ReadonlyArray<bigint>, StellarRpcError> =>
        Arr.isReadonlyArrayNonEmpty(blocks)
          ? Effect.map(balancesAt(address, blocks, retry, archive), ({ balances }) => balances)
          : Effect.succeed([])
      )

      const nativeContract = StellarContractAddress.make(
        Asset.native().contractId(StellarNetwork.toPassphrase(rpc.network))
      )

      // the movement of the transaction of `events`, with the status and the position `getTransaction` gives it
      const movementOf = (
        address: StellarAccountAddress,
        events: Arr.NonEmptyReadonlyArray<StellarContractEvent>,
        retry: Schedule.Schedule<unknown, StellarRpcError> | undefined
      ) => {
        const { blockNumber: block, transactionHash } = events[0]
        // a transaction missing on an endpoint behind its ledger is retried like a failed request
        const transaction = Effect.flatMap(rpc.getTransaction({ hash: transactionHash }), (transaction) => {
          if (transaction.status !== "NOT_FOUND") return Effect.succeed(transaction)
          const { endpoint, latestLedger, oldestLedger } = transaction
          return Effect.fail(
            new StellarRpcError({
              reason: block < oldestLedger
                ? new JsonRpc.Pruned()
                : block > latestLedger
                ? new JsonRpc.Lagging({ head: latestLedger, toBlock: block })
                : new JsonRpc.InvalidResponse(),
              method: "getTransaction",
              endpoint,
              cause: new Error(
                `transaction ${transactionHash} of ledger ${block} not found in [${oldestLedger}, ${latestLedger}]`
              )
            })
          )
        })
        return Effect.flatMap(retrying(transaction, retry), ({ applicationOrder, createdAt, status }) =>
          Effect.try({
            try: () =>
              NativeMovements.movementOf(
                address,
                {
                  transactionHash,
                  block,
                  blockTimestamp: BigInt(createdAt),
                  transactionIndex: applicationOrder,
                  failed: status === "FAILED"
                },
                events
              ),
            // an event does not name the endpoint that returned it
            catch: (cause) =>
              new StellarRpcError({
                reason: new JsonRpc.InvalidResponse(),
                method: "getEvents",
                endpoint: "unknown",
                cause
              })
          }))
      }

      const fetchNativeMovements = Effect.fn("StellarIndexer.fetchNativeMovements")(
        function*({ address, fromBlock, retry, toBlock }: {
          readonly address: StellarAccountAddress
          readonly fromBlock: bigint
          readonly toBlock: bigint
          readonly retry?: Schedule.Schedule<unknown, StellarRpcError> | undefined
        }) {
          if (fromBlock > toBlock) return []
          const ranges = Arr.makeBy(Number((toBlock - fromBlock) / range) + 1, (i) => {
            const start = fromBlock + BigInt(i) * range
            return { fromBlock: start, toBlock: BigInt_.min(start + range - BigInt(1), toBlock) }
          })
          const balances = yield* fetchNativeBalances({
            address,
            blocks: [fromBlock - BigInt(1), ...ranges.map((each) => each.toBlock)],
            retry
          })
          const topics = NativeMovements.topicsOf(address)
          const movements = yield* Effect.forEach(ranges, (each, index) =>
            Effect.gen(function*() {
              const events = yield* fetchEvents(
                { contractIds: [nativeContract], topics, ...each, includeFailed: true },
                { retry }
              )
              const read = yield* Effect.forEach(
                Object.values(Arr.groupBy(events, (event) => event.transactionHash)),
                (events) => movementOf(address, events, retry)
              )
              // a `fee` event takes a sentinel index instead of its transaction's, so the events do not give the order
              const movements = Arr.sort(read, byPosition)
              const expected = balances[index + 1] - balances[index]
              const actual = movements.reduce(
                (total, movement) => total + movement.valueIn - movement.valueOut - movement.fee,
                BigInt(0)
              )
              return expected === actual
                ? movements
                : yield* new StellarNativeMovementsMismatch({ address, ...each, expected, actual })
            }))
          return Arr.flatten(movements)
        }
      )

      return StellarIndexer.of({
        lastConfirmedBlock,
        fetchEvents,
        fetchArchivedEvents: Effect.fn("StellarIndexer.fetchArchivedEvents")(
          ({ concurrency = 1, filter, fromBlock, retry, toBlock }) => {
            if (fromBlock > toBlock) return Effect.succeed({ fromBlock, toBlock, events: [] })
            const pages = Number((toBlock - fromBlock) / pageSize) + 1
            const read = (ledger: StellarLedger) =>
              ledgerEvents(ledger, filter.contractIds, filter.includeFailed).filter((event) =>
                matchesTopics(filter.topics, event.topics)
              )
            return Effect.forEach(
              Arr.makeBy(pages, (i) => fromBlock + BigInt(i) * pageSize),
              (start) =>
                retrying(
                  Stream.runCollect(readLedgers(start, BigInt_.min(start + pageSize - BigInt(1), toBlock), read, true)),
                  retry
                ),
              { concurrency }
            ).pipe(Effect.map((pages) => ({ fromBlock, toBlock, events: Arr.flatten(pages) })))
          }
        ),
        fetchNativeBalance: Effect.fn("StellarIndexer.fetchNativeBalance")((
          { address, archive = false, block, retry }
        ) => Effect.map(balancesAt(address, [block], retry, archive), ({ balances }) => balances[0])),
        fetchNativeBalances,
        fetchNativeMovements,
        streamNativeBalance: (options) =>
          Stream.unwrap(Effect.map(Options.validate(NativeBalanceOptions, options), (
            { address, archive = false, fromBlock, poll = Schedule.spaced(DEFAULT_POLL_INTERVAL), retry, step, toBlock }
          ) => {
            if (toBlock !== undefined && fromBlock > toBlock) return Stream.empty
            const stride = BigInt(step)
            const sample = (
              { block, head, known }: BalancePosition
            ): Effect.Effect<
              readonly [ReadonlyArray<StellarNativeBalance>, Option.Option<BalancePosition>],
              StellarRpcError
            > =>
              (block <= head
                ? Effect.succeed(head)
                : lastConfirmedBlock.pipe(Effect.repeat({ schedule: poll, until: (confirmed) => confirmed >= block })))
                .pipe(Effect.flatMap((confirmed) =>
                  Option.match(known, {
                    // the whole sample is retried below
                    onNone: () => Effect.map(balancesAt(address, [block], undefined, archive), ({ known }) => known),
                    onSome: (known) => advance(address, block, known)
                  }).pipe(Effect.map((next) => [
                    [{ block, balance: next.balance }],
                    toBlock !== undefined && block + stride > toBlock
                      ? Option.none()
                      : Option.some({ block: block + stride, head: confirmed, known: Option.some(next) })
                  ]))
                ))
            return Stream.paginate(
              // a head below `fromBlock`: the first sample reads it
              { block: fromBlock, head: fromBlock - BigInt(1), known: Option.none() },
              (position: BalancePosition) => retrying(sample(position), retry)
            )
          })),
        streamEvents: ({ filter, fromBlock, poll = Schedule.spaced(DEFAULT_POLL_INTERVAL), retry, toBlock }) => {
          if (toBlock !== undefined && fromBlock > toBlock) return Stream.empty
          // the head last read is reused while it covers `next` (the confirmed head only moves forward), else polled
          const step = (
            { head, next }: StreamPosition
          ): Effect.Effect<
            readonly [ReadonlyArray<StellarIndexerBatch>, Option.Option<StreamPosition>],
            StellarRpcError
          > =>
            (next <= head
              ? Effect.succeed(head)
              : lastConfirmedBlock.pipe(Effect.repeat({ schedule: poll, until: (confirmed) => confirmed >= next })))
              .pipe(Effect.flatMap((confirmed) => {
                const cap = toBlock === undefined ? confirmed : BigInt_.min(confirmed, toBlock)
                if (next > cap) return Effect.succeed([[], Option.none()])
                const end = BigInt_.min(next + range - BigInt(1), cap)
                return fetchEvents({ ...filter, fromBlock: next, toBlock: end }).pipe(Effect.map((events) => [
                  [{ fromBlock: next, toBlock: end, events }],
                  end === toBlock ? Option.none() : Option.some({ next: end + BigInt(1), head: confirmed })
                ]))
              }))
          return Stream.paginate(
            // a head below `fromBlock`: the first step reads it
            { next: fromBlock, head: fromBlock - BigInt(1) },
            (remaining) => retrying(step(remaining), retry)
          )
        }
      })
    })
  )

/**
 * Builds an {@link StellarIndexer} like {@link layer}, reading the options from `Config`.
 *
 * @example
 * ```ts
 * import * as StellarIndexer from "@effect-blockchain/stellar/StellarIndexer"
 * import * as Config from "effect/Config"
 *
 * const IndexerLive = StellarIndexer.layerConfig({ confirmations: Config.Int("STELLAR_CONFIRMATIONS") })
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<NonNullable<Parameters<typeof layer>[0]>>
): Layer.Layer<StellarIndexer, Config.ConfigError, StellarRpc> =>
  Layer.unwrap(Effect.map(Config.unwrap(options), layer))
