/**
 * The confirmation rules shared by the `@effect-blockchain` chain packages: the last confirmed block under a head, the
 * wait for a transaction to reach a final status, and the indexer streams that follow the confirmed head (see
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#indexer-streams)).
 *
 * @since 0.2.0
 */
import * as BigInt_ from "effect/BigInt"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { dual } from "effect/Function"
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
 * The blocks `fromBlock` to `toBlock`, both included.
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
