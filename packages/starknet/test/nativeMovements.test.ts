import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import { STRK_TOKEN_ADDRESS } from "@effect-blockchain/starknet/StarknetNetwork"
import { StarknetTransactionHash } from "@effect-blockchain/starknet/StarknetTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import * as Option from "effect/Option"
import {
  type AddressTransaction,
  blocksToRead,
  decodeTransfer,
  inChainOrder,
  movementOf,
  transactionsOf,
  TRANSFER
} from "../src/internal/nativeMovements.ts"

const felt = (value: bigint | number) => `0x${value.toString(16).padStart(64, "0")}`
const A = StarknetAddress.make(felt(0xa))
const B = StarknetAddress.make(felt(0xb))
const SEQUENCER = StarknetAddress.make(felt(0x1000))
const OTHER_TOKEN = StarknetAddress.make(felt(0x7))
const hash = (value: number) => StarknetTransactionHash.make(felt(value))

// the layout of the STRK token: `from` and `to` are keys
const keyed = (from: StarknetAddress, to: StarknetAddress, value: bigint, fromAddress = STRK_TOKEN_ADDRESS) => ({
  fromAddress,
  keys: [TRANSFER, from, to],
  data: [felt(value % (BigInt(1) << BigInt(128))), felt(value >> BigInt(128))]
})
// the layout of its previous class: `from` and `to` are data
const unkeyed = (from: StarknetAddress, to: StarknetAddress, value: bigint) => ({
  fromAddress: STRK_TOKEN_ADDRESS,
  keys: [TRANSFER],
  data: [from, to, felt(value), felt(0)]
})
const inBlock = (
  event: ReturnType<typeof keyed>,
  transaction: number,
  blockNumber: number,
  transactionIndex?: number
) => ({
  ...event,
  blockNumber: BigInt(blockNumber),
  blockHash: felt(blockNumber),
  transactionHash: hash(transaction),
  ...(transactionIndex !== undefined && { transactionIndex })
})

describe("decodeTransfer", () => {
  const big = (BigInt(3) << BigInt(128)) + BigInt(9)
  it.each([
    { name: "a keyed Transfer", event: keyed(A, B, BigInt(5)), expected: { from: A, to: B, value: BigInt(5) } },
    { name: "an unkeyed Transfer", event: unkeyed(A, B, BigInt(5)), expected: { from: A, to: B, value: BigInt(5) } },
    { name: "a u256 above 2^128", event: keyed(A, B, big), expected: { from: A, to: B, value: big } }
  ])("decodes $name", ({ event, expected }) => {
    expect(decodeTransfer(STRK_TOKEN_ADDRESS, event)).toStrictEqual(Option.some(expected))
  })

  it.each([
    { name: "an event of another contract", event: keyed(A, B, BigInt(5), OTHER_TOKEN) },
    { name: "another event of the token", event: { ...keyed(A, B, BigInt(5)), keys: [felt(1), A, B] } },
    { name: "an event without keys", event: { fromAddress: STRK_TOKEN_ADDRESS, keys: [], data: [] } },
    { name: "a Transfer with a missing field", event: { ...keyed(A, B, BigInt(5)), data: [felt(5)] } }
  ])("ignores $name", ({ event }) => {
    expect(decodeTransfer(STRK_TOKEN_ADDRESS, event)).toStrictEqual(Option.none())
  })
})

describe("transactionsOf", () => {
  it("lists each transaction of the address once, with its block and index", () => {
    const events = [
      inBlock(keyed(A, B, BigInt(5)), 1, 10, 4),
      inBlock(keyed(A, SEQUENCER, BigInt(2)), 1, 10, 4),
      inBlock(keyed(B, A, BigInt(7)), 2, 11)
    ]
    expect(transactionsOf(STRK_TOKEN_ADDRESS, A, events)).toStrictEqual([
      { transactionHash: hash(1), block: BigInt(10), transactionIndex: 4 },
      { transactionHash: hash(2), block: BigInt(11), transactionIndex: undefined }
    ])
  })

  it("leaves out the events a node returns outside the address filter", () => {
    const events = [
      inBlock(unkeyed(B, SEQUENCER, BigInt(2)), 1, 10),
      inBlock(keyed(A, B, BigInt(5), OTHER_TOKEN), 2, 10),
      inBlock(unkeyed(B, A, BigInt(7)), 3, 11)
    ]
    expect(transactionsOf(STRK_TOKEN_ADDRESS, A, events).map((transaction) => transaction.transactionHash))
      .toStrictEqual([hash(3)])
  })
})

const transaction = (value: number, block: number, transactionIndex?: number): AddressTransaction => ({
  transactionHash: hash(value),
  block: BigInt(block),
  transactionIndex
})

describe("blocksToRead", () => {
  it.each([
    { name: "no transaction", transactions: [], expected: [] },
    { name: "one transaction per block", transactions: [transaction(1, 10), transaction(2, 11)], expected: [] },
    {
      name: "several transactions with their index",
      transactions: [transaction(1, 10, 0), transaction(2, 10, 3)],
      expected: []
    },
    {
      name: "several transactions without index",
      transactions: [transaction(1, 10), transaction(2, 10), transaction(3, 12), transaction(4, 12)],
      expected: [BigInt(10), BigInt(12)]
    },
    {
      name: "several transactions, one without index",
      transactions: [transaction(1, 10, 2), transaction(2, 10)],
      expected: [BigInt(10)]
    }
  ])("$name", ({ expected, transactions }) => {
    expect(blocksToRead(transactions)).toStrictEqual(expected)
  })
})

