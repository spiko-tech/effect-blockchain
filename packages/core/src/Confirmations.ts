/**
 * The confirmation rules shared by the `@effect-blockchain` chain packages: the last confirmed block under a head, the
 * wait for a transaction to reach a final status, and the indexer streams that follow the confirmed head (see
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams)). Its shape
 * types (status, relayer, native movement) are the ones every chain satisfies, with the chain's hash, payload and
 * failure reason as type parameters. It also holds the relayer and indexer metrics, recorded with `effect/Metric` as
 * the RPC metrics of {@link JsonRpc}.
 *
 * @since 0.2.0
 */
import * as BigInt_ from "effect/BigInt"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { dual } from "effect/Function"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as JsonRpc from "./JsonRpc.ts"
import * as Options from "./Options.ts"

/**
 * The default interval between two reads of the head or of a transaction status: 10 seconds.
 *
 * @since 0.2.0
 * @category constants
 */
export const DEFAULT_POLL_INTERVAL: Duration.Duration = Duration.seconds(10)

/**
 * `head` minus `confirmations`, never below 0.
 *
 * @since 0.2.0
 * @category confirmations
 */
export const lastConfirmedBlock = (head: bigint, confirmations: number): bigint =>
  BigInt_.max(head - BigInt(confirmations), BigInt(0))

/**
 * Reads `fetch` on `poll` (`Schedule.spaced(DEFAULT_POLL_INTERVAL)` by default) until `isFinal` holds, and returns
 * that status. A read failing with a transient reason ({@link JsonRpc.isTransient}) is read again on `poll`, any
 * other error fails the wait. A `poll` that ends first returns the last read, a status or a transient error.
 *
 * @since 0.2.0
 * @category confirmations
 */
export const awaitConfirmation = <A, E extends { readonly reason: JsonRpc.Reason }, R>(options: {
  readonly fetch: Effect.Effect<A, E, R>
  readonly isFinal: (status: A) => boolean
  readonly poll?: Schedule.Schedule<unknown> | undefined
}): Effect.Effect<A, E, R> =>
  options.fetch.pipe(
    Effect.result,
    Effect.flatMap((read) =>
      Result.isFailure(read) && !JsonRpc.isTransient(read.failure.reason)
        ? Effect.fail(read.failure)
        : Effect.succeed(read)
    ),
    Effect.repeat({
      schedule: options.poll ?? Schedule.spaced(DEFAULT_POLL_INTERVAL),
      until: (read) => Result.isSuccess(read) && options.isFinal(read.success)
    }),
    Effect.flatMap(Effect.fromResult)
  )

/**
 * Where a transaction stands, by `_tag`: see the status table in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#transaction-status). `block`
 * is the block holding it and `reason` why it failed, in the chain's own type. A chain whose transactions carry no
 * expiry never returns `Expired`, so its status satisfies this union with that member left out.
 *
 * @example
 * import type * as Confirmations from "@effect-blockchain/core/Confirmations"
 *
 * const describe = (status: Confirmations.TransactionStatus<string>): string =>
 *   status._tag === "Failed" ? `failed in ${status.block}: ${status.reason}` : status._tag
 *
 * @since 0.4.0
 * @category models
 */
export type TransactionStatus<Reason = unknown> =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "Included"; readonly block: bigint }
  | { readonly _tag: "Confirmed"; readonly block: bigint }
  | { readonly _tag: "Failed"; readonly block: bigint; readonly reason: Reason }
  | { readonly _tag: "Expired" }
  | { readonly _tag: "NotFound" }

/**
 * Whether `status` is final: `Confirmed`, `Failed` or `Expired`. It is the `isFinal` of {@link awaitConfirmation} in
 * every chain relayer.
 *
 * @example
 * import * as Confirmations from "@effect-blockchain/core/Confirmations"
 *
 * Confirmations.isFinal({ _tag: "Confirmed", block: BigInt(12) }) // true
 * Confirmations.isFinal({ _tag: "NotFound" }) // false
 *
 * @since 0.4.0
 * @category confirmations
 */
