import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Metrics from "@effect-blockchain/core/test/utils/metrics"
import * as Replay from "@effect-blockchain/core/test/utils/replay"
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
import { EvmLog } from "@effect-blockchain/evm/EvmLog"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import { describe, expect, it } from "@effect/vitest"
import type * as Arr from "effect/Array"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"

const fixtures = new URL("fixtures/", import.meta.url)

const EUTBL = EvmAddress.make("0xa0769f7a8fc65e47de93797b4e21c073c117fc80")
const USTBL = EvmAddress.make("0xe4880249745eac5f1ed9d8f7df844792d560e750")
const TRANSFER = EvmHexData.make("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef")
// the pinned inputs of `scripts/record-fixtures.ts`
const FROM = BigInt(26083549)
const TO = BigInt(26083558)
const filter: EvmRpc.EvmLogsFilter = { addresses: [EUTBL, USTBL], fromBlock: FROM, toBlock: TO, topics: [TRANSFER] }

const RpcRequest = Schema.Struct({ id: Schema.Number, method: Schema.String, params: Schema.Json })
const RangeParams = Schema.Tuple([Schema.Struct({ fromBlock: Schema.String, toBlock: Schema.String })])
const LogsBody = Schema.fromJsonString(
  Schema.Struct({ result: Schema.Array(Schema.Record(Schema.String, Schema.Json)) })
)

const provide = <A, E>(
  effect: Effect.Effect<A, E, EvmIndexer.EvmIndexer>,
  rpc: Layer.Layer<EvmRpc.EvmRpc, Config.ConfigError>,
  options?: Parameters<typeof EvmIndexer.layer>[0]
) => effect.pipe(Effect.provide(EvmIndexer.layer(options).pipe(Layer.provide(rpc))))

const rpcLayer = (
  endpoints: Arr.NonEmptyReadonlyArray<{ readonly name: string; readonly url: Redacted.Redacted<string> }>,
  fetch: typeof globalThis.fetch
) =>
  EvmRpc.layer({ network: "Ethereum", endpoints, retries: 0, retryDelay: "1 millis" }).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
  )

// One endpoint answering `eth_chainId` and `eth_blockNumber` from a provider's recorded replies, and each
// `eth_getLogs` chunk with the recorded logs of the pinned range that fall in the chunk. `ranges` lists the requested
// chunks as `[fromBlock, toBlock]`. A `getLogs` reply in `failAt` is an HTTP 503 instead.
const chunked = (provider: string, options: { readonly head?: string; readonly failAt?: number } = {}) => {
  const recorded = Schema.decodeUnknownSync(LogsBody)(Replay.load(fixtures, provider, "getLogs").body).result
  const ranges: Array<readonly [bigint, bigint]> = []
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const { id, method, params } = Schema.decodeUnknownSync(Schema.fromJsonString(RpcRequest))(
      await new Response(init?.body).text()
    )
    if (method !== "eth_getLogs") {
      const name = method === "eth_chainId" ? "chainId" : "blockNumber"
      return options.head !== undefined && name === "blockNumber"
        ? Response.json({ jsonrpc: "2.0", id, result: options.head })
        : new Response(Replay.load(fixtures, provider, name).body)
    }
    const [{ fromBlock, toBlock }] = Schema.decodeUnknownSync(RangeParams)(params)
    ranges.push([BigInt(fromBlock), BigInt(toBlock)])
    if (ranges.length === options.failAt) return new Response("down", { status: 503 })
    const result = recorded.filter((log) =>
      BigInt(String(log.blockNumber)) >= BigInt(fromBlock) && BigInt(String(log.blockNumber)) <= BigInt(toBlock)
    )
    return Response.json({ jsonrpc: "2.0", id, result })
  }
  const layer = rpcLayer([{ name: provider, url: Redacted.make(`https://${provider}.fixture`) }], fetch)
  return { layer, ranges }
}

const expectPinnedLogs = (logs: ReadonlyArray<{ readonly address: string; readonly blockNumber: bigint }>) => {
  expect(logs.map((log) => [log.address, log.blockNumber])).toStrictEqual([
    [USTBL, FROM],
    [USTBL, FROM + BigInt(2)],
    [USTBL, TO - BigInt(1)],
    [USTBL, TO],
    [EUTBL, TO]
  ])
}

const fetchPinned = Effect.gen(function*() {
  return yield* (yield* EvmIndexer.EvmIndexer).fetchLogs(filter)
})

const lastConfirmedBlock = Effect.gen(function*() {
  return yield* (yield* EvmIndexer.EvmIndexer).lastConfirmedBlock
})

type FetchOptions = { readonly retry?: Schedule.Schedule<unknown, EvmRpc.EvmRpcError> | undefined }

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

