import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Replay from "@effect-blockchain/core/test/utils/replay"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import type { StarknetEvent } from "@effect-blockchain/starknet/StarknetEvent"
import * as StarknetIndexer from "@effect-blockchain/starknet/StarknetIndexer"
import * as StarknetNetwork from "@effect-blockchain/starknet/StarknetNetwork"
import { STRK_TOKEN_ADDRESS } from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import { StarknetTransactionHash } from "@effect-blockchain/starknet/StarknetTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import { TRANSFER } from "../src/internal/nativeMovements.ts"

const felt = (value: bigint | number) => `0x${value.toString(16).padStart(64, "0")}`
const A = StarknetAddress.make(felt(0xa))
const B = StarknetAddress.make(felt(0xb))
const SEQUENCER = StarknetAddress.make(felt(0x1000))
const hash = (value: number) => StarknetTransactionHash.make(felt(value))

const transfer = (from: StarknetAddress, to: StarknetAddress, value: number) => ({
  fromAddress: STRK_TOKEN_ADDRESS,
  keys: [TRANSFER, from, to],
  data: [felt(value), felt(0)]
})

const receipt = (
  transaction: number,
  block: number,
  fee: number,
  events: ReadonlyArray<ReturnType<typeof transfer>>,
  executionStatus: "SUCCEEDED" | "REVERTED" = "SUCCEEDED"
): StarknetRpc.StarknetTransactionReceipt => ({
  transactionHash: hash(transaction),
  blockNumber: BigInt(block),
  blockHash: felt(block),
  actualFee: { amount: BigInt(fee), unit: "FRI" },
  executionStatus,
  events,
  raw: {}
})

// block 10 holds a transfer in (position 0, its sender pays the fee) then a transfer out (position 3), block 12 a
// reverted transaction: A holds 100 before block 10 and at its end, and 99 from block 12 on
const receipts = [
  receipt(1, 10, 2, [transfer(A, B, 5), transfer(A, SEQUENCER, 2)]),
  receipt(2, 10, 3, [transfer(B, A, 7), transfer(B, SEQUENCER, 3)]),
  receipt(3, 12, 1, [transfer(A, SEQUENCER, 1)], "REVERTED")
]
const positions = new Map([[hash(1), 3], [hash(2), 0], [hash(3), 0]])
const balanceAt = (block: bigint) => BigInt(block < BigInt(12) ? 100 : 99)
const timestampOf = (block: bigint) => BigInt(1700000000) + block * BigInt(30)
const moved = [
  {
    transactionHash: hash(2),
    block: BigInt(10),
    blockTimestamp: timestampOf(BigInt(10)),
    valueIn: BigInt(7),
    valueOut: BigInt(0),
    fee: BigInt(0),
    failed: false,
    transfers: [{ from: B, to: A, value: BigInt(7) }]
  },
  {
    transactionHash: hash(1),
    block: BigInt(10),
    blockTimestamp: timestampOf(BigInt(10)),
    valueIn: BigInt(0),
    valueOut: BigInt(5),
    fee: BigInt(2),
    failed: false,
    transfers: [{ from: A, to: B, value: BigInt(5) }]
  },
  {
    transactionHash: hash(3),
    block: BigInt(12),
    blockTimestamp: timestampOf(BigInt(12)),
    valueIn: BigInt(0),
    valueOut: BigInt(0),
    fee: BigInt(1),
    failed: true,
    transfers: []
  }
]

// A fake `StarknetRpc` over `receipts`: `getEvents` filters their events on the block range and on the keys, as a node
// does, with `transaction_index` when `indexed`. Each request is listed in `requests`, and the n-th one (1-based)
// fails with `failAt.get(n)`.
const fakeRpc = (
  options: {
    readonly indexed?: boolean
    readonly balance?: (block: bigint) => bigint
    readonly failAt?: ReadonlyMap<number, JsonRpc.Reason>
  } = {}
) => {
  const { balance = balanceAt, failAt = new Map<number, JsonRpc.Reason>(), indexed = true } = options
  const requests: Array<string> = []
  const request = <A>(name: string, reply: () => A) =>
    Effect.suspend(() => {
      requests.push(name)
      const reason = failAt.get(requests.length)
      return reason === undefined
        ? Effect.succeed(reply())
        : Effect.fail(
          new StarknetRpc.StarknetRpcError({ reason, method: name, endpoint: "fake", cause: new Error(reason._tag) })
        )
    })
  const events: ReadonlyArray<StarknetEvent> = receipts.flatMap((each) =>
    each.events.map((event) => ({
      ...event,
      blockNumber: each.blockNumber,
      blockHash: each.blockHash,
      transactionHash: each.transactionHash,
      ...(indexed && { transactionIndex: positions.get(each.transactionHash) ?? 0 })
    }))
  )
  const layer = Layer.mock(StarknetRpc.StarknetRpc)({
    network: StarknetNetwork.make("Starknet"),
    getEvents: ({ fromBlock, keys = [], toBlock }) =>
      request(`getEvents ${fromBlock}-${toBlock} ${keys[1]?.length === 1 ? "sent" : "received"}`, () => ({
        events: events.filter((event) =>
          event.blockNumber >= fromBlock && event.blockNumber <= toBlock &&
          keys.every((accepted, position) => accepted.length === 0 || accepted.includes(event.keys[position]))
        ),
        cursor: undefined
      })),
    getTransactionReceipt: ({ transactionHash }) =>
      request(
        `receipt ${Number(transactionHash)}`,
        () => receipts.find((each) => each.transactionHash === transactionHash)
      )
        .pipe(Effect.flatMap((found) => found === undefined ? Effect.die("no receipt") : Effect.succeed(found))),
    getBlockWithTxHashes: ({ blockNumber }) =>
      request(`block ${blockNumber}`, () => ({
        blockNumber,
        blockHash: felt(blockNumber),
        parentHash: felt(blockNumber - BigInt(1)),
        timestamp: timestampOf(blockNumber),
        status: "ACCEPTED_ON_L2" as const,
        transactions: receipts.filter((each) => each.blockNumber === blockNumber)
          .map((each) => each.transactionHash)
          .sort((a, b) => (positions.get(a) ?? 0) - (positions.get(b) ?? 0))
      })),
    call: ({ blockNumber }) => request(`balance ${blockNumber}`, () => [felt(balance(blockNumber)), felt(0)])
  })
  return { layer, requests }
}

