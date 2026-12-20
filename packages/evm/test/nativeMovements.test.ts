import * as Confirmations from "@effect-blockchain/core/Confirmations"
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import { type EvmNativeTransfer, nativeTransfersOf } from "@effect-blockchain/evm/EvmIndexer"
import type { EvmCallFrame } from "@effect-blockchain/evm/EvmTrace"
import type { EvmTransaction, EvmTransactionReceipt } from "@effect-blockchain/evm/EvmTransaction"
import { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
  type AccountState,
  balanceChanges,
  changedBalances,
  changedBlocks,
  movementsOf
} from "../src/internal/nativeMovements.ts"

const address = (byte: string) => EvmAddress.make(`0x${byte.repeat(20)}`)
const A = address("aa")
const B = address("bb")
const C = address("cc")
const CREATED = address("dd")
const hash = (index: number) => EvmTransactionHash.make(`0x${index.toString(16).padStart(64, "0")}`)
const BLOCK_HASH = EvmHexData.make(`0x${"ab".repeat(32)}`)
const BLOCK = BigInt(7)
const TIMESTAMP = BigInt(1700000000)
const GAS_PRICE = BigInt(10)
const GAS_USED = BigInt(21000)
const FEE = GAS_PRICE * GAS_USED

describe("changedBlocks", () => {
  // the state of an address at the end of each block, from block 0: `[balance, transactionCount]`
  type Chain = ReadonlyArray<readonly [number, number]>
  const quiet = (length: number, state: readonly [number, number] = [5, 1]): Chain =>
    Array.from({ length }, () => state)
  const stateOf = (chain: Chain, block: bigint): AccountState => ({
    block,
    balance: BigInt(chain[Number(block)][0]),
    transactionCount: BigInt(chain[Number(block)][1])
  })
  const run = (chain: Chain) => {
    const reads: Array<bigint> = []
    const changes = Effect.runSync(
      changedBlocks(stateOf(chain, BigInt(0)), stateOf(chain, BigInt(chain.length - 1)), (block) =>
        Effect.sync(() => {
          reads.push(block)
          return stateOf(chain, block)
        }))
    )
    return { changes: changes.map(({ block, change }) => [Number(block), Number(change)]), reads }
  }

  it.each<{ readonly name: string; readonly chain: Chain; readonly expected: ReadonlyArray<[number, number]> }>([
    { name: "a quiet range", chain: quiet(9), expected: [] },
    { name: "a range of one changed block", chain: [[5, 1], [8, 1]], expected: [[1, 3]] },
    { name: "a change in the first block", chain: [[5, 1], ...quiet(8, [9, 1])], expected: [[1, 4]] },
    { name: "a change in the last block", chain: [...quiet(8), [2, 2]], expected: [[8, -3]] },
    {
      name: "changes in two adjacent blocks",
      chain: [...quiet(3), [7, 1], ...quiet(5, [9, 1])],
      expected: [[3, 2], [4, 2]]
    },
    {
      name: "an amount received then sent, back to the first balance",
      chain: [...quiet(2), ...quiet(3, [9, 1]), ...quiet(4, [5, 2])],
      expected: [[2, 4], [5, -4]]
    },
    {
      name: "a transaction that leaves the balance unchanged",
      chain: [...quiet(4), ...quiet(3, [5, 2])],
      expected: [[4, 0]]
    },
    {
      name: "a change in every block",
      chain: [[0, 0], [1, 0], [2, 0], [1, 1], [3, 1]],
      expected: [[1, 1], [2, 1], [3, -1], [4, 2]]
    }
  ])("finds $name", ({ chain, expected }) => {
    expect(run(chain).changes).toStrictEqual(expected)
  })

  it("reads nothing for a quiet range or a range of one block", () => {
    expect(run(quiet(1000)).reads).toStrictEqual([])
    expect(run([[5, 1], [8, 1]]).reads).toStrictEqual([])
  })

  it("reads one state per halving for one change", () => {
    const { changes, reads } = run([...quiet(700), ...quiet(325, [6, 1])])
    expect(changes).toStrictEqual([[700, 1]])
    // 1024 blocks after the first state: 10 halvings
    expect(reads).toHaveLength(10)
  })
})