describe("EvmIndexer", () => {
  for (const provider of ["alchemy", "infura"]) {
    // the recorded request covers the whole pinned range: the default maxBlockRange sends it as one chunk
    it.effect(`fixture: ${provider} getLogs in one chunk`, () => {
      const { check, endpoints, fetch, served } = Replay.replay(fixtures, [
        { name: provider, cases: ["chainId", "blockNumber", "getLogs"] }
      ])
      return check(provide(fetchPinned, rpcLayer(endpoints, fetch))).pipe(Effect.map((logs) => {
        expectPinnedLogs(logs)
        expect(served).toStrictEqual([`${provider} chainId`, `${provider} blockNumber`, `${provider} getLogs`])
      }))
    })

    // no recording per chunk: each chunk is answered with the recorded logs inside it
    it.effect(`fixture: ${provider} getLogs split into chunks`, () => {
      const { layer, ranges } = chunked(provider)
      return provide(fetchPinned, layer, { maxBlockRange: 3 }).pipe(Effect.map((logs) => {
        expectPinnedLogs(logs)
        expect(ranges).toStrictEqual([
          [FROM, FROM + BigInt(2)],
          [FROM + BigInt(3), FROM + BigInt(5)],
          [FROM + BigInt(6), FROM + BigInt(8)],
          [TO, TO]
        ])
      }))
    })
  }

  it.effect("chunks a range that is an exact multiple of maxBlockRange", () => {
    const { layer, ranges } = chunked("alchemy")
    return provide(fetchPinned, layer, { maxBlockRange: 5 }).pipe(Effect.map((logs) => {
      expectPinnedLogs(logs)
      expect(ranges).toStrictEqual([[FROM, FROM + BigInt(4)], [FROM + BigInt(5), TO]])
    }))
  })

  it.effect("sends one block per chunk with maxBlockRange 1", () => {
    const { layer, ranges } = chunked("alchemy")
    return provide(fetchPinned, layer, { maxBlockRange: 1 }).pipe(Effect.map((logs) => {
      expectPinnedLogs(logs)
      expect(ranges).toHaveLength(10)
      expect(ranges.every(([from, to]) => from === to)).toBe(true)
    }))
  })

  it.effect("fetches a single block range", () => {
    const { layer, ranges } = chunked("alchemy")
    const effect = Effect.gen(function*() {
      return yield* (yield* EvmIndexer.EvmIndexer).fetchLogs({ ...filter, fromBlock: TO })
    })
    return provide(effect, layer).pipe(Effect.map((logs) => {
      expect(logs.map((log) => log.address)).toStrictEqual([USTBL, EUTBL])
      expect(ranges).toStrictEqual([[TO, TO]])
    }))
  })

  it.effect("returns [] without a call when fromBlock > toBlock", () => {
    const { layer, ranges } = chunked("alchemy")
    const effect = Effect.gen(function*() {
      return yield* (yield* EvmIndexer.EvmIndexer).fetchLogs({ ...filter, fromBlock: TO + BigInt(1) })
    })
    return provide(effect, layer).pipe(Effect.map((logs) => {
      expect(logs).toStrictEqual([])
      expect(ranges).toStrictEqual([])
    }))
  })

  it.effect("fails with the first failing chunk's error and sends no further chunk", () => {
    const { layer, ranges } = chunked("alchemy", { failAt: 2 })
    return provide(Effect.flip(fetchPinned), layer, { maxBlockRange: 3 }).pipe(Effect.map((error) => {
      expect(error).toMatchObject({
        _tag: "EvmRpcError",
        reason: { _tag: "Unavailable" },
        code: 503,
        method: "eth_getLogs"
      })
      expect(ranges).toHaveLength(2)
    }))
  })

  it.effect("lastConfirmedBlock subtracts the network's default confirmations", () =>
    provide(lastConfirmedBlock, chunked("alchemy", { head: "0x64" }).layer).pipe(
      Effect.map((block) => expect(block).toBe(BigInt(100 - EvmNetwork.make("Ethereum").confirmations)))
    ))

  it.effect("lastConfirmedBlock sets the confirmed block metric of the network", () =>
    Metrics.recorded(provide(lastConfirmedBlock, chunked("alchemy", { head: "0x64" }).layer, { confirmations: 10 }))
      .pipe(
        Effect.map((lines) => expect(lines).toStrictEqual(["indexer_confirmed_block network=Ethereum 90"]))
      ))

  it.effect("lastConfirmedBlock subtracts the configured confirmations", () =>
    provide(lastConfirmedBlock, chunked("alchemy", { head: "0x64" }).layer, { confirmations: 10 }).pipe(
      Effect.map((block) => expect(block).toBe(BigInt(90)))
    ))

  it.effect("lastConfirmedBlock is 0 when the confirmations reach above the head", () =>
    Effect.gen(function*() {
      for (const confirmations of [100, 101]) {
        const block = yield* provide(lastConfirmedBlock, chunked("alchemy", { head: "0x64" }).layer, { confirmations })
        expect(block).toBe(BigInt(0))
      }
    }))

  it.effect("lastConfirmedBlock fails with the rpc error", () => {
    const fetch: typeof globalThis.fetch = async () => new Response("down", { status: 503 })
    const layer = rpcLayer([{ name: "a", url: Redacted.make("https://a.rpc.test") }], fetch)
    return provide(Effect.flip(lastConfirmedBlock), layer).pipe(
      Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, code: 503 }))
    )
  })
})

