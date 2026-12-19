import * as Options from "@effect-blockchain/core/Options"
import { describe, expect, it } from "@effect/vitest"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

const LayerOptions = Schema.Struct({
  count: Schema.optional(Options.NonNegativeInt),
  size: Schema.optional(Options.PositiveInt),
  multiplier: Schema.optional(Options.Multiplier),
  timeout: Schema.optional(Options.PositiveDuration),
  delay: Schema.optional(Options.NonNegativeDuration)
})

describe("Options", () => {
  it.effect("returns the options unchanged when they are valid, unchecked keys included", () =>
    Effect.gen(function*() {
      const fees = () => 1
      const options = { count: 0, size: 1, multiplier: 1, timeout: "1 millis", delay: 0, fees }
      expect(yield* Options.validate(LayerOptions, options)).toBe(options)
      expect(yield* Options.validate(LayerOptions, { count: undefined })).toStrictEqual({ count: undefined })
    }))

  it.effect("fails with a SchemaError listing each invalid option at its path", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(Options.validate(LayerOptions, { count: -1, size: 1.5, timeout: 0 }))
      expect(error).toBeInstanceOf(Schema.SchemaError)
      expect(error.message).toContain(`at ["count"]`)
      expect(error.message).toContain(`at ["size"]`)
      expect(error.message).toContain(`at ["timeout"]`)
    }))

  for (
    const [option, value] of [
      ["count", -1],
      ["count", Number.NaN],
      ["size", 0],
      ["size", 2 ** 53],
      ["multiplier", 0.99],
      ["multiplier", Number.POSITIVE_INFINITY],
      ["timeout", 0],
      ["timeout", "soon"],
      ["delay", -1]
    ] as const
  ) {
    it.effect(`validateLayer reports ${option} ${String(value)} as a ConfigError`, () =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(Options.validateLayer(LayerOptions, { [option]: value }))
        expect(error).toBeInstanceOf(Config.ConfigError)
        expect(error.cause).toBeInstanceOf(Schema.SchemaError)
        expect(error.message).toContain(`at ["${option}"]`)
      }))
  }
})
