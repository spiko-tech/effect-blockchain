/**
 * The shape a chain gives to the submission of one transaction, for a caller that stores each step before the next:
 * prepare, take a sequence, sign an attempt, broadcast it, observe every attempt and replace the ones that do not
 * land. The rules are in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission), and a chain
 * adapter builds its {@link Submission} over its `<Chain>Relayer`.
 *
 * @example
 * ```ts
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import * as Effect from "effect/Effect"
 *
 * // one attempt, without a sequencer: the sequence is the one the chain accepts next
 * const submitOnce = <Payload, Prepared, A extends Submission.Attempt<Hash, unknown>, Hash, Reason, E, R>(
 *   submission: Submission.Submission<Payload, Prepared, A, Hash, Reason, E, R>,
 *   payload: Payload
 * ) =>
 *   Effect.gen(function*() {
 *     const prepared = yield* submission.prepare(payload)
 *     const lane = submission.lane(payload)
 *     const sequence = lane._tag === "None" ? undefined : yield* lane.floor
 *     const attempt = yield* submission.sign({ payload, prepared, sequence, previous: [] })
 *     // store `attempt` here, before the broadcast
 *     yield* submission.broadcast(attempt)
 *     const observation = yield* submission.observe({ payload, attempts: [attempt], sequence })
 *     return Submission.isFinal(observation) ? Submission.landed(observation, [attempt]) : undefined
 *   })
 * ```
 *
 * @since 0.6.0
 */
import type * as Arr from "effect/Array"
import * as BigInt_ from "effect/BigInt"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as Confirmations from "./Confirmations.ts"
import * as Options from "./Options.ts"

/**
 * One signed transaction of a submission: `hash` is its transaction hash and `signed` the bytes `broadcast` sends.
 * A chain adds what its status lookup and its replacement need, such as the nonce, the expiry and the fees it offers.
 * Every `<Chain>SignedTransaction` is one.
 *
 * @example
 * import type * as Submission from "@effect-blockchain/core/Submission"
 *
 * interface NonceAttempt extends Submission.Attempt<string, string> {
 *   readonly nonce: bigint
 *   readonly maxFeePerGas: bigint
 * }
 *
 * @since 0.6.0
 * @category models
 */
export interface Attempt<Hash, Signed> extends Confirmations.SignedTransaction<Hash, Signed> {}

/**
 * What a sequencer allocates before the first `sign` of a submission, by `_tag`: see the lane table in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission). `key` names the
 * sending account on its network and is the same for every submission of that account. `floor` reads the next
 * sequence the chain accepts for it: a `Counter` allocation is the highest of `floor` and the last sequence allocated
 * plus 1, and a `Lease` allocation is `floor`.
 *
 * @example
 * import type * as Submission from "@effect-blockchain/core/Submission"
 *
 * const describe = (lane: Submission.Lane): string => lane._tag === "None" ? "no sequence" : `${lane._tag} ${lane.key}`
 *
 * @since 0.6.0
 * @category models
 */
export type Lane<E = never, R = never> =
  | { readonly _tag: "Counter"; readonly key: string; readonly floor: Effect.Effect<bigint, E, R> }
  | { readonly _tag: "Lease"; readonly key: string; readonly floor: Effect.Effect<bigint, E, R> }
  | { readonly _tag: "None" }

/**
 * Where the attempts of one submission stand together, by `_tag`: see the observation table in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission). `hash` names the
 * attempt that is in `block`, and `reason` is why it failed, in the chain's own type. `SequenceTaken` holds the
 * confirmed `block` its sequence was read as used at, and `usedBy`, the hash of the transaction that used it, on the
 * chains whose adapter finds that transaction.
 *
 * @example
 * import type * as Submission from "@effect-blockchain/core/Submission"
 *
 * const describe = (observation: Submission.Observation<string, string>): string =>
 *   observation._tag === "Failed" ? `${observation.hash} failed: ${observation.reason}` : observation._tag
 *
 * @since 0.6.0
 * @category models
 */
