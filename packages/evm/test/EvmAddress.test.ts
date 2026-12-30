import { createdAddress, EvmAddress, NULL_ADDRESS, toEip55 } from "@effect-blockchain/evm/EvmAddress"
import { describe, expect, it } from "@effect/vitest"
import * as Arbitrary from "effect/Arbitrary"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

const checksummed = "0xC2EEdC5C6E63d122E3eF312b55B87E657Be4744F"
const lowercase = "0xc2eedc5c6e63d122e3ef312b55b87e657be4744f"

describe("EvmAddress", () => {
  it("decodes a checksummed address to lowercase", () => {
    expect(Schema.decodeSync(EvmAddress)(checksummed)).toBe(lowercase)
  })

  it("rejects invalid addresses", () => {
    for (
      const input of [
        "wrong-address",
        "0x1234",
        lowercase.slice(2),
        `${lowercase}00`,
        "0xZ2eedc5c6e63d122e3ef312b55b87e657be4744f"
      ]
    ) {
      expect(Result.isFailure(Schema.decodeUnknownResult(EvmAddress)(input))).toBe(true)
    }
  })

  it("round trips through encode", () => {
    const address = Schema.decodeSync(EvmAddress)(checksummed)
    expect(Schema.encodeSync(EvmAddress)(address)).toBe(lowercase)
  })

  it("arbitrary generates decodable addresses", () => {
    const samples = Effect.runSync(Arbitrary.sampleEffect(Arbitrary.schema(EvmAddress), { count: 10 }))
    for (const sample of samples) {
      expect(Schema.decodeSync(EvmAddress)(sample)).toBe(sample)
    }
  })

  it("NULL_ADDRESS is the zero address", () => {
    expect(NULL_ADDRESS).toBe("0x0000000000000000000000000000000000000000")
  })

  it("toEip55 returns the checksum form", () => {
    expect(toEip55(Schema.decodeSync(EvmAddress)(lowercase))).toBe(checksummed)
  })

  // `cast compute-address <sender> --nonce <nonce>` of Foundry 1.9.0, which does not share its code with viem. The
  // nonces cross the lengths of an RLP integer: 0 is the empty string, up to 127 one byte, then a length prefix
  it.each([
    ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", 0, "0x5fbdb2315678afecb367f032d93f642f64180aa3"],
    ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", 1, "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"],
    ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", 127, "0x5fc748f1feb28d7b76fa1c6b07d8ba2d5535177c"],
    ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", 128, "0xb82008565fdc7e44609fa118a4a681e92581e680"],
    ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", 255, "0x01e21d7b8c39dc4c764c19b308bd8b14b1ba139e"],
    ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", 256, "0x3c1cb427d20f15563ada8c249e71db76d7183b6c"],
    ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", 65536, "0x8b73289dc76eefac19923eeab5c59314aa981d01"],
    ["0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0", 0, "0xcd234a471b72ba2f1ccf0a70fcaba648a5eecd8d"],
    ["0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0", 1, "0x343c43a37d37dff08ae8c4a11544c718abb4fcf8"],
    ["0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0", 2, "0xf778b86fa74e846c4f0a1fbd1335fe81c00a0c91"],
    ["0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0", 3, "0xfffd933a0bc612844eaf0c6fe3e5b8e9b6c1d19c"]
  ])("createdAddress of %s at nonce %i is %s", (sender, nonce, expected) => {
    expect(createdAddress({ sender: EvmAddress.make(sender), nonce: BigInt(nonce) })).toBe(expected)
  })

  it("createdAddress reads the sender in any casing it was decoded from", () => {
    expect(createdAddress({ sender: Schema.decodeSync(EvmAddress)(checksummed), nonce: BigInt(0) })).toBe(
      createdAddress({ sender: Schema.decodeSync(EvmAddress)(lowercase), nonce: BigInt(0) })
    )
  })
})