describe("changedBalances", () => {
  const run = (balances: ReadonlyArray<number>) => {
    const reads: Array<number> = []
    const stateOf = (block: number) => ({ block: BigInt(block), balance: BigInt(balances[block]) })
    const changes = Effect.runSync(
      changedBalances(stateOf(0), stateOf(balances.length - 1), (block) =>
        Effect.sync(() => {
          reads.push(Number(block))
          return stateOf(Number(block))
        }))
    )
    return { changes: changes.map(({ block, change }) => [Number(block), Number(change)]), reads }
  }
  const flat = (length: number, balance = 5) => Array.from({ length }, () => balance)

  it.each<{
    readonly name: string
    readonly balances: ReadonlyArray<number>
    readonly expected: ReadonlyArray<[number, number]>
    readonly reads: ReadonlyArray<number>
  }>([
    { name: "no change in a quiet range", balances: flat(9), expected: [], reads: [] },
    { name: "a range of one changed block", balances: [5, 8], expected: [[1, 3]], reads: [] },
    { name: "a change in the first block", balances: [5, ...flat(8, 9)], expected: [[1, 4]], reads: [4, 2, 1] },
    { name: "a change in the last block", balances: [...flat(8), 2], expected: [[8, -3]], reads: [4, 6, 7] },
    {
      name: "an amount in and another out on each side of the middle",
      balances: [...flat(2), ...flat(4, 9), ...flat(3, 7)],
      expected: [[2, 4], [6, -2]],
      reads: [4, 2, 1, 6, 5]
    },
    {
      name: "a change in every block",
      balances: [0, 1, 2, 4, 3],
      expected: [[1, 1], [2, 1], [3, 2], [4, -1]],
      reads: [2, 1, 3]
    },
    {
      name: "nothing of an amount in then out between two ends with the same balance",
      balances: [...flat(3), ...flat(3, 9), ...flat(3)],
      expected: [],
      reads: []
    },
    {
      name: "only the change outside a half whose amount in then out cancel",
      balances: [5, 9, 5, 5, 5, 5, 5, 6, 6],
      expected: [[7, 1]],
      reads: [4, 6, 7]
    }
  ])("finds $name", ({ balances, expected, reads }) => {
    expect(run(balances)).toStrictEqual({ changes: expected, reads })
  })

  it("reads at most ceil(log2(n)) balances for one change in n blocks", () => {
    for (const changed of [1, 2, 499, 500, 501, 700, 999, 1000]) {
      const { changes, reads } = run([...flat(changed), ...flat(1001 - changed, 6)])
      expect(changes).toStrictEqual([[changed, 1]])
      expect(reads.length).toBeGreaterThanOrEqual(9)
      expect(reads.length).toBeLessThanOrEqual(10)
    }
  })
})

describe("balanceChanges", () => {
  it.each([
    { name: "no block after the first balance", balances: [5], expected: [] },
    { name: "unchanged balances", balances: [5, 5, 5], expected: [] },
    { name: "a change in and a change out", balances: [5, 9, 9, 5], expected: [[11, 4], [13, -4]] }
  ])("lists $name", ({ balances, expected }) => {
    expect(balanceChanges(BigInt(10), balances.map(BigInt)).map(({ block, change }) => [Number(block), Number(change)]))
      .toStrictEqual(expected)
  })
})

const frame = (
  type: string,
  from: EvmAddress,
  to: EvmAddress | undefined,
  value: number | undefined,
  extra: { readonly error?: string; readonly calls?: ReadonlyArray<EvmCallFrame> } = {}
): EvmCallFrame => ({
  type,
  from,
  ...(to !== undefined && { to }),
  ...(value !== undefined && { value: BigInt(value) }),
  ...extra
})
const transfer = (from: EvmAddress, to: EvmAddress, value: number, internal: boolean) => ({
  from,
  to,
  value: BigInt(value),
  internal
})