// The recorded logs of the pinned range, served by the fake `EvmRpc` below.
const pinnedLogs = Schema.decodeUnknownSync(Schema.Array(EvmLog))(
  Schema.decodeUnknownSync(LogsBody)(Replay.load(fixtures, "alchemy", "getLogs").body).result
)

// A fake `EvmRpc`: `eth_blockNumber` reads `state.head`, `eth_getLogs` answers the pinned logs inside the range and
// records it in `state.ranges`, `eth_getBalance` answers `balanceAt(block)` and records the block in `state.samples`.
// The n-th `getLogs` or `getBalance` call (1-based) fails with `failAt.get(n)` when set, the n-th `blockNumber` call
// with `headFailAt.get(n)`. A fake service rather than a fake endpoint: `Pruned` cannot come from
// an HTTP reply on EVM.
const fakeRpc = (
  head: bigint,
  failAt: ReadonlyMap<number, JsonRpc.Reason> = new Map(),
  headFailAt: ReadonlyMap<number, JsonRpc.Reason> = new Map()
) => {
  const state = { head, heads: 0, ranges: new Array<readonly [bigint, bigint]>(), samples: new Array<bigint>() }
  const fail = (method: string, reason: JsonRpc.Reason) =>
    Effect.fail(new EvmRpc.EvmRpcError({ reason, method, endpoint: "fake", cause: new Error(reason._tag) }))
  const layer = Layer.succeed(
    EvmRpc.EvmRpc,
    EvmRpc.EvmRpc.of({
      network: EvmNetwork.make("Ethereum"),
      ...unused,
      chainId: Effect.die("unused"),
      getBlockByNumber: () => Effect.die("unused"),
      getBlockReceipts: () => Effect.die("unused"),
      traceTransaction: () => Effect.die("unused"),
      traceBlockByNumber: () => Effect.die("unused"),
      getCode: () => Effect.die("unused"),
      getTransactionByHash: () => Effect.die("unused"),
      getTransactionReceipt: () => Effect.die("unused"),
      sendRawTransaction: () => Effect.die("unused"),
      getTransactionCount: () => Effect.die("unused"),
      estimateGas: () => Effect.die("unused"),
      call: () => Effect.die("unused"),
      feeHistory: () => Effect.die("unused"),
      getBalance: ({ blockNumber }) =>
        Effect.suspend(() => {
          state.samples.push(blockNumber)
          const reason = failAt.get(state.samples.length)
          return reason === undefined ? Effect.succeed(balanceAt(blockNumber)) : fail("eth_getBalance", reason)
        }),
      blockNumber: Effect.suspend(() => {
        const reason = headFailAt.get(++state.heads)
        return reason === undefined ? Effect.succeed(state.head) : fail("eth_blockNumber", reason)
      }),
      getLogs: (filter) =>
        Effect.suspend(() => {
          state.ranges.push([filter.fromBlock, filter.toBlock])
          const reason = failAt.get(state.ranges.length)
          return reason === undefined
            ? Effect.succeed(
              pinnedLogs.filter((log) => log.blockNumber >= filter.fromBlock && log.blockNumber <= filter.toBlock)
            )
            : fail("eth_getLogs", reason)
        })
    })
  )
  return { layer, state }
}

const balanceAt = (block: bigint) => block * BigInt(10)

const streamFilter: Omit<EvmRpc.EvmLogsFilter, "fromBlock" | "toBlock"> = {
  addresses: [EUTBL, USTBL],
  topics: [TRANSFER]
}
const streamOptions = { filter: streamFilter, fromBlock: FROM, toBlock: TO }
// maxBlockRange 3 over the pinned range: four batches, the second without logs
const pinnedBatches = [[FROM, FROM + BigInt(2), 2], [FROM + BigInt(3), FROM + BigInt(5), 0], [
  FROM + BigInt(6),
  FROM + BigInt(8),
  1
], [TO, TO, 2]]

const bounds = (batches: ReadonlyArray<EvmIndexer.EvmIndexerBatch>) =>
  batches.map((batch) => [batch.fromBlock, batch.toBlock, batch.logs.length])

const collect = (options: Parameters<EvmIndexer.EvmIndexer["Service"]["streamLogs"]>[0]) =>
  Effect.gen(function*() {
    const batches = new Array<EvmIndexer.EvmIndexerBatch>()
    const exit = yield* (yield* EvmIndexer.EvmIndexer).streamLogs(options).pipe(
      Stream.runForEach((batch) => Effect.sync(() => batches.push(batch))),
      Effect.exit
    )
    return { batches, exit }
  })