export const isFinal = (status: TransactionStatus): boolean =>
  status._tag === "Confirmed" || status._tag === "Failed" || status._tag === "Expired"

/**
 * A transaction signed by a chain relayer: `hash` is its transaction hash and `signed` the payload `broadcast` takes.
 * A chain adds the fields its status lookup needs, such as a nonce or an expiry.
 *
 * @example
 * import type * as Confirmations from "@effect-blockchain/core/Confirmations"
 *
 * const hashOf = <Hash>(transaction: Confirmations.SignedTransaction<Hash, unknown>): Hash => transaction.hash
 *
 * @since 0.4.0
 * @category models
 */
export interface SignedTransaction<Hash, Signed> {
  readonly hash: Hash
  readonly signed: Signed
}

/**
 * The part of a `<Chain>Relayer` service that every chain shares: `broadcast` sends a signed payload and returns its
 * hash, `fetchTransactionStatus` reads one status and `awaitConfirmation` reads it until it is final. `sign` is left
 * out, as its input differs on every chain. A chain lookup that takes more than `hash`, such as an expiry, takes it
 * as an optional field.
 *
 * @example
 * import type * as Confirmations from "@effect-blockchain/core/Confirmations"
 * import * as Effect from "effect/Effect"
 *
 * const send = <Hash, Signed, Reason, E>(
 *   relayer: Confirmations.Relayer<Hash, Signed, Reason, E>,
 *   transaction: Confirmations.SignedTransaction<Hash, Signed>
 * ) =>
 *   relayer.broadcast({ signed: transaction.signed }).pipe(
 *     Effect.andThen((hash) => relayer.awaitConfirmation({ hash }))
 *   )
 *
 * @since 0.4.0
 * @category models
 */
export interface Relayer<Hash, Signed, Reason = unknown, E = unknown> {
  readonly broadcast: (options: { readonly signed: Signed }) => Effect.Effect<Hash, E>
  readonly fetchTransactionStatus: (options: { readonly hash: Hash }) => Effect.Effect<TransactionStatus<Reason>, E>
  readonly awaitConfirmation: (options: {
    readonly hash: Hash
    readonly poll?: Schedule.Schedule<unknown> | undefined
  }) => Effect.Effect<TransactionStatus<Reason>, E>
}

/**
 * What one transaction moved of the native coin of an address, in the chain's smallest unit: `valueIn` and
 * `valueOut` are the sums of its `transfers` to and from the address, and `fee` what the address paid for the
 * transaction, 0 when another account paid. A `failed` transaction only pays its fee.
 *
 * @example
 * import type * as Confirmations from "@effect-blockchain/core/Confirmations"
 *
 * const feesPaid = (movements: ReadonlyArray<Confirmations.NativeMovement<string, unknown>>): bigint =>
 *   movements.reduce((total, movement) => total + movement.fee, BigInt(0))
 *
 * @since 0.4.0
 * @category models
 */
export interface NativeMovement<Hash, Transfer> {
  readonly transactionHash: Hash
  readonly block: bigint
  readonly valueIn: bigint
  readonly valueOut: bigint
  readonly fee: bigint
  readonly failed: boolean
  readonly transfers: ReadonlyArray<Transfer>
}

/**
 * The sum of `valueIn - valueOut - fee` over `movements`: what they changed in the balance of their address. The
 * native movements of a range add up to the balance change over that range.
 *
 * @example
 * import * as Confirmations from "@effect-blockchain/core/Confirmations"
 *
 * Confirmations.netOf([
 *   { valueIn: BigInt(10), valueOut: BigInt(0), fee: BigInt(0) },
 *   { valueIn: BigInt(0), valueOut: BigInt(3), fee: BigInt(1) }
 * ]) // BigInt(6)
 *
 * @since 0.4.0
 * @category confirmations
 */
