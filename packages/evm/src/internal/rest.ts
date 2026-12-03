import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"

/**
 * A value of a field kept as the node returned it. `bigint` is only there for the typed fields, which share the index
 * signature of their struct.
 */
export type Raw = null | boolean | string | number | bigint | ReadonlyArray<Raw> | { readonly [key: string]: Raw }

const Decoded: Schema.Codec<Raw> = Schema.Union([
  Schema.Null,
  Schema.Boolean,
  Schema.String,
  Schema.Number,
  Schema.BigInt,
  Schema.Array(Schema.suspend(() => Decoded)),
  Schema.Record(Schema.String, Schema.suspend(() => Decoded))
])

const toJson = (value: Raw): Schema.Json => {
  if (typeof value === "bigint") return `0x${value.toString(16)}`
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(toJson)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJson(item)]))
}

/**
 * The rest of a `Schema.StructWithRest`: every field the struct does not type, kept raw. `StructWithRest` also runs
 * this schema on the typed keys, whose decoded values are not all JSON (a `bigint` quantity): it lets them through
 * and the struct keeps its own codec for them.
 *
 * @internal
 */
export const Rest = Schema.Record(
  Schema.String,
  Schema.Json.pipe(
    Schema.decodeTo(
      Decoded,
      SchemaTransformation.transform<Raw, Schema.Json>({ decode: (json) => json, encode: toJson })
    )
  )
)
