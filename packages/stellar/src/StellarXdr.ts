/**
 * The base64 XDR values the relayer and `StellarRpc` exchange: transaction envelopes and operations.
 *
 * @example
 * ```ts
 * import type { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
 * import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
 * import { Asset, Operation } from "@stellar/stellar-sdk"
 *
 * declare const destination: StellarAccountAddress
 *
 * const payment = StellarXdr.fromOperation(Operation.payment({ destination, asset: Asset.native(), amount: "1" }))
 * ```
 *
 * @since 0.13.0
 */
import { Account, Networks, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk"
import { pipe } from "effect/Function"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { NULL_ADDRESS } from "./StellarAddress.ts"

// canonical base64 of at least one byte: `Buffer.from(s, "base64")` skips the characters it does not know
const base64Regex = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)$/u

// Declared so arbitraries encode a `bumpSequence` operation of a random sequence number: random base64 is almost never
// a valid XDR value.
const xdrOf = (expected: string, isValid: (s: string) => boolean, encode: (bumpTo: string) => string) =>
  Schema.declare((u): u is string => Predicate.isString(u) && isValid(u), {
    expected,
    toCodecArbitrary: () =>
      Schema.link<string>()(Schema.String.check(Schema.isPattern(/^[0-9]{1,18}$/u)), {
        decode: SchemaGetter.transform(encode),
        encode: SchemaGetter.forbiddenEncoding
      })
  })

const bumpSequence = (bumpTo: string) => Operation.bumpSequence({ bumpTo })

/**
 * A Stellar `TransactionEnvelope` as base64 XDR: a transaction or a fee bump, signed or not. Decoding checks that the
 * XDR decodes with `@stellar/stellar-sdk`.
 *
 * @since 0.13.0
 * @category schemas
 */
export const StellarTransactionEnvelopeXdr = pipe(
  Schema.String,
  Schema.check(Schema.isPattern(base64Regex, { expected: "base64" })),
  Schema.decodeTo(
    xdrOf(
      "a TransactionEnvelope XDR",
      (s) => xdr.TransactionEnvelope.validateXDR(s, "base64"),
      (bumpTo) =>
        new TransactionBuilder(new Account(NULL_ADDRESS, "0"), {
          fee: "100",
          networkPassphrase: Networks.TESTNET
        }).addOperation(bumpSequence(bumpTo)).setTimeout(0).build().toEnvelope().toXdr("base64")
    ),
    SchemaTransformation.passthrough()
  ),
  Schema.brand("StellarTransactionEnvelopeXdr"),
  Schema.annotate({
    identifier: "StellarTransactionEnvelopeXdr",
    title: "Stellar transaction envelope XDR",
    description: "a Stellar TransactionEnvelope, a transaction or a fee bump, as base64 XDR"
  })
)

/**
 * @since 0.13.0
 * @category models
 */
export type StellarTransactionEnvelopeXdr = typeof StellarTransactionEnvelopeXdr.Type

/**
 * A Stellar `Operation` as base64 XDR, with or without a source account. Decoding checks that the XDR decodes with
 * `@stellar/stellar-sdk`.
 *
 * @since 0.13.0
 * @category schemas
 */
export const StellarOperationXdr = pipe(
  Schema.String,
  Schema.check(Schema.isPattern(base64Regex, { expected: "base64" })),
  Schema.decodeTo(
    xdrOf(
      "an Operation XDR",
      (s) => xdr.Operation.validateXDR(s, "base64"),
      (bumpTo) => bumpSequence(bumpTo).toXdr("base64")
    ),
    SchemaTransformation.passthrough()
  ),
  Schema.brand("StellarOperationXdr"),
  Schema.annotate({
    identifier: "StellarOperationXdr",
    title: "Stellar operation XDR",
    description: "a Stellar Operation as base64 XDR"
  })
)

/**
 * @since 0.13.0
 * @category models
 */
export type StellarOperationXdr = typeof StellarOperationXdr.Type

/**
 * The base64 XDR of an operation built with `@stellar/stellar-sdk`, such as `Operation.payment(...)`.
 *
 * @since 0.13.0
 * @category constructors
 */
export const fromOperation = (operation: xdr.Operation): StellarOperationXdr =>
  StellarOperationXdr.make(operation.toXdr("base64"), { disableChecks: true })