export const netOf = (
  movements: ReadonlyArray<Pick<NativeMovement<unknown, unknown>, "valueIn" | "valueOut" | "fee">>
): bigint => movements.reduce((total, movement) => total + movement.valueIn - movement.valueOut - movement.fee, zero)

const zero = BigInt(0)

/**
 * Retries `effect` on `retry` while it fails with a transient reason ({@link JsonRpc.isTransient}). Any other error
 * fails at once, and an undefined `retry` runs `effect` once.
 *
 * @example
 * ```ts
 * import * as Confirmations from "@effect-blockchain/core/Confirmations"
 * import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
 * import * as Effect from "effect/Effect"
 * import * as Schedule from "effect/Schedule"
 * import * as Schema from "effect/Schema"
 *
 * class ChainRpcError extends Schema.TaggedError<ChainRpcError>()("ChainRpcError", { reason: JsonRpc.Reason }) {}
 *
 * declare const getBalance: Effect.Effect<bigint, ChainRpcError>
 *
 * const balance = getBalance.pipe(Confirmations.retryTransient(Schedule.recurs(3)))
 * ```
 *
 * @since 0.4.0
 * @category retries
 */
export const retryTransient: {
  <E0 extends { readonly reason: JsonRpc.Reason }>(
    retry: Schedule.Schedule<unknown, E0> | undefined
  ): <A, E extends E0, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E extends { readonly reason: JsonRpc.Reason }, R>(
    effect: Effect.Effect<A, E, R>,
    retry: Schedule.Schedule<unknown, E> | undefined
  ): Effect.Effect<A, E, R>
} = dual(2, <A, E extends { readonly reason: JsonRpc.Reason }, R>(
  effect: Effect.Effect<A, E, R>,
  retry: Schedule.Schedule<unknown, E> | undefined
): Effect.Effect<A, E, R> =>
  retry === undefined
    ? effect
    : Effect.retry(effect, { schedule: retry, while: (error) => JsonRpc.isTransient(error.reason) }))

/**
 * An inclusive block range `[fromBlock, toBlock]`, the range of every indexer batch.
 *
 * @example
 * import type * as Confirmations from "@effect-blockchain/core/Confirmations"
 *
 * const resumeFrom = (batch: Confirmations.BlockRange): bigint => batch.toBlock + BigInt(1)
 *
 * @since 0.4.0
 * @category models
 */
export interface BlockRange {
  readonly fromBlock: bigint
  readonly toBlock: bigint
}

/**
 * The options shared by {@link followConfirmed} and {@link sampleConfirmed}. `poll` defaults to
 * `Schedule.spaced(DEFAULT_POLL_INTERVAL)` and `retry` is off by default.
 *
 * @since 0.4.0
 * @category models
 */
export interface FollowOptions<E, R = never> {
  /** The confirmed head, read when the stream catches up with the head it last read. */
  readonly lastConfirmedBlock: Effect.Effect<bigint, E, R>
  readonly fromBlock: bigint
  readonly toBlock?: bigint | undefined
  readonly poll?: Schedule.Schedule<unknown> | undefined
  readonly retry?: Schedule.Schedule<unknown, E> | undefined
}

// the confirmed blocks [next, head] not read yet, empty once the stream reaches the head it last read
interface Position {
  readonly next: bigint
  readonly head: bigint
}

// the head last read when it covers `next` and `reuse` holds (the confirmed head only moves forward), else the head
// read on `poll` until it reaches `next` or `poll` ends
const confirmedHead = <E, R>(
  lastConfirmedBlock: Effect.Effect<bigint, E, R>,
  poll: Schedule.Schedule<unknown> | undefined,
  { head, next }: Position,
  reuse: boolean
): Effect.Effect<bigint, E, R> =>
  reuse && next <= head
    ? Effect.succeed(head)
    : lastConfirmedBlock.pipe(
      Effect.repeat({
        schedule: poll ?? Schedule.spaced(DEFAULT_POLL_INTERVAL),
        until: (confirmed) => confirmed >= next
      })
    )