describe("EvmIndexer.streamLogs", () => {
  it.effect("catches up in batches of maxBlockRange, empty ones included, and ends at toBlock", () => {
    const { layer, state } = fakeRpc(TO + BigInt(5))
    return provide(collect(streamOptions), layer, { confirmations: 0, maxBlockRange: 3 }).pipe(
      Effect.map(({ batches, exit }) => {
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(bounds(batches)).toStrictEqual(pinnedBatches)
        expect(batches.flatMap((batch) => batch.logs)).toStrictEqual(pinnedLogs)
        expect(state.ranges).toStrictEqual(pinnedBatches.map(([from, to]) => [from, to]))
        // one head read for the whole catch-up: the head is above toBlock
        expect(state.heads).toBe(1)
      })
    )
  })

  it.effect("emits a batch without logs", () => {
    const { layer } = fakeRpc(TO)
    const options = { ...streamOptions, fromBlock: FROM + BigInt(3), toBlock: FROM + BigInt(5) }
    return provide(collect(options), layer, { confirmations: 0 }).pipe(
      Effect.map(({ batches }) => expect(bounds(batches)).toStrictEqual([[FROM + BigInt(3), FROM + BigInt(5), 0]]))
    )
  })

  it.effect("is empty without a call when fromBlock > toBlock", () => {
    const { layer, state } = fakeRpc(TO)
    return provide(collect({ ...streamOptions, fromBlock: TO + BigInt(1) }), layer).pipe(
      Effect.map(({ batches }) => {
        expect(batches).toStrictEqual([])
        expect(state.ranges).toStrictEqual([])
      })
    )
  })

  for (const poll of [undefined, Schedule.spaced("1 minute")]) {
    it.effect(`polls the head every ${poll === undefined ? "10 seconds (default)" : "1 minute"} once caught up`, () =>
      Effect.gen(function*() {
        const wait = poll === undefined ? EvmIndexer.DEFAULT_POLL_INTERVAL : Duration.minutes(1)
        const { layer, state } = fakeRpc(FROM + BigInt(2))
        const batches = new Array<EvmIndexer.EvmIndexerBatch>()
        const options = { filter: streamOptions.filter, fromBlock: FROM, poll }
        const run = Effect.gen(function*() {
          yield* (yield* EvmIndexer.EvmIndexer).streamLogs(options).pipe(
            Stream.runForEach((batch) => Effect.sync(() => batches.push(batch)))
          )
        })
        yield* provide(run, layer, { confirmations: 0, maxBlockRange: 3 }).pipe(Effect.forkChild)
        yield* TestClock.adjust(0)
        expect(bounds(batches)).toStrictEqual(pinnedBatches.slice(0, 1))
        state.head = TO
        yield* TestClock.adjust(Duration.subtract(wait, Duration.millis(1)))
        expect(batches).toHaveLength(1)
        yield* TestClock.adjust(Duration.millis(1))
        expect(bounds(batches)).toStrictEqual(pinnedBatches)
        yield* TestClock.adjust(Duration.times(wait, 3))
        expect(batches).toHaveLength(4)
        expect(state.ranges).toHaveLength(4)
      }))
  }

  it.effect("backs off on an exponential poll while idle and starts it afresh after a batch", () =>
    Effect.gen(function*() {
      const { layer, state } = fakeRpc(FROM + BigInt(2))
      const options = { filter: streamOptions.filter, fromBlock: FROM, poll: Schedule.exponential("1 second") }
      yield* provide(collect(options), layer, { confirmations: 0, maxBlockRange: 3 }).pipe(Effect.forkChild)
      yield* TestClock.adjust(0)
      expect(state.heads).toBe(2)
      yield* TestClock.adjust("1 second")
      expect(state.heads).toBe(3)
      yield* TestClock.adjust("2 seconds")
      expect(state.heads).toBe(4)
      state.head = FROM + BigInt(5)
      yield* TestClock.adjust("3999 millis")
      expect(state.heads).toBe(4)
      yield* TestClock.adjust("1 milli")
      // the batch, then the next step's read: caught up again, the poll waits 1 second
      expect(state.ranges).toHaveLength(2)
      expect(state.heads).toBe(6)
      yield* TestClock.adjust("1 second")
      expect(state.heads).toBe(7)
    }))

  it.effect("stops a catch-up at the head it read and extends it on the next read", () =>
    Effect.gen(function*() {
      const { layer, state } = fakeRpc(FROM + BigInt(4))
      const options = { filter: streamOptions.filter, fromBlock: FROM, poll: Schedule.recurs(0) }
      const run = Effect.gen(function*() {
        yield* (yield* EvmIndexer.EvmIndexer).streamLogs(options).pipe(
          // the head moves past TO while the first batch is handled
          Stream.runForEach(() =>
            Effect.sync(() => {
              state.head = TO
            })
          )
        )
      })
      yield* provide(run, layer, { confirmations: 0, maxBlockRange: 3 })
      expect(state.ranges).toStrictEqual([[FROM, FROM + BigInt(2)], [FROM + BigInt(3), FROM + BigInt(4)], [
        FROM + BigInt(5),
        FROM + BigInt(7)
      ], [FROM + BigInt(8), TO]])
      expect(state.heads).toBe(3)
    }))

  it.effect("drains to the head and ends on Schedule.recurs(0)", () => {
    const { layer, state } = fakeRpc(FROM + BigInt(5))
    const options = { filter: streamOptions.filter, fromBlock: FROM, poll: Schedule.recurs(0) }
    return provide(collect(options), layer, { confirmations: 0, maxBlockRange: 3 }).pipe(
      Effect.map(({ batches, exit }) => {
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(bounds(batches)).toStrictEqual(pinnedBatches.slice(0, 2))
        // once for the catch-up, once more when it reaches the head
        expect(state.heads).toBe(2)
      })
    )
  })

  it.effect("retries a head failing with a transient reason while polling, with retry", () =>
    Effect.gen(function*() {
      const { layer, state } = fakeRpc(FROM + BigInt(2), new Map(), new Map([[3, new JsonRpc.Unavailable()]]))
      const options = { ...streamOptions, toBlock: FROM + BigInt(5), retry: Schedule.recurs(1) }
      const fiber = yield* provide(collect(options), layer, { confirmations: 0, maxBlockRange: 3 }).pipe(
        Effect.forkChild
      )
      yield* TestClock.adjust(0)
      state.head = FROM + BigInt(5)
      yield* TestClock.adjust(EvmIndexer.DEFAULT_POLL_INTERVAL)
      const { batches, exit } = yield* Fiber.join(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(bounds(batches)).toStrictEqual(pinnedBatches.slice(0, 2))
      expect(state.heads).toBe(4)
    }))

  it.effect("fails on a head failing while polling, without retry", () =>
    Effect.gen(function*() {
      const { layer, state } = fakeRpc(FROM + BigInt(2), new Map(), new Map([[3, new JsonRpc.Unavailable()]]))
      const fiber = yield* provide(collect(streamOptions), layer, { confirmations: 0, maxBlockRange: 3 }).pipe(
        Effect.forkChild
      )
      yield* TestClock.adjust(0)
      yield* TestClock.adjust(EvmIndexer.DEFAULT_POLL_INTERVAL)
      const { batches, exit } = yield* Fiber.join(fiber)
      expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Unavailable" } } })
      expect(batches).toHaveLength(1)
      expect(state.heads).toBe(3)
    }))

  it.effect("waits for toBlock to be confirmed", () =>
    Effect.gen(function*() {
      const { layer, state } = fakeRpc(TO - BigInt(1))
      const fiber = yield* provide(collect(streamOptions), layer, { confirmations: 0 }).pipe(Effect.forkChild)
      yield* TestClock.adjust(0)
      state.head = TO + BigInt(10)
      yield* TestClock.adjust(EvmIndexer.DEFAULT_POLL_INTERVAL)
      const { batches } = yield* Fiber.join(fiber)
      expect(bounds(batches)).toStrictEqual([[FROM, TO - BigInt(1), 3], [TO, TO, 2]])
    }))

  for (const reason of [new JsonRpc.Unavailable(), new JsonRpc.InvalidResponse(), new JsonRpc.Lagging()]) {
    it.effect(`retries a step failing with ${reason._tag} at the same block`, () => {
      const { layer, state } = fakeRpc(TO, new Map([[2, reason]]))
      return provide(collect({ ...streamOptions, retry: Schedule.recurs(1) }), layer, {
        confirmations: 0,
        maxBlockRange: 3
      }).pipe(Effect.map(({ batches, exit }) => {
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(bounds(batches)).toStrictEqual(pinnedBatches)
        expect(state.ranges[1]).toStrictEqual(state.ranges[2])
        expect(state.ranges).toHaveLength(5)
        // the retried step knows the head
        expect(state.heads).toBe(1)
      }))
    })
  }

  for (
    const reason of [
      new JsonRpc.Pruned(),
      new JsonRpc.Rejected(),
      new JsonRpc.WrongNetwork({ expected: "a", actual: "b" })
    ]
  ) {
    it.effect(`fails at once on ${reason._tag}, retry or not`, () => {
      const { layer, state } = fakeRpc(TO, new Map([[2, reason]]))
      return provide(collect({ ...streamOptions, retry: Schedule.recurs(5) }), layer, {
        confirmations: 0,
        maxBlockRange: 3
      }).pipe(Effect.map(({ batches, exit }) => {
        expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason } })
        expect(batches).toHaveLength(1)
        expect(state.ranges).toHaveLength(2)
      }))
    })
  }

  it.effect("retries a step whose lastConfirmedBlock fails with a transient reason at the same block", () => {
    const { layer, state } = fakeRpc(TO, new Map(), new Map([[1, new JsonRpc.Unavailable()]]))
    return provide(collect({ ...streamOptions, retry: Schedule.recurs(1) }), layer, {
      confirmations: 0,
      maxBlockRange: 3
    }).pipe(Effect.map(({ batches, exit }) => {
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(bounds(batches)).toStrictEqual(pinnedBatches)
      expect(state.ranges).toStrictEqual(pinnedBatches.map(([from, to]) => [from, to]))
      expect(state.heads).toBe(2)
    }))
  })

  it.effect("fails with the last error once the retry schedule is exhausted", () => {
    const { layer, state } = fakeRpc(
      TO,
      new Map<number, JsonRpc.Reason>([[2, new JsonRpc.Unavailable()], [3, new JsonRpc.Lagging()]])
    )
    return provide(collect({ ...streamOptions, retry: Schedule.recurs(1) }), layer, {
      confirmations: 0,
      maxBlockRange: 3
    }).pipe(Effect.map(({ batches, exit }) => {
      expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Lagging" } } })
      expect(batches).toHaveLength(1)
      expect(state.ranges).toHaveLength(3)
    }))
  })

  it.effect("fails on the first failure without retry", () => {
    const { layer, state } = fakeRpc(TO, new Map([[2, new JsonRpc.Unavailable()]]))
    return provide(collect(streamOptions), layer, { confirmations: 0, maxBlockRange: 3 }).pipe(
      Effect.map(({ batches, exit }) => {
        expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Unavailable" } } })
        expect(batches).toHaveLength(1)
        expect(state.ranges).toHaveLength(2)
      })
    )
  })
})