type Options = Parameters<StarknetIndexer.StarknetIndexer["Service"]["fetchNativeMovements"]>[0]

const fetch = (
  rpc: Layer.Layer<StarknetRpc.StarknetRpc>,
  options: Partial<Options> = {},
  maxBlockRange = 2
) =>
  Effect.gen(function*() {
    const indexer = yield* StarknetIndexer.StarknetIndexer
    return yield* indexer.fetchNativeMovements({ address: A, fromBlock: BigInt(10), toBlock: BigInt(13), ...options })
  }).pipe(Effect.provide(StarknetIndexer.layer({ maxBlockRange }).pipe(Layer.provide(rpc))))

describe("StarknetIndexer.fetchNativeMovements", () => {
  it.effect("returns one record per transaction in chain order, each range checked against the balance", () => {
    const { layer, requests } = fakeRpc()
    return fetch(layer).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual(moved)
      expect(requests).toStrictEqual([
        "balance 9",
        "balance 11",
        "balance 13",
        "getEvents 10-11 sent",
        "getEvents 10-11 received",
        "block 10",
        "receipt 2",
        "receipt 1",
        "getEvents 12-13 sent",
        "getEvents 12-13 received",
        "block 12",
        "receipt 3"
      ])
    }))
  })

  it.effect("orders the records of a block by its transaction hashes when the node returns no transaction index", () => {
    const { layer, requests } = fakeRpc({ indexed: false })
    return fetch(layer).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual(moved)
      expect(requests.filter((name) => name.startsWith("block"))).toStrictEqual(["block 10", "block 12"])
    }))
  })

  it.effect("fails with the range whose records do not add up to the balance change", () => {
    const { layer, requests } = fakeRpc({ balance: (block) => block < BigInt(12) ? BigInt(100) : BigInt(90) })
    return Effect.flip(fetch(layer)).pipe(Effect.map((error) => {
      expect(error).toBeInstanceOf(StarknetIndexer.StarknetNativeMovementsMismatch)
      expect(error).toMatchObject({
        _tag: "StarknetNativeMovementsMismatch",
        address: A,
        fromBlock: BigInt(12),
        toBlock: BigInt(13),
        expected: BigInt(-10),
        actual: BigInt(-1)
      })
      expect(error.message).toBe(`the native movements of ${A} over [12, 13] add up to -1, its balance changed by -10`)
      expect(requests.at(-1)).toBe("receipt 3")
    }))
  })

  it.effect("fails on a balance change no event shows, and returns no record for an unchanged balance", () =>
    Effect.gen(function*() {
      const quiet = { fromBlock: BigInt(14), toBlock: BigInt(15) }
      expect(yield* fetch(fakeRpc().layer, quiet)).toStrictEqual([])
      const unseen = fakeRpc({ balance: (block) => BigInt(block < BigInt(15) ? 99 : 94) })
      expect(yield* Effect.flip(fetch(unseen.layer, quiet))).toMatchObject({
        _tag: "StarknetNativeMovementsMismatch",
        ...quiet,
        expected: BigInt(-5),
        actual: BigInt(0)
      })
    }))

  it.effect("sends no request when fromBlock > toBlock", () => {
    const { layer, requests } = fakeRpc()
    return fetch(layer, { fromBlock: BigInt(13), toBlock: BigInt(12) }).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual([])
      expect(requests).toStrictEqual([])
    }))
  })

  it.effect("takes the balance before block 0 as 0", () => {
    const { layer, requests } = fakeRpc({ balance: () => BigInt(0) })
    return fetch(layer, { fromBlock: BigInt(0), toBlock: BigInt(1) }).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual([])
      expect(requests).toStrictEqual(["balance 1", "getEvents 0-1 sent", "getEvents 0-1 received"])
    }))
  })

  it.effect("retries each request failing with a transient reason, with retry", () => {
    // the 2nd balance, the 1st page of events and the 1st receipt
    const failAt = new Map<number, JsonRpc.Reason>([
      [2, new JsonRpc.Unavailable()],
      [5, new JsonRpc.Unavailable()],
      [9, new JsonRpc.Lagging()]
    ])
    const { layer, requests } = fakeRpc({ failAt })
    return fetch(layer, { retry: Schedule.recurs(1) }).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual(moved)
      expect(requests.slice(0, 11)).toStrictEqual([
        "balance 9",
        "balance 11",
        "balance 11",
        "balance 13",
        "getEvents 10-11 sent",
        "getEvents 10-11 sent",
        "getEvents 10-11 received",
        "block 10",
        "receipt 2",
        "receipt 2",
        "receipt 1"
      ])
    }))
  })

  it.effect("does not retry by default, nor a reason that is not transient", () =>
    Effect.gen(function*() {
      const transient = fakeRpc({ failAt: new Map([[6, new JsonRpc.Unavailable()]]) })
      expect(yield* Effect.flip(fetch(transient.layer))).toMatchObject({ reason: { _tag: "Unavailable" } })
      expect(transient.requests).toHaveLength(6)
      const rejected = fakeRpc({ failAt: new Map([[6, new JsonRpc.Rejected()]]) })
      expect(yield* Effect.flip(fetch(rejected.layer, { retry: Schedule.recurs(3) }))).toMatchObject({
        reason: { _tag: "Rejected" }
      })
      expect(rejected.requests).toHaveLength(6)
    }))
})