export type Observation<Hash, Reason = unknown> =
  | { readonly _tag: "Pending" }
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Included"; readonly hash: Hash; readonly block: bigint }
  | { readonly _tag: "Confirmed"; readonly hash: Hash; readonly block: bigint }
  | { readonly _tag: "Failed"; readonly hash: Hash; readonly block: bigint; readonly reason: Reason }
  | { readonly _tag: "Expired" }
  | { readonly _tag: "SequenceTaken"; readonly block: bigint; readonly usedBy?: Hash | undefined }

/**
 * The schema of an {@link Observation} over the schemas of the chain's `hash` and failure `reason`, for the
 * `schemas.observation` of a {@link Submission}.
 *
 * @example
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import * as Schema from "effect/Schema"
 *
 * const ChainObservation = Submission.Observation({ hash: Schema.String, reason: Schema.UndefinedOr(Schema.String) })
 *
 * @since 0.6.0
 * @category schemas
 */
export const Observation = <Hash, Reason>(options: {
  readonly hash: Schema.Codec<Hash, unknown>
  readonly reason: Schema.Codec<Reason, unknown>
}): Schema.Codec<Observation<Hash, Reason>, unknown> =>
  Schema.Union([
    Schema.TaggedStruct("Pending", {}),
    Schema.TaggedStruct("NotFound", {}),
    Schema.TaggedStruct("Included", { hash: options.hash, block: Schema.BigInt }),
    Schema.TaggedStruct("Confirmed", { hash: options.hash, block: Schema.BigInt }),
    Schema.TaggedStruct("Failed", { hash: options.hash, block: Schema.BigInt, reason: options.reason }),
    Schema.TaggedStruct("Expired", {}),
    Schema.TaggedStruct("SequenceTaken", { block: Schema.BigInt, usedBy: Schema.optional(options.hash) })
  ])

/**
 * Whether `observation` ends the submission: `Confirmed`, `Failed` or `SequenceTaken`. `Expired` does not, as signing
 * again is then safe.
 *
 * @example
 * import * as Submission from "@effect-blockchain/core/Submission"
 *
 * Submission.isFinal({ _tag: "Confirmed", hash: "0x01", block: BigInt(12) }) // true
 * Submission.isFinal({ _tag: "Expired" }) // false
 *
 * @since 0.6.0
 * @category observations
 */
export const isFinal = (observation: Observation<unknown>): boolean =>
  observation._tag === "Confirmed" || observation._tag === "Failed" || observation._tag === "SequenceTaken"

/**
 * The attempt of `attempts` that `observation` names: the one in a block for `Included`, `Confirmed` and `Failed`,
 * none for the other observations. Hashes are compared with `Equal.equals`.
 *
 * @example
 * import * as Submission from "@effect-blockchain/core/Submission"
 *
 * const attempts = [{ hash: "0x01", signed: "0xaa" }, { hash: "0x02", signed: "0xbb" }]
 *
 * // Option.some({ hash: "0x02", signed: "0xbb" })
 * Submission.landed({ _tag: "Confirmed", hash: "0x02", block: BigInt(12) }, attempts)
 *
 * @since 0.6.0
 * @category observations
 */
export const landed = <Hash, A extends Attempt<Hash, unknown>>(
  observation: Observation<Hash>,
  attempts: ReadonlyArray<A>
): Option.Option<A> =>
  "hash" in observation
    ? Option.fromUndefinedOr(attempts.find((attempt) => Equal.equals(attempt.hash, observation.hash)))
    : Option.none()

/**
 * The status of one attempt, as the `fetchTransactionStatus` of a chain relayer reads it.
 *
 * @since 0.6.0
 * @category models
 */
export interface AttemptStatus<Hash, Reason = unknown> {
  readonly hash: Hash
  readonly status: Confirmations.TransactionStatus<Reason>
}

/**
 * The {@link Observation} of the attempts of one submission from the status of each: the first `Confirmed` attempt,
 * else the first `Failed`, else the first `Included`, else `Pending` when the node knows one, else `Expired` when
 * every attempt is, else `NotFound`. It never answers `SequenceTaken`, which an adapter reads from the sequence of the
 * account at a confirmed block.
 *
 * @example
 * import * as Submission from "@effect-blockchain/core/Submission"
 *
 * // the first attempt was replaced, and its replacement is in block 12
 * Submission.observationOf([
 *   { hash: "0x01", status: { _tag: "NotFound" } },
 *   { hash: "0x02", status: { _tag: "Included", block: BigInt(12) } }
 * ]) // { _tag: "Included", hash: "0x02", block: BigInt(12) }
 *
 * @since 0.6.0
 * @category observations
 */
