/**
 * The checks of the options of the `@effect-blockchain` layers and calls. The rule they follow is in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#invalid-options).
 *
 * @example
 * ```ts
 * import * as Options from "@effect-blockchain/core/Options"
 * import * as Effect from "effect/Effect"
 * import * as Schema from "effect/Schema"
 *
 * const PageOptions = Schema.Struct({ limit: Schema.optional(Options.PositiveInt) })
 *
 * // fails with a SchemaError at ["limit"]
 * const checked = Options.validate(PageOptions, { limit: 0 }).pipe(
 *   Effect.catchTag("SchemaError", (error) => Effect.succeed(error.message))
 * )
 * ```
 *
 * @since 0.4.0
 */
import * as Config from "effect/Config"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

/**
 * A safe integer of at least 0, such as `confirmations` or `retries`.
 *
 * @since 0.4.0
 * @category schemas
 */
export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * A safe integer of at least 1, such as `maxBlockRange` or `step`.
 *
 * @since 0.4.0
 * @category schemas
 */
export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/**
 * A finite number of at least 1, the margin a relayer applies to an estimate, such as `gasMultiplier`.
 *
 * @since 0.4.0
 * @category schemas
 */
export const Multiplier = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1))

const durationOf = (input: Duration.Input): Option.Option<Duration.Duration> => Duration.fromInput(input)

const DurationInput = Schema.declare(
  (input: unknown): input is Duration.Input => Option.isSome(durationOf(input as Duration.Input)),
  { expected: "a duration" }
)

/**
 * A `Duration.Input` longer than zero, such as `timeout`.
 *
 * @since 0.4.0
 * @category schemas
 */
export const PositiveDuration = DurationInput.check(
  Schema.makeFilter((input) => Option.exists(durationOf(input), Duration.isPositive), {
    expected: "a positive duration"
  })
)

/**
 * A `Duration.Input` of zero or more, such as `retryDelay`.
 *
 * @since 0.4.0
 * @category schemas
 */
export const NonNegativeDuration = DurationInput.check(
  Schema.makeFilter((input) => Option.exists(durationOf(input), (duration) => !Duration.isNegative(duration)), {
    expected: "a non-negative duration"
  })
)

/**
 * Succeeds with `options` unchanged when they pass the checks of `schema`, and fails with a `Schema.SchemaError`
 * listing each invalid option at its path otherwise. Keys missing from `schema` are not checked. The options of a call
 * are checked with it.
 *
 * @since 0.4.0
 * @category validation
 */
export const validate = <A>(
  schema: Schema.Decoder<unknown>,
  options: A
): Effect.Effect<A, Schema.SchemaError> =>
  Effect.as(Schema.decodeUnknownEffect(schema)(options, { errors: "all" }), options)

/**
 * Checks `options` as {@link validate} does, and reports invalid options as a `Config.ConfigError` holding that
 * `SchemaError`, the error `layerConfig` gives for an invalid value. The options of a layer are checked with it.
 *
 * @since 0.4.0
 * @category validation
 */
export const validateLayer = <A>(
  schema: Schema.Decoder<unknown>,
  options: A
): Effect.Effect<A, Config.ConfigError> =>
  Effect.mapError(validate(schema, options), (error) => new Config.ConfigError(error))