const FOUNDATION = EvmAddress.make("0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae")

const collectBalances = (options: EvmIndexer.EvmIndexerNativeBalanceOptions) =>
  Effect.gen(function*() {
    const samples = new Array<EvmIndexer.EvmNativeBalance>()
    const exit = yield* (yield* EvmIndexer.EvmIndexer).streamNativeBalance(options).pipe(
      Stream.runForEach((sample) => Effect.sync(() => samples.push(sample))),
      Effect.exit
    )
    return { samples, exit }
  })

const sampled = (...blocks: ReadonlyArray<bigint>) => blocks.map((block) => ({ block, balance: balanceAt(block) }))

describe("EvmIndexer.fetchNativeBalance", () => {
  it.effect("reads the balance at the block", () => {
    const { layer, state } = fakeRpc(TO)
    const fetch = Effect.gen(function*() {
      return yield* (yield* EvmIndexer.EvmIndexer).fetchNativeBalance({ address: FOUNDATION, block: FROM })
    })
    return provide(fetch, layer).pipe(Effect.map((balance) => {
      expect(balance).toBe(balanceAt(FROM))
      expect(state.samples).toStrictEqual([FROM])
    }))
  })
})

describe("EvmIndexer.fetchNativeBalances", () => {
  const fetch = (blocks: ReadonlyArray<bigint>, concurrency?: number) =>
    Effect.gen(function*() {
      return yield* (yield* EvmIndexer.EvmIndexer).fetchNativeBalances({ address: FOUNDATION, blocks, concurrency })
    })

  it.effect("reads each distinct block once and answers in the order of blocks", () => {
    const { layer, state } = fakeRpc(TO)
    const blocks = [TO, FROM, TO, FROM + BigInt(1)]
    return provide(fetch(blocks), layer).pipe(Effect.map((balances) => {
      expect(balances).toStrictEqual(blocks.map(balanceAt))
      expect(state.samples).toStrictEqual([TO, FROM, FROM + BigInt(1)])
    }))
  })

  it.effect("sends no request for an empty blocks", () => {
    const { layer, state } = fakeRpc(TO)
    return provide(fetch([]), layer).pipe(Effect.map((balances) => {
      expect(balances).toStrictEqual([])
      expect(state.samples).toStrictEqual([])
    }))
  })

  it.effect("reads one block at a time by default, and up to concurrency blocks at once", () =>
    Effect.gen(function*() {
      const blocks = [FROM, FROM + BigInt(1), FROM + BigInt(2)]
      for (const [concurrency, expected] of [[undefined, 1], [2, 2]] as const) {
        const fake = fakeRpc(TO)
        const flight = { now: 0, max: 0 }
        const counted = Layer.effect(
          EvmRpc.EvmRpc,
          Effect.map(Effect.service(EvmRpc.EvmRpc), (rpc) =>
            EvmRpc.EvmRpc.of({
              ...rpc,
              getBalance: (options) =>
                Effect.sync(() => flight.max = Math.max(flight.max, ++flight.now)).pipe(
                  Effect.andThen(Effect.yieldNow),
                  Effect.andThen(rpc.getBalance(options)),
                  Effect.ensuring(Effect.sync(() => flight.now--))
                )
            }))
        ).pipe(Layer.provide(fake.layer))
        expect(yield* provide(fetch(blocks, concurrency), counted)).toStrictEqual(blocks.map(balanceAt))
        expect(flight.max).toBe(expected)
      }
    }))
})