export const observationOf = <Hash, Reason>(
  statuses: ReadonlyArray<AttemptStatus<Hash, Reason>>
): Observation<Hash, Reason> => {
  for (const tag of ["Confirmed", "Failed", "Included"] as const) {
    for (const { hash, status } of statuses) {
      if (status._tag === tag) return { ...status, hash }
    }
  }
  if (statuses.some(({ status }) => status._tag === "Pending")) return { _tag: "Pending" }
  return statuses.length > 0 && statuses.every(({ status }) => status._tag === "Expired")
    ? { _tag: "Expired" }
    : { _tag: "NotFound" }
}

/**
 * The observation an adapter answers after `last`. It is `next`, unless `last` is `Included` and `next` names no
 * transaction (`Pending`, `NotFound` or `Expired`): `left` then tells whether an endpoint that reached the block of
 * `last` no longer has the attempt in it, and `last` is answered again when it does not. A node behind that block
 * does not know the attempt either, so its answer is no evidence that the attempt left its block: see
 * [Load-balanced providers](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#load-balanced-providers).
 *
 * @example
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import * as Effect from "effect/Effect"
 *
 * declare const blockHashes: (block: bigint) => Effect.Effect<ReadonlyArray<string> | undefined>
 *
 * // `NotFound` is answered only when the block 12 of the answering node does not hold 0x01
 * const observation = Submission.keepIncluded<string, unknown, never, never>({
 *   last: { _tag: "Included", hash: "0x01", block: BigInt(12) },
 *   next: { _tag: "NotFound" },
 *   left: ({ block, hash }) =>
 *     Effect.map(blockHashes(block), (hashes) => hashes !== undefined && !hashes.includes(hash))
 * })
 *
 * @since 0.7.0
 * @category observations
 */
export const keepIncluded = <Hash, Reason, E, R>(options: {
  readonly last: Observation<Hash, Reason> | undefined
  readonly next: Observation<Hash, Reason>
  readonly left: (
    included: Extract<Observation<Hash, Reason>, { readonly _tag: "Included" }>
  ) => Effect.Effect<boolean, E, R>
}): Effect.Effect<Observation<Hash, Reason>, E, R> => {
  const { last, next } = options
  if (last?._tag !== "Included" || "hash" in next || next._tag === "SequenceTaken") return Effect.succeed(next)
  return Effect.map(options.left(last), (left) => left ? next : last)
}

/**
 * Finds the block in which the sequence counter of an account passed `sequence`: the lowest block whose counter is
 * above it, searched below `block`, where the counter is known to be above it. `counterAt` reads the counter at the
 * end of a block, and answers `undefined` when no endpoint has the state of that block. The search doubles its step
 * down from `block` until a counter is at or below `sequence`, then bisects, in at most `reads` reads (64 by
 * default): 1 when the block is `block` itself, and about 2 for each power of two of its distance to `block`.
 *
 * The answer is a candidate, and `undefined` once `reads` is spent: a counter that was not answered is taken as not
 * passed, so the block can be above the one that used the sequence. The caller reads the block and looks for the
 * transaction in it, which is the proof.
 *
 * @example
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import * as Effect from "effect/Effect"
 *
 * // the nonce of the account passed 5 in block 98
 * const counterAt = (block: bigint) => Effect.succeed(block >= BigInt(98) ? BigInt(6) : BigInt(5))
 *
 * // succeeds with BigInt(98), after reading the blocks 99, 97 and 98
 * const found = Submission.sequenceBlock({ sequence: BigInt(5), block: BigInt(100), counterAt })
 *
 * @since 0.7.0
 * @category observations
 */
