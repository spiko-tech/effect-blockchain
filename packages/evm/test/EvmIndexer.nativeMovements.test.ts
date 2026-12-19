import * as Confirmations from "@effect-blockchain/core/Confirmations"
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Replay from "@effect-blockchain/core/test/utils/replay"
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import type { EvmCallFrame } from "@effect-blockchain/evm/EvmTrace"
import type { EvmTransaction, EvmTransactionReceipt } from "@effect-blockchain/evm/EvmTransaction"
import { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import { movementsOf } from "../src/internal/nativeMovements.ts"

const address = (byte: string) => EvmAddress.make(`0x${byte.repeat(20)}`)
const A = address("aa")
const B = address("bb")
const BLOCK_HASH = EvmHexData.make(`0x${"ab".repeat(32)}`)
const GAS_USED = BigInt(21000)
const FEE = GAS_USED * BigInt(10)
const START = BigInt(1000)
// the fake chain closes block `n` at `EPOCH + 2n` seconds
const EPOCH = BigInt(1700000000)
const timestampOf = (block: bigint) => EPOCH + BigInt(2) * block

// One transaction of the fake chain: `calls` are the internal calls of its trace, as `[from, to, value]`.
interface Sent {
  readonly from: EvmAddress
  readonly to: EvmAddress
  readonly value: number
  readonly failed?: boolean
  readonly calls?: ReadonlyArray<readonly [EvmAddress, EvmAddress, number]>
}

// What a block of the fake chain holds: its transactions, and a `credit` to `A` outside any transaction.
interface Block {
  readonly sent?: ReadonlyArray<Sent>
  readonly credit?: number
}

// A fake `EvmRpc` over `blocks`, keyed by block number, serving the state of `A`, which starts with a balance of
// `START` and has code when `hasCode`. `calls` lists the requests as `<method> <block>`, and the first request of
// each entry of `failing`, a method or a `<method> <block>`, fails with `reason`. A fake service rather than a fake endpoint: the requests are counted.
const chain = (
  blocks: Readonly<Record<number, Block>>,
  options: {
    readonly hasCode?: boolean
    readonly failing?: ReadonlyArray<string>
    readonly reason?: JsonRpc.Reason
  } = {}
) => {
  const calls: Array<string> = []
  const failing = new Set(options.failing)
  const request = <A>(method: string, block: bigint, answer: () => A) =>
    Effect.suspend(() => {
      calls.push(`${method} ${block}`)
      return failing.delete(method) || failing.delete(`${method} ${block}`)
        ? Effect.fail(
          new EvmRpc.EvmRpcError({
            reason: options.reason ?? new JsonRpc.Unavailable({}),
            method,
            endpoint: "fake",
            cause: new Error("down")
          })
        )
        : Effect.sync(answer)
    })
  const contentOf = (block: bigint) => {
    const sent = blocks[Number(block)]?.sent ?? []
    const transactions = sent.map(({ from, to, value }, index): EvmTransaction => ({
      hash: EvmTransactionHash.make(`0x${(Number(block) * 16 + index).toString(16).padStart(64, "0")}`),
      from,
      to,
      nonce: BigInt(0),
      value: BigInt(value),
      input: EvmHexData.make("0x"),
      gas: GAS_USED,
      blockNumber: block,
      blockHash: BLOCK_HASH,
      transactionIndex: index
    }))
    const receipts = transactions.map((transaction, index): EvmTransactionReceipt => ({
      transactionHash: transaction.hash,
      transactionIndex: index,
      blockNumber: block,
      blockHash: BLOCK_HASH,
      from: transaction.from,
      to: transaction.to,
      status: sent[index].failed === true ? 0 : 1,
      gasUsed: GAS_USED,
      effectiveGasPrice: BigInt(10),
      logs: []
    }))
    const traces = transactions.map((transaction, index) => {
      const result: EvmCallFrame = {
        type: "CALL",
        from: transaction.from,
        to: sent[index].to,
        value: transaction.value,
        ...(sent[index].failed === true && { error: "execution reverted" }),
        calls: (sent[index].calls ?? []).map(([from, to, value]) => ({ type: "CALL", from, to, value: BigInt(value) }))
      }
      return { txHash: transaction.hash, result }
    })
    return { transactions, receipts, traces }
  }
  const stateAt = (block: bigint) => {
    const state = { balance: START, transactionCount: BigInt(0) }
    for (let number = BigInt(0); number <= block; number++) {
      const { receipts, traces, transactions } = contentOf(number)
      state.balance += Confirmations.netOf(
        movementsOf(A, { number, timestamp: timestampOf(number), transactions }, receipts, traces)
      ) +
        BigInt(blocks[Number(number)]?.credit ?? 0)
      state.transactionCount += BigInt(transactions.filter(({ from }) => from === A).length)
    }
    return state
  }
  const layer = Layer.succeed(
    EvmRpc.EvmRpc,
    EvmRpc.EvmRpc.of({
      network: EvmNetwork.make("Ethereum"),
      ...unused,
      chainId: Effect.die("unused"),
      blockNumber: Effect.die("unused"),
      getLogs: () => Effect.die("unused"),
      getTransactionByHash: () => Effect.die("unused"),
      getTransactionReceipt: () => Effect.die("unused"),
      sendRawTransaction: () => Effect.die("unused"),
      estimateGas: () => Effect.die("unused"),
      call: () => Effect.die("unused"),
      feeHistory: () => Effect.die("unused"),
      traceTransaction: () => Effect.die("unused"),
      getBalance: ({ blockNumber }) => request("getBalance", blockNumber, () => stateAt(blockNumber).balance),
      getTransactionCount: (position) => {
        const block = "blockNumber" in position ? position.blockNumber : BigInt(-1)
        return request("getTransactionCount", block, () => stateAt(block).transactionCount)
      },
      getCode: ({ blockNumber }) =>
        request("getCode", blockNumber, () => EvmHexData.make(options.hasCode === true ? "0x00" : "0x")),
      getBlockByNumber: ({ blockNumber }) =>
        request("getBlockByNumber", blockNumber, () => ({
          number: blockNumber,
          hash: BLOCK_HASH,
          parentHash: BLOCK_HASH,
          timestamp: timestampOf(blockNumber),
          transactions: contentOf(blockNumber).transactions
        })),
      getBlockReceipts: ({ blockNumber }) =>
        request("getBlockReceipts", blockNumber, () => contentOf(blockNumber).receipts),
      traceBlockByNumber: ({ blockNumber }) =>
        request("traceBlockByNumber", blockNumber, () => contentOf(blockNumber).traces)
    })
  )
  return { calls, layer }
}

const fetch = (
  layer: Layer.Layer<EvmRpc.EvmRpc>,
  range: readonly [number, number],
  options: {
    readonly maxBlockRange?: number
    readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError>
    readonly codeScan?: EvmIndexer.EvmIndexerCodeScan
  } = {}
) =>
  Effect.gen(function*() {
    const indexer = yield* EvmIndexer.EvmIndexer
    return yield* indexer.fetchNativeMovements({
      address: A,
      fromBlock: BigInt(range[0]),
      toBlock: BigInt(range[1]),
      retry: options.retry,
      codeScan: options.codeScan
    })
  }).pipe(Effect.provide(EvmIndexer.layer({ maxBlockRange: options.maxBlockRange }).pipe(Layer.provide(layer))))

// `[block, valueIn, valueOut, fee]` of each movement
const summary = (movements: ReadonlyArray<EvmIndexer.EvmNativeMovement>) =>
  movements.map(({ block, fee, valueIn, valueOut }) => [Number(block), Number(valueIn), Number(valueOut), Number(fee)])

const ENDS = (before: number, after: number) =>
  [before, after].flatMap((block) => [`getBalance ${block}`, `getTransactionCount ${block}`, `getCode ${block}`])

// the members of EvmRpc these tests never call
const unused = {
  request: () => Effect.die("unused"),
  requestAt: () => Effect.die("unused"),
  getBlockByHash: () => Effect.die("unused"),
  getBlockTransactionCountByHash: () => Effect.die("unused"),
  getBlockTransactionCountByNumber: () => Effect.die("unused"),
  getTransactionByBlockHashAndIndex: () => Effect.die("unused"),
  getTransactionByBlockNumberAndIndex: () => Effect.die("unused"),
  getStorageAt: () => Effect.die("unused"),
  getProof: () => Effect.die("unused"),
  gasPrice: Effect.die("unused"),
  maxPriorityFeePerGas: Effect.die("unused"),
  blobBaseFee: Effect.die("unused"),
  createAccessList: () => Effect.die("unused"),
  simulateV1: () => Effect.die("unused"),
  syncing: Effect.die("unused"),
  version: Effect.die("unused"),
  listening: Effect.die("unused"),
  peerCount: Effect.die("unused"),
  clientVersion: Effect.die("unused"),
  sha3: () => Effect.die("unused"),
  getRawBlock: () => Effect.die("unused"),
  getRawHeader: () => Effect.die("unused"),
  getRawReceipts: () => Effect.die("unused"),
  getRawTransaction: () => Effect.die("unused"),
  getBadBlocks: Effect.die("unused")
}

describe("EvmIndexer.fetchNativeMovements", () => {
  it.effect("returns no record and sends nothing for fromBlock > toBlock", () => {
    const { calls, layer } = chain({})
    return fetch(layer, [5, 4]).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual([])
      expect(calls).toStrictEqual([])
    }))
  })

  it.effect("reads the two ends of a quiet range and nothing else", () => {
    const { calls, layer } = chain({ 2: { sent: [{ from: B, to: A, value: 5 }] } })
    return fetch(layer, [10, 500]).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual([])
      expect(calls).toStrictEqual(ENDS(9, 500))
    }))
  })

  it.effect("measures a range starting at block 0 from the end of block 0", () => {
    const { calls, layer } = chain({ 1: { sent: [{ from: B, to: A, value: 5 }] } })
    return fetch(layer, [0, 1]).pipe(Effect.map((movements) => {
      expect(summary(movements)).toStrictEqual([[1, 5, 0, 0]])
      expect(calls.slice(0, 6)).toStrictEqual(ENDS(0, 1))
    }))
  })

  it.effect("finds the sending, receiving and failed transactions of an address without code, without a trace", () => {
    const { calls, layer } = chain({
      3: { sent: [{ from: A, to: B, value: 7 }, { from: B, to: A, value: 2 }, { from: A, to: B, value: 0 }] },
      6: { sent: [{ from: B, to: A, value: 5 }, { from: B, to: B, value: 9 }] },
      9: { sent: [{ from: A, to: B, value: 4, failed: true }] }
    })
    return fetch(layer, [1, 16]).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual([
        {
          transactionHash: expect.stringMatching(/30$/u),
          block: BigInt(3),
          blockTimestamp: timestampOf(BigInt(3)),
          transactionIndex: 0,
          valueIn: BigInt(0),
          valueOut: BigInt(7),
          fee: FEE,
          failed: false,
          transfers: [{ from: A, to: B, value: BigInt(7), internal: false }]
        },
        expect.objectContaining({ transactionIndex: 1, valueIn: BigInt(2), fee: BigInt(0) }),
        expect.objectContaining({ transactionIndex: 2, valueOut: BigInt(0), fee: FEE, transfers: [] }),
        expect.objectContaining({ block: BigInt(6), transactionIndex: 0, valueIn: BigInt(5) }),
        expect.objectContaining({ block: BigInt(9), failed: true, valueOut: BigInt(0), fee: FEE, transfers: [] })
      ])
      // each movement carries the time of its block, the same for the three of block 3
      expect(movements.map(({ block, blockTimestamp }) => blockTimestamp === timestampOf(block))).toStrictEqual(
        movements.map(() => true)
      )
      expect(new Set(movements.slice(0, 3).map(({ blockTimestamp }) => blockTimestamp)).size).toBe(1)
      expect(calls.filter((call) => call.startsWith("getBlock"))).toStrictEqual(
        [3, 6, 9].flatMap((block) => [`getBlockByNumber ${block}`, `getBlockReceipts ${block}`])
      )
      expect(calls.filter((call) => call.startsWith("trace"))).toStrictEqual([])
    }))
  })

  it.effect("traces only the block whose transactions do not explain its balance change", () => {
    const { calls, layer } = chain({
      2: { sent: [{ from: B, to: A, value: 5 }] },
      5: {
        sent: [{ from: A, to: B, value: 3, calls: [[B, A, 1], [B, B, 8]] }, {
          from: B,
          to: B,
          value: 0,
          calls: [[B, A, 4]]
        }]
      }
    })
    return fetch(layer, [1, 8]).pipe(Effect.map((movements) => {
      expect(summary(movements)).toStrictEqual([[2, 5, 0, 0], [5, 1, 3, Number(FEE)], [5, 4, 0, 0]])
      expect(movements[1].transfers).toStrictEqual([
        { from: A, to: B, value: BigInt(3), internal: false },
        { from: B, to: A, value: BigInt(1), internal: true }
      ])
      expect(calls.filter((call) => call.startsWith("trace"))).toStrictEqual(["traceBlockByNumber 5"])
    }))
  })

  it.effect("reads the balance at every block for an address with code, and finds an amount in then out", () => {
    const blocks = {
      3: { sent: [{ from: B, to: A, value: 6 }] },
      7: { sent: [{ from: B, to: B, value: 0, calls: [[A, B, 6]] as const }] }
    }
    const bisected = chain(blocks)
    const scanned = chain(blocks, { hasCode: true })
    return Effect.gen(function*() {
      // the balance and the transaction count are the same at both ends: bisection sees a quiet range
      expect(yield* fetch(bisected.layer, [1, 9])).toStrictEqual([])
      expect(summary(yield* fetch(scanned.layer, [1, 9]))).toStrictEqual([[3, 6, 0, 0], [7, 0, 6, 0]])
      expect(scanned.calls.filter((call) => call.startsWith("getBalance"))).toStrictEqual(
        [0, 9, 1, 2, 3, 4, 5, 6, 7, 8].map((block) => `getBalance ${block}`)
      )
      expect(scanned.calls.filter((call) => call.startsWith("trace"))).toStrictEqual(["traceBlockByNumber 7"])
    })
  })

  it.effect("bisects the balance of an address with code, in far fewer reads than at every block", () => {
    const blocks = {
      300: { sent: [{ from: B, to: B, value: 0, calls: [[B, A, 6]] as const }] },
      700: { sent: [{ from: B, to: B, value: 0, calls: [[A, B, 2]] as const }] }
    }
    const expected = [[300, 6, 0, 0], [700, 0, 2, 0]]
    const scanned = chain(blocks, { hasCode: true })
    const bisected = chain(blocks, { hasCode: true })
    const without = (prefix: string, calls: ReadonlyArray<string>) => calls.filter((call) => !call.startsWith(prefix))
    return Effect.gen(function*() {
      expect(summary(yield* fetch(scanned.layer, [1, 1000], { codeScan: "everyBlock" }))).toStrictEqual(expected)
      expect(summary(yield* fetch(bisected.layer, [1, 1000], { codeScan: "bisect" }))).toStrictEqual(expected)
      expect(scanned.calls.filter((call) => call.startsWith("getBalance"))).toHaveLength(1001)
      // the two ends, then one balance per halving down to each changed block
      expect(bisected.calls.filter((call) => call.startsWith("getBalance"))).toStrictEqual(
        [0, 1000, 500, 250, 375, 312, 281, 296, 304, 300, 298, 299, 750, 625, 687, 718, 702, 694, 698, 700, 699].map((
          block
        ) => `getBalance ${block}`)
      )
      // one transaction count and one code per end, and the same block reads as at every block
      expect(without("getBalance", bisected.calls)).toStrictEqual(without("getBalance", scanned.calls))
      expect(bisected.calls.filter((call) => call.startsWith("getTransactionCount"))).toHaveLength(2)
    })
  })

  it.effect("misses an amount in then out between two ends with the same balance, with bisect", () => {
    const blocks = {
      3: { sent: [{ from: B, to: A, value: 6 }] },
      7: { sent: [{ from: B, to: B, value: 0, calls: [[A, B, 6]] as const }] }
    }
    const scanned = chain(blocks, { hasCode: true })
    const bisected = chain(blocks, { hasCode: true })
    return Effect.gen(function*() {
      expect(summary(yield* fetch(scanned.layer, [1, 9], { codeScan: "everyBlock" }))).toStrictEqual([[3, 6, 0, 0], [
        7,
        0,
        6,
        0
      ]])
      expect(yield* fetch(bisected.layer, [1, 9], { codeScan: "bisect" })).toStrictEqual([])
      expect(bisected.calls).toStrictEqual(ENDS(0, 9))
    })
  })

  it.effect("keeps the bisection on the transaction count of an address without code, with bisect", () => {
    const blocks = {
      3: { sent: [{ from: B, to: A, value: 6 }] },
      7: { sent: [{ from: A, to: B, value: 6 - Number(FEE) }] }
    }
    const omitted = chain(blocks)
    const bisected = chain(blocks)
    return Effect.gen(function*() {
      const movements = yield* fetch(omitted.layer, [1, 9])
      expect(movements.map(({ block }) => Number(block))).toStrictEqual([3, 7])
      expect(yield* fetch(bisected.layer, [1, 9], { codeScan: "bisect" })).toStrictEqual(movements)
      expect(bisected.calls).toStrictEqual(omitted.calls)
    })
  })

  it.effect("retries a balance read of the bisection failing with a transient reason, with retry", () => {
    const blocks = { 2: { sent: [{ from: B, to: B, value: 0, calls: [[B, A, 5]] as const }] } }
    const { calls, layer } = chain(blocks, { hasCode: true, failing: ["getBalance 4", "getBalance 1"] })
    return fetch(layer, [1, 8], { codeScan: "bisect", retry: Schedule.recurs(1) }).pipe(Effect.map((movements) => {
      expect(summary(movements)).toStrictEqual([[2, 5, 0, 0]])
      expect(calls.filter((call) => call.startsWith("getBalance"))).toStrictEqual(
        [0, 8, 4, 4, 2, 1, 1].map((block) => `getBalance ${block}`)
      )
    }))
  })

  it.effect("splits a range above maxBlockRange and reads each boundary once", () => {
    const { calls, layer } = chain({
      2: { sent: [{ from: B, to: A, value: 5 }] },
      8: { sent: [{ from: A, to: B, value: 1 }] },
      9: { sent: [{ from: B, to: A, value: 2 }] }
    })
    return fetch(layer, [1, 10], { maxBlockRange: 4 }).pipe(Effect.map((movements) => {
      expect(summary(movements)).toStrictEqual([[2, 5, 0, 0], [8, 0, 1, Number(FEE)], [9, 2, 0, 0]])
      expect(calls.filter((call) => call.startsWith("getCode"))).toStrictEqual(
        [0, 4, 8, 10].map((block) => `getCode ${block}`)
      )
    }))
  })

  it.effect("fails with the range whose movements do not add up to its balance change", () => {
    const { layer } = chain({
      2: { sent: [{ from: B, to: A, value: 5 }] },
      6: { sent: [{ from: A, to: B, value: 1 }], credit: 40 }
    })
    return Effect.flip(fetch(layer, [1, 10], { maxBlockRange: 4 })).pipe(Effect.map((error) => {
      expect(error).toStrictEqual(
        new EvmIndexer.EvmNativeMovementsMismatch({
          address: A,
          fromBlock: BigInt(5),
          toBlock: BigInt(8),
          expected: BigInt(39) - FEE,
          actual: BigInt(-1) - FEE
        })
      )
      expect(error.message).toBe(
        `the native movements of ${A} over [5, 8] add up to -210001, its balance changed by -209961`
      )
    }))
  })

  it.effect("retries each request failing with a transient reason, with retry", () => {
    const blocks = { 2: { sent: [{ from: B, to: A, value: 0, calls: [[B, A, 5]] as const }] } }
    const failing = [
      "getBalance",
      "getTransactionCount",
      "getCode",
      "getBlockByNumber",
      "getBlockReceipts",
      "traceBlockByNumber"
    ]
    return Effect.gen(function*() {
      const retried = yield* fetch(chain(blocks, { failing }).layer, [1, 4], { retry: Schedule.recurs(1) })
      expect(summary(retried)).toStrictEqual([[2, 5, 0, 0]])
      const scanned = chain(blocks, { failing, hasCode: true })
      expect(summary(yield* fetch(scanned.layer, [1, 4], { retry: Schedule.recurs(1) }))).toStrictEqual([[2, 5, 0, 0]])
    })
  })

  it.effect("does not retry by default, nor a reason that is not transient", () =>
    Effect.gen(function*() {
      const down = chain({}, { failing: ["getBalance"] })
      expect(yield* Effect.flip(fetch(down.layer, [1, 4]))).toMatchObject({ reason: { _tag: "Unavailable" } })
      expect(down.calls).toStrictEqual(["getBalance 0"])
      const rejected = chain({}, { failing: ["getCode"], reason: new JsonRpc.Rejected({}) })
      expect(yield* Effect.flip(fetch(rejected.layer, [1, 4], { retry: Schedule.recurs(3) }))).toMatchObject({
        _tag: "EvmRpcError",
        method: "getCode",
        reason: { _tag: "Rejected" }
      })
    }))

  // the pinned inputs of `scripts/record-fixtures.ts`: an account delegating to a contract (EIP-7702), whose only
  // transaction of the block is to itself, without a value
  const BASE_BLOCK = BigInt(65527490)
  const BASE_SENDER = EvmAddress.make("0xef620a2b5cc8a1d0e573ff5209f79c8b14090908")

  for (const provider of ["alchemy", "infura"]) {
    it.effect(`fixture: ${provider} Base block of an account with code, checked against its balance`, () => {
      const { check, endpoints, fetch, served } = Replay.replay(new URL("fixtures/base/", import.meta.url), [{
        name: provider,
        cases: [
          "chainId",
          "blockNumber",
          "getBalance-before",
          "getBalance-after",
          "getTransactionCount-before",
          "getTransactionCount-after",
          "getCode-before",
          "getCode-after",
          "getBlockByNumber-full",
          "getBlockReceipts"
        ]
      }])
      const layer = EvmIndexer.layer().pipe(
        Layer.provide(EvmRpc.layer({ network: "Base", endpoints, retries: 0 })),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
      )
      return check(
        Effect.gen(function*() {
          const indexer = yield* EvmIndexer.EvmIndexer
          const movements = yield* indexer.fetchNativeMovements({
            address: BASE_SENDER,
            fromBlock: BASE_BLOCK,
            toBlock: BASE_BLOCK
          })
          expect(movements).toStrictEqual([{
            transactionHash: "0xf430f627c8556ef0743626d02bb45be00d19e6df73982147c97f3c086fae8d85",
            block: BASE_BLOCK,
            // `timestamp` of the recorded block
            blockTimestamp: BigInt("0x6b114cc1"),
            transactionIndex: 2,
            valueIn: BigInt(0),
            valueOut: BigInt(0),
            // the L1 fee included
            fee: BigInt("471542230402120"),
            failed: false,
            transfers: []
          }])
          expect(served.filter((request) => request.includes("getBlock"))).toStrictEqual([
            `${provider} getBlockByNumber-full`,
            `${provider} getBlockReceipts`
          ])
        }).pipe(Effect.provide(layer))
      )
    })
  }

  // a WETH `withdraw`: the contract sends the ether to the caller in an internal call
  it.effect("fixture: drpc internal transfer of a WETH withdraw", () => {
    const { check, endpoints, fetch } = Replay.replay(new URL("fixtures/", import.meta.url), [
      { name: "drpc", cases: ["chainId", "traceTransaction"] }
    ])
    const hash = EvmTransactionHash.make("0x2688825bc96a2aeeb5fae70db312a3ca1547f7ab5cacfc508f97bc543170f2a7")
    return check(
      Effect.gen(function*() {
        const rpc = yield* EvmRpc.EvmRpc
        const trace = yield* rpc.traceTransaction({ hash })
        expect(EvmIndexer.nativeTransfersOf(trace.from, trace)).toStrictEqual([
          { from: trace.to, to: trace.from, value: BigInt("0xc4a801ceba2a3d"), internal: true }
        ])
      }).pipe(
        Effect.provide(EvmRpc.layer({ network: "Ethereum", endpoints, retries: 0 })),
        Effect.provide(FetchHttpClient.layer),
        Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
      )
    )
  })
})
