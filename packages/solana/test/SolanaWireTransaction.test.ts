import { SolanaWireTransaction } from "@effect-blockchain/solana/SolanaWireTransaction"
import { describe, expect, it } from "@effect/vitest"
import * as Arbitrary from "effect/Arbitrary"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

const fails = (input: string) =>
  expect(Schema.decodeResult(SolanaWireTransaction)(input)).toStrictEqual(
    Result.fail(expect.objectContaining({ _tag: "SchemaError" }))
  )

describe("SolanaWireTransaction", () => {
  it("decodes base64", () => {
    for (const value of ["AQID", "AQI=", "AQ==", "AQIDBA=="]) {
      expect(Schema.decodeSync(SolanaWireTransaction)(value)).toBe(value)
    }
  })

  it("rejects a string that is not canonical base64", () => {
    for (const value of ["", "AQ", "AQ=", "AQI", "AQ-D", "AQID AQID", "0x0102"]) fails(value)
  })

  it("arbitrary generates valid wire transactions", () => {
    const samples = Effect.runSync(Arbitrary.sampleEffect(Arbitrary.schema(SolanaWireTransaction), { count: 10 }))
    expect(samples.every(Schema.is(SolanaWireTransaction))).toBe(true)
  })
})