export const sequenceBlock = Effect.fnUntraced(function*<E, R>(options: {
  readonly sequence: bigint
  readonly block: bigint
  readonly counterAt: (block: bigint) => Effect.Effect<bigint | undefined, E, R>
  readonly reads?: number | undefined
}): Effect.fn.Return<bigint | undefined, E, R> {
  const { counterAt, sequence } = options
  let left = options.reads ?? DEFAULT_SEQUENCE_READS
  const passedAt = Effect.fnUntraced(function*(block: bigint) {
    left -= 1
    const counter = yield* counterAt(block)
    return counter !== undefined && counter > sequence
  })
  // the counter is above `sequence` at `high`, and at or below it, or unknown, at `low`
  let high = options.block
  // before the first block no sequence is used
  let low = BigInt(-1)
  let step = BigInt(1)
  while (high - step > low) {
    if (left <= 0) return undefined
    const candidate: bigint = high - step
    const passed: boolean = yield* passedAt(candidate)
    if (!passed) {
      low = candidate
      break
    }
    high = candidate
    step *= BigInt(2)
  }
  while (high - low > BigInt(1)) {
    if (left <= 0) return undefined
    const middle: bigint = (low + high) / BigInt(2)
    const passed: boolean = yield* passedAt(middle)
    if (passed) high = middle
    else low = middle
  }
  return high
})

const DEFAULT_SEQUENCE_READS = 64

/**
 * When a submission sends again and what a replacement may pay, the same on every chain. See {@link makePolicy} for
 * the defaults.
 *
 * @since 0.6.0
 * @category models
 */
export interface Policy {
  /** How long the attempts may stay `NotFound` before the last one is broadcast again. */
  readonly rebroadcastAfter: Duration.Duration
  /** How long the attempts may stay out of a block before `replace` is called. */
  readonly replaceAfter: Duration.Duration
  /**
   * What `replace` multiplies the fee of the last attempt by, at least 1. A chain adapter raises the fee to the
   * minimum its nodes take for a replacement when the multiplier gives less.
   */
  readonly feeMultiplier: number
  /**
   * The highest fee `replace` and `fill` may offer to replace an attempt, in the unit of the chain's attempt fee, or
   * `undefined` for no cap.
   */
  readonly feeCap: bigint | undefined
  /** The most attempts one submission may sign, replacements and attempts signed after an expiry included. */
  readonly maxAttempts: number
}

/**
 * The options of {@link makePolicy}, each replacing a default.
 *
 * @since 0.6.0
 * @category models
 */
export interface PolicyOptions {
  readonly rebroadcastAfter?: Duration.Input | undefined
  readonly replaceAfter?: Duration.Input | undefined
  readonly feeMultiplier?: number | undefined
  readonly feeCap?: bigint | undefined
  readonly maxAttempts?: number | undefined
}

const PolicyOptions = Schema.Struct({
  rebroadcastAfter: Schema.optional(Options.PositiveDuration),
  replaceAfter: Schema.optional(Options.PositiveDuration),
  feeMultiplier: Schema.optional(Options.Multiplier),
  feeCap: Schema.optional(Schema.BigInt.check(Schema.isGreaterThanOrEqualToBigInt(BigInt(1)))),
  maxAttempts: Schema.optional(Options.PositiveInt)
})

/**
 * Builds a {@link Policy}: `rebroadcastAfter` defaults to 30 seconds and `replaceAfter` to 2 minutes (positive
 * durations), `feeMultiplier` to 1.25 (a finite number of at least 1), `feeCap` to none (at least 1) and `maxAttempts`
 * to 5 (an integer of at least 1). Fails with a `Schema.SchemaError` naming each option out of its range.
 *
 * @example
 * import * as Submission from "@effect-blockchain/core/Submission"
 *
 * // at most 3 attempts, the last one paying at most 100 gwei per gas
 * const policy = Submission.makePolicy({ maxAttempts: 3, feeCap: BigInt(100_000_000_000) })
 *
 * @since 0.6.0
 * @category policies
 */