describe("nativeTransfersOf", () => {
  it.each<{ readonly name: string; readonly trace: EvmCallFrame; readonly expected: ReadonlyArray<EvmNativeTransfer> }>(
    [
      {
        name: "the value of the transaction",
        trace: frame("CALL", A, B, 5),
        expected: [transfer(A, B, 5, false)]
      },
      {
        name: "the transfers of the calls, in execution order",
        trace: frame("CALL", C, B, 5, {
          calls: [
            frame("CALL", B, A, 3, { calls: [frame("CALL", A, C, 1)] }),
            frame("CALL", B, C, 2),
            frame("CALL", B, A, 4)
          ]
        }),
        expected: [transfer(B, A, 3, true), transfer(A, C, 1, true), transfer(B, A, 4, true)]
      },
      {
        name: "a transfer to itself",
        trace: frame("CALL", A, A, 5),
        expected: [transfer(A, A, 5, false)]
      },
      {
        name: "a creation with a value",
        trace: frame("CREATE", A, CREATED, 5, { calls: [frame("CREATE2", CREATED, A, 2)] }),
        expected: [transfer(A, CREATED, 5, false), transfer(CREATED, A, 2, true)]
      },
      {
        name: "nothing for a failed transaction",
        trace: frame("CALL", A, B, 5, { error: "execution reverted", calls: [frame("CALL", B, A, 5)] }),
        expected: []
      },
      {
        name: "nothing under a reverted call, the calls made before and after it kept",
        trace: frame("CALL", C, B, 0, {
          calls: [
            frame("CALL", B, A, 1),
            frame("CALL", B, C, 0, { error: "out of gas", calls: [frame("CALL", C, A, 7)] }),
            frame("CALL", B, A, 2)
          ]
        }),
        expected: [transfer(B, A, 1, true), transfer(B, A, 2, true)]
      },
      {
        name: "nothing for a failed creation, which has no address",
        trace: frame("CALL", C, B, 0, { calls: [frame("CREATE", A, undefined, 5, { error: "out of gas" })] }),
        expected: []
      },
      {
        name: "nothing for the frames that move no value, their calls kept",
        trace: frame("CALL", C, B, 0, {
          calls: [
            frame("DELEGATECALL", A, B, 5, { calls: [frame("CALL", A, C, 3)] }),
            frame("CALLCODE", A, B, 5),
            frame("STATICCALL", A, B, undefined),
            frame("SELFDESTRUCT", B, A, 5),
            frame("CALL", B, A, 0),
            frame("CALL", B, A, undefined)
          ]
        }),
        expected: [transfer(A, C, 3, true)]
      },
      {
        name: "nothing for the transfers between other addresses",
        trace: frame("CALL", C, B, 5, { calls: [frame("CALL", B, C, 5)] }),
        expected: []
      }
    ]
  )("lists $name", ({ expected, trace }) => {
    expect(nativeTransfersOf(A, trace)).toStrictEqual(expected)
  })
})

const transaction = (
  index: number,
  from: EvmAddress,
  to: EvmAddress | null,
  value: number
): EvmTransaction => ({
  hash: hash(index),
  from,
  to,
  nonce: BigInt(index),
  value: BigInt(value),
  input: EvmHexData.make("0x"),
  gas: GAS_USED,
  blockNumber: BLOCK,
  blockHash: BLOCK_HASH,
  transactionIndex: index
})
const receipt = (
  { from, hash: transactionHash, to, transactionIndex }: EvmTransaction,
  extra: Partial<EvmTransactionReceipt> = {}
): EvmTransactionReceipt => ({
  transactionHash,
  transactionIndex: transactionIndex ?? 0,
  blockNumber: BLOCK,
  blockHash: BLOCK_HASH,
  from,
  to,
  status: 1,
  gasUsed: GAS_USED,
  effectiveGasPrice: GAS_PRICE,
  logs: [],
  ...extra
})
const movement = (
  index: number,
  fields: {
    readonly valueIn?: number
    readonly valueOut?: number
    readonly fee?: bigint
    readonly failed?: boolean
    readonly transfers?: ReadonlyArray<ReturnType<typeof transfer>>
  }
) => ({
  transactionHash: hash(index),
  block: BLOCK,
  blockTimestamp: TIMESTAMP,
  transactionIndex: index,
  valueIn: BigInt(fields.valueIn ?? 0),
  valueOut: BigInt(fields.valueOut ?? 0),
  fee: fields.fee ?? BigInt(0),
  failed: fields.failed ?? false,
  transfers: fields.transfers ?? []
})

