import { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
import { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import { Address, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk"
import * as Option from "effect/Option"
import { decodeEvent, movementOf, topicsOf } from "../src/internal/nativeMovements.ts"

const A = StellarAccountAddress.make(StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1)))
const B = StellarAccountAddress.make(StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2)))
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 3))
const POOL = StrKey.encodeLiquidityPool(Buffer.alloc(32, 4))
const BALANCE = StrKey.encodeClaimableBalance(Buffer.alloc(33, 0))

const symbol = (name: string) => xdr.ScVal.scvSymbol(name).toXdr("base64")
const address = (strkey: string) => new Address(strkey).toScVal().toXdr("base64")
const asset = xdr.ScVal.scvString("native").toXdr("base64")
const i128 = (value: number) => nativeToScVal(value, { type: "i128" })
// the data of a `transfer` or a `mint` to a muxed account, or to an account with a transaction memo
const muxed = (value: number, id: xdr.ScVal) =>
  xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: i128(value) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("to_muxed_id"), val: id })
  ])
const event = (topics: Array<string>, data: xdr.ScVal, operationIndex = 0) => ({
  topics,
  value: data.toXdr("base64"),
  operationIndex
})
const transfer = (from: string, to: string, value: number, operationIndex = 0) =>
  event([symbol("transfer"), address(from), address(to), asset], i128(value), operationIndex)
const fee = (from: string, value: number) => event([symbol("fee"), address(from)], i128(value))

describe("topicsOf", () => {
  it("lists the layouts of the events that name the address", () => {
    const a = address(A)
    expect(topicsOf(A)).toStrictEqual([
      [symbol("transfer"), a, "*", "*"],
      [symbol("transfer"), "*", a, "*"],
      [symbol("mint"), a, "*"],
      [symbol("burn"), a, "*"],
      [symbol("clawback"), a, "*"],
      [symbol("fee"), a]
    ])
  })
})

describe("decodeEvent", () => {
  it.each([
    ["a transfer", transfer(A, B, 5, 2), { kind: "transfer", from: A, to: B, value: BigInt(5), operationIndex: 2 }],
    [
      "a transfer to a contract",
      transfer(A, CONTRACT, 5),
      { kind: "transfer", from: A, to: CONTRACT, value: BigInt(5), operationIndex: 0 }
    ],
    [
      "a transfer from a liquidity pool",
      transfer(POOL, A, 5),
      { kind: "transfer", from: POOL, to: A, value: BigInt(5), operationIndex: 0 }
    ],
    [
      "a transfer to a claimable balance",
      transfer(A, BALANCE, 5),
      { kind: "transfer", from: A, to: BALANCE, value: BigInt(5), operationIndex: 0 }
    ],
    [
      "a transfer with a muxed id",
      event([symbol("transfer"), address(A), address(B), asset], muxed(7, nativeToScVal(9, { type: "u64" }))),
      { kind: "transfer", from: A, to: B, value: BigInt(7), operationIndex: 0 }
    ],
    [
      "a transfer with a text memo",
      event([symbol("transfer"), address(A), address(B), asset], muxed(7, xdr.ScVal.scvString("memo"))),
      { kind: "transfer", from: A, to: B, value: BigInt(7), operationIndex: 0 }
    ],
    [
      "a mint",
      event([symbol("mint"), address(A), asset], i128(5), 1),
      { kind: "mint", to: A, value: BigInt(5), operationIndex: 1 }
    ],
    [
      "a mint with a muxed id",
      event([symbol("mint"), address(A), asset], muxed(6, nativeToScVal(9, { type: "u64" }))),
      { kind: "mint", to: A, value: BigInt(6), operationIndex: 0 }
    ],
    [
      "a burn",
      event([symbol("burn"), address(A), asset], i128(5)),
      { kind: "burn", from: A, value: BigInt(5), operationIndex: 0 }
    ],
    [
      "a clawback",
      event([symbol("clawback"), address(A), asset], i128(5)),
      { kind: "clawback", from: A, value: BigInt(5), operationIndex: 0 }
    ],
    ["a fee", fee(A, 100), { kind: "fee", from: A, value: BigInt(100) }],
    ["a refund", fee(A, -40), { kind: "fee", from: A, value: BigInt(-40) }]
  ])("decodes %s", (_name, input, expected) => {
    expect(decodeEvent(input)).toStrictEqual(Option.some(expected))
  })

  it.each([
    ["another event", event([symbol("approve"), address(A), address(B), asset], i128(5))],
    ["a first topic that is not a symbol", event([asset, address(A)], i128(5))],
    ["no topic", event([], i128(5))]
  ])("ignores %s", (_name, input) => {
    expect(decodeEvent(input)).toStrictEqual(Option.none())
  })

  it.each([
    ["an amount that is not an integer", event([symbol("fee"), address(A)], xdr.ScVal.scvString("5"))],
    ["a map without amount", event([symbol("fee"), address(A)], xdr.ScVal.scvMap([]))],
    ["a missing address", event([symbol("transfer"), address(A)], i128(5))],
    ["a topic that is not an address", event([symbol("fee"), asset], i128(5))]
  ])("throws on %s", (_name, input) => {
    expect(() => decodeEvent(input)).toThrow()
  })
})

describe("movementOf", () => {
  const transaction = {
    transactionHash: StellarTransactionHash.make(`0x${"ab".repeat(32)}`),
    block: BigInt(10),
    blockTimestamp: BigInt(1700000050),
    transactionIndex: 3,
    failed: false
  }

  it("sums the transfers from and to the address, in the order of the events, and its fee events", () => {
    const mint = event([symbol("mint"), address(A), asset], i128(4), 2)
    const burn = event([symbol("burn"), address(A), asset], i128(1), 3)
    const clawback = event([symbol("clawback"), address(A), asset], i128(2), 4)
    expect(
      movementOf(A, transaction, [
        fee(A, 300),
        transfer(B, A, 50),
        transfer(A, B, 20, 1),
        mint,
        burn,
        clawback,
        fee(A, -120)
      ])
    ).toStrictEqual({
      ...transaction,
      valueIn: BigInt(54),
      valueOut: BigInt(23),
      fee: BigInt(180),
      transfers: [
        { kind: "transfer", from: B, to: A, value: BigInt(50), operationIndex: 0 },
        { kind: "transfer", from: A, to: B, value: BigInt(20), operationIndex: 1 },
        { kind: "mint", to: A, value: BigInt(4), operationIndex: 2 },
        { kind: "burn", from: A, value: BigInt(1), operationIndex: 3 },
        { kind: "clawback", from: A, value: BigInt(2), operationIndex: 4 }
      ]
    })
  })

  it("counts a transfer of the address to itself on both sides", () => {
    expect(movementOf(A, transaction, [transfer(A, A, 5)])).toMatchObject({ valueIn: BigInt(5), valueOut: BigInt(5) })
  })

  it("leaves out the transfers and the fee of other addresses", () => {
    expect(movementOf(A, transaction, [fee(B, 100), transfer(B, CONTRACT, 5), transfer(B, A, 1)])).toStrictEqual({
      ...transaction,
      valueIn: BigInt(1),
      valueOut: BigInt(0),
      fee: BigInt(0),
      transfers: [{ kind: "transfer", from: B, to: A, value: BigInt(1), operationIndex: 0 }]
    })
  })

  it("gives a failed transaction its fee only", () => {
    expect(movementOf(A, { ...transaction, failed: true }, [fee(A, 100)])).toStrictEqual({
      ...transaction,
      failed: true,
      valueIn: BigInt(0),
      valueOut: BigInt(0),
      fee: BigInt(100),
      transfers: []
    })
  })
})