export const makePolicy = (options: PolicyOptions = {}): Effect.Effect<Policy, Schema.SchemaError> =>
  Effect.map(Options.validate(PolicyOptions, options), (valid) => ({
    rebroadcastAfter: Duration.fromInputUnsafe(valid.rebroadcastAfter ?? DEFAULT_REBROADCAST_AFTER),
    replaceAfter: Duration.fromInputUnsafe(valid.replaceAfter ?? DEFAULT_REPLACE_AFTER),
    feeMultiplier: valid.feeMultiplier ?? 1.25,
    feeCap: valid.feeCap,
    maxAttempts: valid.maxAttempts ?? 5
  }))

const DEFAULT_REBROADCAST_AFTER = Duration.seconds(30)

const DEFAULT_REPLACE_AFTER = Duration.minutes(2)

/**
 * The fee a replacement needs is above the `feeCap` of the policy.
 *
 * @since 0.6.0
 * @category reasons
 */
export class FeeCapReached extends Schema.TaggedError<FeeCapReached>()("FeeCapReached", {}) {}

/**
 * The chain cannot replace the attempts now: one of them can still land and the chain has no replacement by fee, as
 * on Solana before the attempts expire. Observe again later.
 *
 * @since 0.6.0
 * @category reasons
 */
export class NotReplaceableYet extends Schema.TaggedError<NotReplaceableYet>()("NotReplaceableYet", {}) {}

/**
 * Why `replace` signed nothing, the `reason` of an {@link Unreplaceable}, matched with `Effect.catchReason`.
 *
 * @since 0.6.0
 * @category reasons
 */
export const UnreplaceableReason = Schema.Union([FeeCapReached, NotReplaceableYet])

/**
 * @since 0.6.0
 * @category reasons
 */
export type UnreplaceableReason = typeof UnreplaceableReason.Type

/**
 * `replace` signed no new attempt, for a `reason` matched with `Effect.catchReason`. The attempts already signed are
 * unchanged, and keep being observed.
 *
 * @since 0.6.0
 * @category errors
 */
export class Unreplaceable extends Schema.TaggedError<Unreplaceable>()("Unreplaceable", {
  reason: UnreplaceableReason
}) {}

/**
 * The fee of a replacement: `fee` times the `feeMultiplier` of `policy` (to the hundredth), rounded up, and at least
 * `fee + 1` so that a fee of 0 or a multiplier of 1 still raises it. Fails with an {@link Unreplaceable} of reason
 * `FeeCapReached` when that fee is above `feeCap`.
 *
 * @example
 * import * as Submission from "@effect-blockchain/core/Submission"
 *
 * // succeeds with BigInt(125)
 * const bumped = Submission.bumpFee(BigInt(100), { feeMultiplier: 1.25, feeCap: BigInt(200) })
 *
 * @since 0.6.0
 * @category policies
 */
export const bumpFee = (
  fee: bigint,
  policy: Pick<Policy, "feeMultiplier" | "feeCap">
): Effect.Effect<bigint, Unreplaceable> => {
  // a multiplier near the largest finite number overflows once in hundredths: any such fee is above every cap
  const percent = BigInt(Math.min(Math.round(policy.feeMultiplier * 100), Number.MAX_SAFE_INTEGER))
  const bumped = BigInt_.max((fee * percent + BigInt(99)) / BigInt(100), fee + BigInt(1))
  return policy.feeCap !== undefined && bumped > policy.feeCap
    ? Effect.fail(new Unreplaceable({ reason: new FeeCapReached() }))
    : Effect.succeed(bumped)
}

/**
 * The steps of a {@link Submission} whose error a caller asks an adapter's `isFinal` about. `replace` and `fill` sign,
 * and count as `sign`. `sequence` is the read of the `floor` of the lane.
 *
 * @since 0.6.0
 * @category models
 */
export type Step = "prepare" | "sequence" | "sign" | "broadcast" | "observe"

/**
 * The submission of one transaction on a chain, in steps a caller stores one by one: see the steps in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission). `Payload` is what
 * to send, `Prepared` its simulated gas and fees, `A` the chain's {@link Attempt}, `Reason` why a transaction failed
 * in a block, and `E` the chain's errors. The module's `@example` runs the steps once.
 *
 * @since 0.6.0
 * @category models
 */
export interface Submission<
  Payload,
  Prepared,
  A extends Attempt<Hash, unknown>,
  Hash,
  Reason = unknown,
  E = never,
  R = never