describe("movementsOf", () => {
  it("lists the transactions sent and received in one block, in block order", () => {
    const transactions = [
      transaction(0, B, A, 9),
      transaction(1, B, C, 4),
      transaction(2, A, C, 3),
      transaction(3, A, B, 0),
      transaction(4, C, A, 0)
    ]
    const movements = movementsOf(
      A,
      { number: BLOCK, timestamp: TIMESTAMP, transactions },
      transactions.map((sent) => receipt(sent))
    )
    expect(movements).toStrictEqual([
      movement(0, { valueIn: 9, transfers: [transfer(B, A, 9, false)] }),
      movement(2, { valueOut: 3, fee: FEE, transfers: [transfer(A, C, 3, false)] }),
      movement(3, { fee: FEE })
    ])
    expect(Confirmations.netOf(movements)).toBe(BigInt(9 - 3) - FEE - FEE)
  })

  it("keeps the fee of a failed transaction and drops its value", () => {
    const sent = transaction(0, A, B, 5)
    const received = transaction(1, B, A, 5)
    const movements = movementsOf(A, { number: BLOCK, timestamp: TIMESTAMP, transactions: [sent, received] }, [
      receipt(sent, { status: 0 }),
      receipt(received, { status: 0 })
    ], [{ txHash: sent.hash, result: frame("CALL", A, B, 5, { error: "execution reverted" }) }])
    expect(movements).toStrictEqual([movement(0, { fee: FEE, failed: true })])
  })

  it("counts a transfer to itself in and out", () => {
    const sent = transaction(0, A, A, 5)
    const movements = movementsOf(A, { number: BLOCK, timestamp: TIMESTAMP, transactions: [sent] }, [receipt(sent)])
    expect(movements).toStrictEqual([
      movement(0, { valueIn: 5, valueOut: 5, fee: FEE, transfers: [transfer(A, A, 5, false)] })
    ])
    expect(Confirmations.netOf(movements)).toBe(-FEE)
  })

  it("reads the internal transfers from the traces", () => {
    const sent = transaction(0, A, B, 5)
    const forwarded = transaction(1, C, B, 2)
    const block = { number: BLOCK, timestamp: TIMESTAMP, transactions: [sent, forwarded] }
    const receipts = [receipt(sent), receipt(forwarded)]
    expect(movementsOf(A, block, receipts)).toStrictEqual([
      movement(0, { valueOut: 5, fee: FEE, transfers: [transfer(A, B, 5, false)] })
    ])
    expect(movementsOf(A, block, receipts, [
      { txHash: sent.hash, result: frame("CALL", A, B, 5, { calls: [frame("CALL", B, A, 1)] }) },
      { txHash: forwarded.hash, result: frame("CALL", C, B, 2, { calls: [frame("CALL", B, A, 2)] }) }
    ])).toStrictEqual([
      movement(0, {
        valueIn: 1,
        valueOut: 5,
        fee: FEE,
        transfers: [transfer(A, B, 5, false), transfer(B, A, 1, true)]
      }),
      movement(1, { valueIn: 2, transfers: [transfer(B, A, 2, true)] })
    ])
  })

  it("pays the value of a creation to the contract of its receipt", () => {
    const creation = transaction(0, A, null, 5)
    const failed = transaction(1, A, null, 5)
    const movements = movementsOf(A, { number: BLOCK, timestamp: TIMESTAMP, transactions: [creation, failed] }, [
      receipt(creation, { contractAddress: CREATED }),
      receipt(failed, { contractAddress: null, status: 0 })
    ])
    expect(movements).toStrictEqual([
      movement(0, { valueOut: 5, fee: FEE, transfers: [transfer(A, CREATED, 5, false)] }),
      movement(1, { fee: FEE, failed: true })
    ])
  })

  it("adds the L1 fee of an OP Stack receipt", () => {
    const sent = transaction(0, A, B, 5)
    const movements = movementsOf(A, { number: BLOCK, timestamp: TIMESTAMP, transactions: [sent] }, [
      receipt(sent, { l1Fee: BigInt(77) })
    ])
    expect(movements).toStrictEqual([
      movement(0, { valueOut: 5, fee: FEE + BigInt(77), transfers: [transfer(A, B, 5, false)] })
    ])
  })

  it("skips a transaction without a receipt", () => {
    const sent = transaction(0, A, B, 5)
    expect(movementsOf(A, { number: BLOCK, timestamp: TIMESTAMP, transactions: [sent] }, [])).toStrictEqual([])
  })
})
