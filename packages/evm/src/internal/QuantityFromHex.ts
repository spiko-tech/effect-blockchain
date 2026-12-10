import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"

const HexQuantity = Schema.String.check(Schema.isPattern(/^0x[0-9a-fA-F]+$/))

const toHex = (value: bigint | number) => `0x${value.toString(16)}`

/**
 * A JSON-RPC hex quantity (`"0x10"`) decoded to a `bigint`, e.g. a block number.
 *
 * @internal
 */
export const QuantityFromHex = HexQuantity.pipe(
  Schema.decodeTo(Schema.BigInt, SchemaTransformation.transform({ decode: BigInt, encode: toHex }))
)

/**
 * A JSON-RPC hex quantity decoded to a safe integer `number`, e.g. a chain ID or a log index.
 *
 * @internal
 */
export const IntFromHex = HexQuantity.pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transform({ decode: Number, encode: toHex }))
)

/**
 * An optional {@link QuantityFromHex} field that also accepts `null`, decoded like a missing key. Nodes differ on
 * fields that do not apply: Base sends `"blobGasUsed": null` where geth omits the key.
 *
 * @internal
 */
export const OptionalQuantityFromHex = Schema.optionalKey(Schema.NullOr(QuantityFromHex)).pipe(
  Schema.decodeTo(
    Schema.optionalKey(Schema.BigInt),
    SchemaTransformation.transformOptional<bigint, bigint | null>({
      decode: Option.filter(Predicate.isNotNull),
      encode: (value) => value
    })
  )
)