/**
 * Streams `step` over the confirmed blocks from `fromBlock` on, in ranges of at most `size` blocks (a positive safe
 * integer), and follows the confirmed head with the rules of
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 * A step reads the head again only once the stream has caught up with the head it last read, and `retry` retries the
 * head read and the step together, at the same range. The stream fails with a `Schema.SchemaError` when `size` is not
 * a positive safe integer.
 *
 * @example
 * ```ts
 * import * as Confirmations from "@effect-blockchain/core/Confirmations"
 * import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
 * import * as Effect from "effect/Effect"
 * import * as Schedule from "effect/Schedule"
 * import * as Schema from "effect/Schema"
 * import * as Stream from "effect/Stream"
 *
 * class ChainRpcError extends Schema.TaggedError<ChainRpcError>()("ChainRpcError", { reason: JsonRpc.Reason }) {}
 *
 * declare const lastConfirmedBlock: Effect.Effect<bigint, ChainRpcError>
 * declare const getLogs: (range: Confirmations.BlockRange) => Effect.Effect<ReadonlyArray<string>, ChainRpcError>
 *
 * // the logs of the confirmed blocks from 100 on, 1000 blocks at a time, until the stream reaches the head
 * const batches = Confirmations.followConfirmed({
 *   lastConfirmedBlock,
 *   fromBlock: BigInt(100),
 *   size: 1000,
 *   poll: Schedule.recurs(0),
 *   step: (range) => Effect.map(getLogs(range), (logs) => ({ ...range, logs }))
 * })
 *
 * const program = Stream.runForEach(batches, (batch) => Effect.log(batch.toBlock))
 * ```
 *
 * @since 0.4.0
 * @category streams
 */
export const followConfirmed = <A, E extends { readonly reason: JsonRpc.Reason }, R>(
  options: FollowOptions<E, R> & {
    readonly size: number
    readonly step: (range: BlockRange) => Effect.Effect<A, E, R>
  }
): Stream.Stream<A, E | Schema.SchemaError, R> =>
  Stream.unwrap(Effect.map(Options.validate(SizeOptions, options), followValid))

const SizeOptions = Schema.Struct({ size: Options.PositiveInt })

const followValid = <A, E extends { readonly reason: JsonRpc.Reason }, R>(
  options: FollowOptions<E, R> & {
    readonly size: number
    readonly step: (range: BlockRange) => Effect.Effect<A, E, R>
  }
): Stream.Stream<A, E, R> => {
  const { fromBlock, toBlock } = options
  if (toBlock !== undefined && fromBlock > toBlock) return Stream.empty
  const size = BigInt(options.size)
  return Stream.paginate(
    // a head below `fromBlock`: the first step reads it
    { next: fromBlock, head: fromBlock - BigInt(1) } satisfies Position as Position,
    (position) =>
      confirmedHead(options.lastConfirmedBlock, options.poll, position, true).pipe(
        Effect.flatMap((head): Effect.Effect<readonly [ReadonlyArray<A>, Option.Option<Position>], E, R> => {
          const { next } = position
          const cap = toBlock === undefined ? head : BigInt_.min(head, toBlock)
          if (next > cap) return Effect.succeed([[], Option.none()])
          const end = BigInt_.min(next + size - BigInt(1), cap)
          return Effect.map(options.step({ fromBlock: next, toBlock: end }), (a) => [
            [a],
            end === toBlock ? Option.none() : Option.some({ next: end + BigInt(1), head })
          ])
        }),
        retryTransient(options.retry)
      )
  )
}

/**
 * A sample of {@link sampleConfirmed}: the block to read, the confirmed head last read (at least `block`), and the
 * previous sample, none for the first one.
 *
 * @since 0.4.0
 * @category models
 */
export interface SamplePosition<A> {
  readonly block: bigint
  readonly head: bigint
  readonly previous: Option.Option<A>
}