describe("inChainOrder", () => {
  const order = (...args: Parameters<typeof inChainOrder>) => inChainOrder(...args).map((each) => each.transactionHash)

  it("orders by block, then by transaction index", () => {
    expect(order([transaction(1, 11, 0), transaction(2, 10, 7), transaction(3, 10, 2)], []))
      .toStrictEqual([hash(3), hash(2), hash(1)])
  })

  it("orders a block without indexes by its transaction hashes", () => {
    const blocks = [{ blockNumber: BigInt(10), transactions: [hash(9), hash(2), hash(8), hash(1)] }]
    expect(order([transaction(1, 10), transaction(2, 10), transaction(3, 9)], blocks))
      .toStrictEqual([hash(3), hash(2), hash(1)])
  })

  it("mixes an index and a position in the same block", () => {
    const blocks = [{ blockNumber: BigInt(10), transactions: [hash(2), hash(9), hash(1)] }]
    expect(order([transaction(1, 10, 2), transaction(2, 10)], blocks)).toStrictEqual([hash(2), hash(1)])
  })
})

describe("movementOf", () => {
  const receipt = (
    events: ReadonlyArray<ReturnType<typeof keyed>>,
    fee: bigint,
    overrides: { readonly unit?: "WEI" | "FRI"; readonly executionStatus?: "SUCCEEDED" | "REVERTED" } = {}
  ) => ({
    transactionHash: hash(1),
    blockNumber: BigInt(10),
    actualFee: { amount: fee, unit: overrides.unit ?? "FRI" },
    executionStatus: overrides.executionStatus ?? "SUCCEEDED",
    events
  })
  const movement = (fields: Partial<ReturnType<typeof movementOf>>) => ({
    transactionHash: hash(1),
    block: BigInt(10),
    valueIn: BigInt(0),
    valueOut: BigInt(0),
    fee: BigInt(0),
    failed: false,
    transfers: [],
    ...fields
  })
  const out = { from: A, to: B, value: BigInt(5) }
  const back = { from: B, to: A, value: BigInt(7) }

  it.each([
    {
      name: "a transfer out and its fee",
      receipt: receipt([keyed(A, B, BigInt(5)), keyed(A, SEQUENCER, BigInt(2))], BigInt(2)),
      expected: movement({ valueOut: BigInt(5), fee: BigInt(2), transfers: [out] })
    },
    {
      name: "transfers in and out in execution order, among the transfers of others",
      receipt: receipt(
        [
          keyed(B, A, BigInt(7)),
          keyed(B, SEQUENCER, BigInt(1)),
          keyed(A, B, BigInt(5)),
          keyed(A, SEQUENCER, BigInt(2))
        ],
        BigInt(2)
      ),
      expected: movement({ valueIn: BigInt(7), valueOut: BigInt(5), fee: BigInt(2), transfers: [back, out] })
    },
    {
      name: "a transfer in, the fee paid by the sender",
      receipt: receipt([keyed(B, A, BigInt(7)), keyed(B, SEQUENCER, BigInt(2))], BigInt(2)),
      expected: movement({ valueIn: BigInt(7), transfers: [back] })
    },
    {
      name: "a reverted transaction, which only pays its fee",
      receipt: receipt([keyed(A, SEQUENCER, BigInt(2))], BigInt(2), { executionStatus: "REVERTED" }),
      expected: movement({ fee: BigInt(2), failed: true })
    },
    {
      name: "a fee transfer in the unkeyed layout",
      receipt: receipt([unkeyed(A, B, BigInt(5)), unkeyed(A, SEQUENCER, BigInt(2))], BigInt(2)),
      expected: movement({ valueOut: BigInt(5), fee: BigInt(2), transfers: [out] })
    },
    {
      name: "a last transfer that is not the fee",
      receipt: receipt([keyed(A, B, BigInt(5))], BigInt(2)),
      expected: movement({ valueOut: BigInt(5), transfers: [out] })
    },
    {
      name: "a fee paid in ETH",
      receipt: receipt([keyed(A, B, BigInt(5)), keyed(A, SEQUENCER, BigInt(2), OTHER_TOKEN)], BigInt(2), {
        unit: "WEI"
      }),
      expected: movement({ valueOut: BigInt(5), transfers: [out] })
    },
    {
      name: "a transfer of the fee amount when the fee is in ETH",
      receipt: receipt([keyed(A, B, BigInt(5))], BigInt(5), { unit: "WEI" }),
      expected: movement({ valueOut: BigInt(5), transfers: [out] })
    },
    {
      name: "no fee",
      receipt: receipt([keyed(A, B, BigInt(0))], BigInt(0)),
      expected: movement({ transfers: [{ from: A, to: B, value: BigInt(0) }] })
    },
    {
      name: "a transfer to itself",
      receipt: receipt([keyed(A, A, BigInt(4)), keyed(A, SEQUENCER, BigInt(2))], BigInt(2)),
      expected: movement({
        valueIn: BigInt(4),
        valueOut: BigInt(4),
        fee: BigInt(2),
        transfers: [{ from: A, to: A, value: BigInt(4) }]
      })
    },
    { name: "no event", receipt: receipt([], BigInt(2)), expected: movement({}) }
  ])("$name", ({ expected, receipt }) => {
    expect(movementOf(STRK_TOKEN_ADDRESS, A, receipt)).toStrictEqual(expected)
  })
})