> {
  /**
   * The schemas of what a caller stores between two steps. `hash` and `reason` are the ones `observation` is built
   * from, for a caller that stores the outcome of the submission. `error` covers `E`: an {@link Unreplaceable} is its
   * own schema.
   */
  readonly schemas: {
    readonly payload: Schema.Codec<Payload, unknown>
    readonly prepared: Schema.Codec<Prepared, unknown>
    readonly attempt: Schema.Codec<A, unknown>
    readonly hash: Schema.Codec<Hash, unknown>
    readonly reason: Schema.Codec<Reason, unknown>
    readonly observation: Schema.Codec<Observation<Hash, Reason>, unknown>
    readonly error: Schema.Codec<E, unknown>
  }
  /**
   * Simulates `payload` and estimates its gas and fees, before any sequence is taken: a payload that would revert
   * fails here.
   */
  readonly prepare: (payload: Payload) => Effect.Effect<Prepared, E, R>
  /** The lane of the account sending `payload`, read from `payload` alone: it is the same on every call. */
  readonly lane: (payload: Payload) => Lane<E, R>
  /**
   * Signs an attempt with the fees of `prepared` at `sequence`, without sending it. `sequence` is the one allocated
   * on the lane, `undefined` on a `None` lane. `previous` holds the earlier attempts of the submission: it is empty
   * for the first one, and holds attempts last observed as `Expired` otherwise, which the new attempt then replaces
   * with a later expiry.
   */
  readonly sign: (options: {
    readonly payload: Payload
    readonly prepared: Prepared
    readonly sequence: bigint | undefined
    readonly previous: ReadonlyArray<A>
  }) => Effect.Effect<A, E, R>
  /**
   * Sends `attempt`. Sending the same attempt again is safe: a node that already holds it, or has it in a block, is a
   * success.
   */
  readonly broadcast: (attempt: A) => Effect.Effect<void, E, R>
  /**
   * Reads where `attempts` stand together, as the answering endpoint sees them. `SequenceTaken` is answered only when
   * `sequence` is used at a confirmed block and none of `attempts` is in a block. `last` is the observation the
   * caller holds, when it has one: after an `Included` one, an implementation answers that an attempt left its block
   * only on the evidence of an endpoint that reached that block, with {@link keepIncluded}, and answers `last` again
   * otherwise. An implementation that does not read `last` answers what the endpoint sees.
   */
  readonly observe: (options: {
    readonly payload: Payload
    readonly attempts: Arr.NonEmptyReadonlyArray<A>
    readonly sequence: bigint | undefined
    /** @since 0.7.0 */
    readonly last?: Observation<Hash, Reason> | undefined
  }) => Effect.Effect<Observation<Hash, Reason>, E, R>
  /**
   * Signs an attempt that can only land when none of `attempts` does, without sending it. Its fee is at least the
   * one {@link bumpFee} gives from the last attempt and `policy`: an adapter raises it to the minimum its nodes take
   * for a replacement. Fails with an {@link Unreplaceable} when that fee is above the cap or the chain cannot replace
   * the attempts now.
   */
  readonly replace: (options: {
    readonly payload: Payload
    readonly prepared: Prepared
    readonly attempts: Arr.NonEmptyReadonlyArray<A>
    readonly policy: Policy
  }) => Effect.Effect<A, Unreplaceable | E, R>
  /**
   * Signs a transaction that does nothing but use `sequence`, without sending it, replacing `attempts` when there are
   * some: it closes the gap a submission abandoned after its allocation would leave on a `Counter` lane. `prepared` is
   * the one of the abandoned submission, which took its sequence after `prepare`. With `attempts`, the fee is the one
   * `replace` would offer from the last attempt and `policy`, and it fails with an {@link Unreplaceable} of reason
   * `FeeCapReached` when that fee is above the cap. A chain whose lanes leave no gap has no `fill`.
   */
  readonly fill?:
    | ((options: {
      readonly payload: Payload
      readonly prepared: Prepared
      readonly sequence: bigint
      readonly attempts: ReadonlyArray<A>
      readonly policy: Policy
    }) => Effect.Effect<A, Unreplaceable | E, R>)
    | undefined
}