/**
 * Streams `sample` at the confirmed blocks `fromBlock`, `fromBlock + step`, ... (`step` a positive safe integer), and
 * follows the confirmed head with the rules of
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams).
 * A sample reads the head again only once the stream has caught up with the head it last read, or before every sample
 * when `reuseHead` is `false`. `retry` retries the head read and the sample together, at the same block. The stream
 * fails with a `Schema.SchemaError` when `step` is not a positive safe integer.
 *
 * @example
 * ```ts
 * import * as Confirmations from "@effect-blockchain/core/Confirmations"
 * import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 * import * as Stream from "effect/Stream"
 *
 * class ChainRpcError extends Schema.TaggedError<ChainRpcError>()("ChainRpcError", { reason: JsonRpc.Reason }) {}
 *
 * declare const lastConfirmedBlock: Effect.Effect<bigint, ChainRpcError>
 * declare const getBalance: (block: bigint) => Effect.Effect<bigint, ChainRpcError>
 *
 * // the balance every 100 blocks from block 0 to block 1000, waiting for each block to be confirmed
 * const samples = Confirmations.sampleConfirmed({
 *   lastConfirmedBlock,
 *   fromBlock: BigInt(0),
 *   toBlock: BigInt(1000),
 *   step: 100,
 *   sample: ({ block }) => Effect.map(getBalance(block), (balance) => ({ block, balance }))
 * })
 *
 * const program = Stream.runCollect(samples)
 * ```
 *
 * @since 0.4.0
 * @category streams
 */
export const sampleConfirmed = <A, E extends { readonly reason: JsonRpc.Reason }, R>(
  options: FollowOptions<E, R> & {
    readonly step: number
    readonly reuseHead?: boolean | undefined
    readonly sample: (position: SamplePosition<A>) => Effect.Effect<A, E, R>
  }
): Stream.Stream<A, E | Schema.SchemaError, R> =>
  Stream.unwrap(Effect.map(Options.validate(StepOptions, options), sampleValid))

const StepOptions = Schema.Struct({ step: Options.PositiveInt })

const sampleValid = <A, E extends { readonly reason: JsonRpc.Reason }, R>(
  options: FollowOptions<E, R> & {
    readonly step: number
    readonly reuseHead?: boolean | undefined
    readonly sample: (position: SamplePosition<A>) => Effect.Effect<A, E, R>
  }
): Stream.Stream<A, E, R> => {
  const { fromBlock, toBlock } = options
  if (toBlock !== undefined && fromBlock > toBlock) return Stream.empty
  const step = BigInt(options.step)
  const reuse = options.reuseHead ?? true
  type Next = Position & { readonly previous: Option.Option<A> }
  return Stream.paginate(
    // a head below `fromBlock`: the first sample reads it
    { next: fromBlock, head: fromBlock - BigInt(1), previous: Option.none() } satisfies Next as Next,
    (position) =>
      confirmedHead(options.lastConfirmedBlock, options.poll, position, reuse).pipe(
        Effect.flatMap((head): Effect.Effect<readonly [ReadonlyArray<A>, Option.Option<Next>], E, R> => {
          const block = position.next
          if (block > head) return Effect.succeed([[], Option.none()])
          const next = block + step
          return Effect.map(options.sample({ block, head, previous: position.previous }), (a) => [
            [a],
            toBlock !== undefined && next > toBlock
              ? Option.none()
              : Option.some({ next, head, previous: Option.some(a) })
          ])
        }),
        retryTransient(options.retry)
      )
  )
}

/**
 * The native balance of an address at the end of `block`, in the chain's smallest unit, emitted by every indexer
 * `streamNativeBalance`.
 *
 * @example
 * import type * as Confirmations from "@effect-blockchain/core/Confirmations"
 *
 * const changed = (previous: Confirmations.NativeBalance, next: Confirmations.NativeBalance): boolean =>
 *   previous.balance !== next.balance
 *
 * @since 0.4.0
 * @category models
 */