describe("EvmIndexer.streamNativeBalance", () => {
  const options = { address: FOUNDATION, fromBlock: FROM, toBlock: TO, step: 4 }

  it.effect("samples every step and ends at the last one not above toBlock", () => {
    const { layer, state } = fakeRpc(TO + BigInt(5))
    return provide(collectBalances(options), layer, { confirmations: 0 }).pipe(Effect.map(({ exit, samples }) => {
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(samples).toStrictEqual(sampled(FROM, FROM + BigInt(4), FROM + BigInt(8)))
      expect(state.heads).toBe(1)
    }))
  })

  it.effect("ends at toBlock when it is a sample, with step 1 sampling every block", () => {
    const { layer } = fakeRpc(TO)
    return provide(collectBalances({ ...options, fromBlock: TO - BigInt(2), step: 1 }), layer, { confirmations: 0 })
      .pipe(Effect.map(({ samples }) => expect(samples).toStrictEqual(sampled(TO - BigInt(2), TO - BigInt(1), TO))))
  })

  it.effect("samples fromBlock alone when toBlock equals it", () => {
    const { layer } = fakeRpc(TO)
    return provide(collectBalances({ ...options, toBlock: FROM }), layer, { confirmations: 0 }).pipe(
      Effect.map(({ samples }) => expect(samples).toStrictEqual(sampled(FROM)))
    )
  })

  it.effect("is empty without a call when fromBlock > toBlock", () => {
    const { layer, state } = fakeRpc(TO)
    return provide(collectBalances({ ...options, fromBlock: TO + BigInt(1) }), layer).pipe(
      Effect.map(({ samples }) => {
        expect(samples).toStrictEqual([])
        expect(state.samples).toStrictEqual([])
        expect(state.heads).toBe(0)
      })
    )
  })

  it.effect("fails with a SchemaError on a step that is not a positive safe integer", () =>
    Effect.gen(function*() {
      for (const step of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const { exit } = yield* provide(collectBalances({ ...options, step }), fakeRpc(TO).layer)
        const error = Result.getOrUndefined(Exit.findError(exit))
        expect(error).toBeInstanceOf(Schema.SchemaError)
        expect(error?.message).toContain(`at ["step"]`)
      }
    }))

  it.effect("waits for a sample above the confirmed head, then catches up to toBlock", () =>
    Effect.gen(function*() {
      const { layer, state } = fakeRpc(FROM + BigInt(5))
      const fiber = yield* provide(collectBalances(options), layer, { confirmations: 2 }).pipe(Effect.forkChild)
      yield* TestClock.adjust(0)
      // FROM + 4 is above the confirmed head FROM + 3
      expect(state.samples).toStrictEqual([FROM])
      state.head = TO + BigInt(2)
      yield* TestClock.adjust(EvmIndexer.DEFAULT_POLL_INTERVAL)
      const { exit, samples } = yield* Fiber.join(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(samples).toStrictEqual(sampled(FROM, FROM + BigInt(4), FROM + BigInt(8)))
    }))

  it.effect("drains to the head and ends on Schedule.recurs(0)", () => {
    const { layer } = fakeRpc(FROM + BigInt(5))
    const drain = { address: FOUNDATION, fromBlock: FROM, step: 4, poll: Schedule.recurs(0) }
    return provide(collectBalances(drain), layer, { confirmations: 0 }).pipe(Effect.map(({ exit, samples }) => {
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(samples).toStrictEqual(sampled(FROM, FROM + BigInt(4)))
    }))
  })

  it.effect("polls the head every DEFAULT_POLL_INTERVAL once caught up", () =>
    Effect.gen(function*() {
      const { layer, state } = fakeRpc(FROM)
      yield* provide(collectBalances({ ...options, step: 9 }), layer, { confirmations: 0 }).pipe(Effect.forkChild)
      yield* TestClock.adjust(0)
      expect(state.samples).toStrictEqual([FROM])
      state.head = TO
      yield* TestClock.adjust(Duration.subtract(EvmIndexer.DEFAULT_POLL_INTERVAL, Duration.millis(1)))
      expect(state.samples).toStrictEqual([FROM])
      yield* TestClock.adjust(Duration.millis(1))
      expect(state.samples).toStrictEqual([FROM, TO])
    }))

  it.effect("retries a sample failing with a transient reason at the same block", () => {
    const { layer, state } = fakeRpc(TO, new Map([[2, new JsonRpc.Unavailable()]]))
    return provide(collectBalances({ ...options, retry: Schedule.recurs(1) }), layer, { confirmations: 0 }).pipe(
      Effect.map(({ exit, samples }) => {
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(samples).toStrictEqual(sampled(FROM, FROM + BigInt(4), FROM + BigInt(8)))
        expect(state.samples).toStrictEqual([FROM, FROM + BigInt(4), FROM + BigInt(4), FROM + BigInt(8)])
      })
    )
  })

  it.effect("fails at once on Pruned, retry or not", () => {
    const { layer, state } = fakeRpc(TO, new Map([[2, new JsonRpc.Pruned()]]))
    return provide(collectBalances({ ...options, retry: Schedule.recurs(5) }), layer, { confirmations: 0 }).pipe(
      Effect.map(({ exit, samples }) => {
        expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Pruned" } } })
        expect(samples).toStrictEqual(sampled(FROM))
        expect(state.samples).toHaveLength(2)
      })
    )
  })
})

describe("EvmIndexer fetch retry", () => {
  const fetchLogs = (options?: FetchOptions) =>
    Effect.gen(function*() {
      return yield* (yield* EvmIndexer.EvmIndexer).fetchLogs(filter, options)
    }).pipe(Effect.exit)
  const fetchBalance = (options?: FetchOptions) =>
    Effect.gen(function*() {
      return yield* (yield* EvmIndexer.EvmIndexer).fetchNativeBalance({ address: EUTBL, block: FROM, ...options })
    }).pipe(Effect.exit)
  const ranges = pinnedBatches.map(([from, to]) => [from, to])

  it.effect("fetchLogs retries a range failing with a transient reason, without reading the others again", () => {
    const { layer, state } = fakeRpc(TO, new Map([[2, new JsonRpc.Unavailable()]]))
    return provide(fetchLogs({ retry: Schedule.recurs(1) }), layer, { maxBlockRange: 3 }).pipe(Effect.map((exit) => {
      expect(exit).toStrictEqual(Exit.succeed(pinnedLogs))
      expect(state.ranges).toStrictEqual([ranges[0], ranges[1], ...ranges.slice(1)])
    }))
  })

  it.effect("fetchLogs fails at once on a reason that is not transient", () => {
    const { layer, state } = fakeRpc(TO, new Map([[2, new JsonRpc.Pruned()]]))
    return provide(fetchLogs({ retry: Schedule.recurs(5) }), layer, { maxBlockRange: 3 }).pipe(Effect.map((exit) => {
      expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Pruned" } } })
      expect(state.ranges).toHaveLength(2)
    }))
  })

  it.effect("fetchLogs does not retry by default", () => {
    const { layer, state } = fakeRpc(TO, new Map([[2, new JsonRpc.Unavailable()]]))
    return provide(fetchLogs(), layer, { maxBlockRange: 3 }).pipe(Effect.map((exit) => {
      expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Unavailable" } } })
      expect(state.ranges).toHaveLength(2)
    }))
  })

  it.effect("fetchNativeBalance retries a transient reason", () => {
    const { layer, state } = fakeRpc(TO, new Map([[1, new JsonRpc.Lagging()]]))
    return provide(fetchBalance({ retry: Schedule.recurs(1) }), layer).pipe(Effect.map((exit) => {
      expect(exit).toStrictEqual(Exit.succeed(balanceAt(FROM)))
      expect(state.samples).toStrictEqual([FROM, FROM])
    }))
  })

  it.effect("fetchNativeBalance fails at once on a reason that is not transient", () => {
    const { layer, state } = fakeRpc(TO, new Map([[1, new JsonRpc.Pruned()]]))
    return provide(fetchBalance({ retry: Schedule.recurs(5) }), layer).pipe(Effect.map((exit) => {
      expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Pruned" } } })
      expect(state.samples).toStrictEqual([FROM])
    }))
  })

  it.effect("fetchNativeBalance does not retry by default", () => {
    const { layer, state } = fakeRpc(TO, new Map([[1, new JsonRpc.Unavailable()]]))
    return provide(fetchBalance(), layer).pipe(Effect.map((exit) => {
      expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Unavailable" } } })
      expect(state.samples).toStrictEqual([FROM])
    }))
  })
})

describe("EvmNetwork confirmations", () => {
  it("is a non-negative integer for every network, testnets as their mainnet", () => {
    for (const network of EvmNetwork.networks) {
      expect(Number.isSafeInteger(EvmNetwork.make(network).confirmations), network).toBe(true)
      expect(EvmNetwork.make(network).confirmations, network).toBeGreaterThanOrEqual(0)
    }
    expect(EvmNetwork.make("Ethereum").confirmations).toBe(64)
    expect(EvmNetwork.make("Sepolia").confirmations).toBe(64)
    expect(EvmNetwork.make("Arbitrum").confirmations).toBe(240)
  })

  it.effect("defaults to the confirmations of a custom network", () =>
    Effect.gen(function*() {
      return yield* (yield* EvmIndexer.EvmIndexer).lastConfirmedBlock
    }).pipe(
      Effect.provide(
        EvmIndexer.layer().pipe(Layer.provide(
          Layer.mock(EvmRpc.EvmRpc)({
            network: { name: "Scroll", chainId: EvmNetwork.EvmChainId.make(534352), confirmations: 7 },
            blockNumber: Effect.succeed(BigInt(100))
          })
        ))
      ),
      Effect.map((block) => expect(block).toBe(BigInt(93)))
    ))
})

describe("layerConfig", () => {
  const lastConfirmed = (env: Record<string, string>) =>
    Effect.gen(function*() {
      return yield* (yield* EvmIndexer.EvmIndexer).lastConfirmedBlock
    }).pipe(
      Effect.provide(
        EvmIndexer.layerConfig({ confirmations: Config.Int("ETHEREUM_CONFIRMATIONS") }).pipe(
          Layer.provide(
            Layer.mock(EvmRpc.EvmRpc)({
              network: EvmNetwork.make("Ethereum"),
              blockNumber: Effect.succeed(BigInt(100))
            })
          ),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
        )
      )
    )

  it.effect("builds from config", () =>
    Effect.gen(function*() {
      expect(yield* lastConfirmed({ ETHEREUM_CONFIRMATIONS: "10" })).toBe(BigInt(90))
    }))

  it.effect("fails with a ConfigError when a value is missing", () =>
    Effect.gen(function*() {
      expect(yield* Effect.flip(lastConfirmed({}))).toMatchObject({ _tag: "ConfigError" })
    }))
})
