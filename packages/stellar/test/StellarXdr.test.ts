import { NULL_ADDRESS } from "@effect-blockchain/stellar/StellarAddress"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import { describe, expect, it } from "@effect/vitest"
import { Account, Asset, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk"
import * as Arbitrary from "effect/Arbitrary"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

const payment = Operation.payment({ destination: NULL_ADDRESS, asset: Asset.native(), amount: "1" })
const envelope = new TransactionBuilder(new Account(NULL_ADDRESS, "1"), {
  fee: "100",
  networkPassphrase: Networks.TESTNET
}).addOperation(payment).setTimeout(0).build().toEnvelope().toXdr("base64")

const fails = (schema: Schema.Codec<unknown, string>, input: string) =>
  expect(Schema.decodeResult(schema)(input)).toStrictEqual(
    Result.fail(expect.objectContaining({ _tag: "SchemaError" }))
  )

describe("StellarXdr", () => {
  it("decodes a transaction envelope", () => {
    expect(Schema.decodeSync(StellarXdr.StellarTransactionEnvelopeXdr)(envelope)).toBe(envelope)
  })

  it("decodes an operation", () => {
    const operation = payment.toXdr("base64")
    expect(Schema.decodeSync(StellarXdr.StellarOperationXdr)(operation)).toBe(operation)
  })

  it("rejects a string that is not base64", () => {
    fails(StellarXdr.StellarTransactionEnvelopeXdr, `${envelope}!`)
    fails(StellarXdr.StellarOperationXdr, "")
  })

  it("rejects base64 of another XDR type", () => {
    fails(StellarXdr.StellarTransactionEnvelopeXdr, payment.toXdr("base64"))
    fails(StellarXdr.StellarOperationXdr, envelope)
  })

  it("makes an operation from an SDK operation", () => {
    expect(StellarXdr.fromOperation(payment)).toBe(payment.toXdr("base64"))
  })

  it.effect("generates decodable values", () =>
    Effect.gen(function*() {
      for (const schema of [StellarXdr.StellarTransactionEnvelopeXdr, StellarXdr.StellarOperationXdr]) {
        const samples = yield* Arbitrary.sampleEffect(Arbitrary.schema(schema), { count: 10 })
        for (const sample of samples) {
          expect(Schema.decodeSync(schema)(sample)).toBe(sample)
        }
      }
    }))
})