// real provider replies recorded by `scripts/record-fixtures.ts`
const fixtures = new URL("fixtures/", import.meta.url)
const MOVER = StarknetAddress.make("0x07ee4b360b965ca51013698bfe4b87857ed855d9f6c8fb5b906e0779d92d3942")
const BLOCKS = [17000015, 17000034, 17000047]
const cases = [
  "chainId",
  "blockNumber",
  ...[16999999, 17000039, 17000060].map((block) => `nativeMovements-balance-${block}`),
  ...[1, 2].flatMap((range) => [`nativeMovements-sent-${range}`, `nativeMovements-received-${range}`]),
  ...BLOCKS.map((block) => `nativeMovements-block-${block}`),
  ...[1, 2, 3].map((index) => `nativeMovements-receipt-${index}`)
]

// the `timestamp` of a recorded `starknet_getBlockWithTxHashes` reply
const timestampOfFixture = (provider: string, block: number) =>
  BigInt(JSON.parse(Replay.load(fixtures, provider, `nativeMovements-block-${block}`).body).result.timestamp)

// skipped until `scripts/record-fixtures.ts` records the `nativeMovements-block-*` replies, which needs the provider keys
describe.skip("StarknetIndexer.fetchNativeMovements fixtures", () => {
  for (const provider of ["alchemy", "infura"] as const) {
    it.effect(`fixture: ${provider} reads a mainnet range in two checked ranges`, () => {
      const { check, endpoints, fetch: replay, served } = Replay.replay(fixtures, [{ name: provider, cases }])
      return check(
        Effect.gen(function*() {
          const indexer = yield* StarknetIndexer.StarknetIndexer
          const movements = yield* indexer.fetchNativeMovements({
            address: MOVER,
            fromBlock: BigInt(17000000),
            toBlock: BigInt(17000060)
          })
          const received = BigInt("110436627000000000000")
          const sent = BigInt("110303101000000000000")
          expect(movements).toMatchObject([
            { block: BigInt(17000015), valueIn: received, valueOut: BigInt(0), fee: BigInt(0), failed: false },
            {
              block: BigInt(17000034),
              valueIn: BigInt(0),
              valueOut: BigInt(0),
              fee: BigInt("31054446983736960"),
              failed: false,
              transfers: []
            },
            {
              block: BigInt(17000047),
              valueIn: BigInt(0),
              valueOut: sent,
              fee: BigInt("37894538881763712"),
              failed: false
            }
          ])
          expect(movements.map((movement) => movement.blockTimestamp)).toStrictEqual(
            BLOCKS.map((block) => timestampOfFixture(provider, block))
          )
          expect(movements[0].transfers).toMatchObject([{ to: MOVER, value: received }])
          expect(movements[2].transfers).toMatchObject([{ from: MOVER, value: sent }])
          // each fixture is served once: no request beyond the stated cost
          expect(served.filter((name) => name.includes("nativeMovements")).sort()).toStrictEqual(
            cases.slice(2).map((name) => `${provider} ${name}`).sort()
          )
        }).pipe(
          Effect.provide(
            StarknetIndexer.layer({ maxBlockRange: 40 }).pipe(
              Layer.provide(StarknetRpc.layer({ network: "Starknet", endpoints, retries: 0 })),
              Layer.provide(FetchHttpClient.layer),
              Layer.provide(Layer.succeed(FetchHttpClient.Fetch, replay))
            )
          )
        )
      )
    })
  }
})