export interface NativeBalance {
  readonly block: bigint
  readonly balance: bigint
}

/**
 * `effect_blockchain_relayer_signs_total`: one per transaction a relayer is asked to sign, a fee bump or an account
 * deployment included, by `network` and `outcome`: `success`, or the tag of the error's `reason`, as
 * `SimulationFailed` or `Unavailable`, or the tag of an error without a reason, as a signer error. A call interrupted
 * or ended by a defect is not counted.
 *
 * @since 0.4.0
 * @category metrics
 */
export const signsMetric = Metric.counter("effect_blockchain_relayer_signs_total", {
  description: "Transactions a relayer was asked to sign, by network and outcome",
  incremental: true
})

/**
 * `effect_blockchain_relayer_broadcasts_total`: one per `broadcast` of a relayer, by `network` and `outcome`, read as
 * in {@link signsMetric}: `success`, a broadcast reason as `InvalidNonce`, or an RPC reason as `Unavailable`. A
 * broadcast the node already holds is a `success`.
 *
 * @since 0.4.0
 * @category metrics
 */
export const broadcastsMetric = Metric.counter("effect_blockchain_relayer_broadcasts_total", {
  description: "Broadcasts of a relayer, by network and outcome",
  incremental: true
})

/**
 * `effect_blockchain_indexer_confirmed_block`: the last confirmed block an indexer read, by `network`. It is set by
 * every `lastConfirmedBlock`, the ones of the indexer streams included: subtract the block an application has
 * indexed up to for its lag.
 *
 * @since 0.4.0
 * @category metrics
 */
export const confirmedBlockMetric = Metric.gauge("effect_blockchain_indexer_confirmed_block", {
  description: "Last confirmed block read by an indexer, by network",
  bigint: true
})

/**
 * Counts `effect` in `metric` for `network` when it succeeds or fails, with the `outcome` of {@link signsMetric}.
 *
 * @example
 * ```ts
 * import * as Confirmations from "@effect-blockchain/core/Confirmations"
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 *
 * class ChainSignerError extends Schema.TaggedError<ChainSignerError>()("ChainSignerError", {}) {}
 *
 * declare const sign: Effect.Effect<string, ChainSignerError>
 *
 * // counted with the outcome `success` or `ChainSignerError`
 * const counted = sign.pipe(Confirmations.recordOutcome(Confirmations.signsMetric, "Ethereum"))
 * ```
 *
 * @since 0.4.0
 * @category metrics
 */
export const recordOutcome = (metric: Metric.Counter<number>, network: string) =>
<
  A,
  E extends { readonly _tag: string; readonly reason?: { readonly _tag: string } | undefined },
  R
>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  const record = (outcome: string) => Metric.update(Metric.withAttributes(metric, { network, outcome }), 1)
  return effect.pipe(
    Effect.tap(() => record("success")),
    Effect.tapError((error) => record(error.reason?._tag ?? error._tag))
  )
}

/**
 * Sets {@link confirmedBlockMetric} for `network` to the block `effect` succeeds with.
 *
 * @example
 * ```ts
 * import * as Confirmations from "@effect-blockchain/core/Confirmations"
 * import * as Effect from "effect/Effect"
 *
 * declare const head: Effect.Effect<bigint>
 *
 * const lastConfirmedBlock = head.pipe(
 *   Effect.map((block) => Confirmations.lastConfirmedBlock(block, 12)),
 *   Confirmations.recordConfirmedBlock("Ethereum")
 * )
 * ```
 *
 * @since 0.4.0
 * @category metrics
 */
export const recordConfirmedBlock =
  (network: string) => <E, R>(effect: Effect.Effect<bigint, E, R>): Effect.Effect<bigint, E, R> =>
    Effect.tap(effect, (block) => Metric.update(Metric.withAttributes(confirmedBlockMetric, { network }), block))
