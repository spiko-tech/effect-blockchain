// Builds a layer and checks the `Config.ConfigError` of an invalid option (`docs/concepts.md#invalid-options`)
import { expect } from "@effect/vitest"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

// the error of building `layer`, which must fail
export const buildError = <A, E>(layer: Layer.Layer<A, E>): Effect.Effect<E, void> =>
  Effect.flip(Effect.scoped(Effect.asVoid(Layer.build(layer))))

// a `Config.ConfigError` holding a `SchemaError` at `["option"]`
export const expectInvalidOption = (error: unknown, option: string) => {
  expect(error).toBeInstanceOf(Config.ConfigError)
  expect((error as Config.ConfigError).cause).toBeInstanceOf(Schema.SchemaError)
  expect((error as Config.ConfigError).message).toContain(`at ["${option}"]`)
}

// builds `make(value)` for each of `values`, expecting each to fail on `option`
export const rejects = <A, E>(
  option: string,
  values: ReadonlyArray<unknown>,
  make: (value: never) => Layer.Layer<A, E>
) =>
  Effect.forEach(
    values,
    (value) => Effect.map(buildError(make(value as never)), (error) => expectInvalidOption(error, option)),
    { discard: true }
  )
