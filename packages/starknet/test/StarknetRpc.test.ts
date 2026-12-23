import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import { StarknetEvent } from "@effect-blockchain/starknet/StarknetEvent"
import * as StarknetNetwork from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import type {
  StarknetDeployAccountTransaction,
  StarknetInvokeTransaction
} from "@effect-blockchain/starknet/StarknetTransaction"
import { StarknetTransactionHash } from "@effect-blockchain/starknet/StarknetTransactionHash"
import { assert, describe, expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as RpcMethods from "../src/internal/rpcMethods.ts"

type Reply = { readonly result: Schema.Json } | { readonly error: { code: number; message: string } } | Response
type Node = Record<
  string,
  (params: Schema.Json) => Reply
>

const TOKEN = StarknetAddress.make("0x" + "11".repeat(32))
const OTHER = StarknetAddress.make("0x" + "22".repeat(32))
const TX = StarknetTransactionHash.make("0x" + "cd".repeat(32))
const SN_MAIN = "0x534e5f4d41494e"

const baseEvent = {
  from_address: TOKEN,
  keys: ["0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9"],
  data: ["0x1", "0x2"],
  block_number: 10,
  block_hash: "0x" + "ab".repeat(32),
  transaction_hash: TX
}

const rawEvent = (overrides: { readonly [K in keyof typeof baseEvent]?: Schema.Json } = {}) => ({
  ...baseEvent,
  ...overrides
})

const defaults: Node = { starknet_chainId: () => ({ result: SN_MAIN }) }

// one fake fetch serving every endpoint, routed by host: `https://<name>.rpc.test/secret-key`, without retries
const setup = (nodes: Record<string, Node>, network: StarknetNetwork.StarknetNetworkInput = "Starknet") => {
  const calls: Array<string> = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const name = new URL(String(input)).hostname.split(".")[0]
    const body: { id: number; method: string; params: Schema.Json } = JSON.parse(
      await new Response(init?.body).text()
    )
    calls.push(`${name}:${body.method}`)
    const handler = nodes[name]?.[body.method] ?? defaults[body.method]
    const reply = handler === undefined
      ? { error: { code: -32601, message: "method not found" } }
      : handler(body.params)
    return reply instanceof Response ? reply : Response.json({ jsonrpc: "2.0", id: body.id, ...reply })
  }
  const names = Object.keys(nodes)
  if (!Arr.isReadonlyArrayNonEmpty(names)) throw new Error("setup needs at least one endpoint")
  const layer = StarknetRpc.layer({
    network,
    endpoints: Arr.map(names, (name) => ({ name, url: Redacted.make(`https://${name}.rpc.test/secret-key`) })),
    retries: 0
  }).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))
  const run = <A, E>(f: (rpc: StarknetRpc.StarknetRpc["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function*() {
      return yield* f(yield* StarknetRpc.StarknetRpc)
    }).pipe(Effect.provide(layer))
  return { calls, fetch, run }
}

const filter = { address: TOKEN, fromBlock: BigInt(10), toBlock: BigInt(20) }
const head = (block: number) => () => ({ result: block })

describe("StarknetEvent", () => {
  it("decodes a raw JSON-RPC event and normalizes felts", () => {
    const event = Schema.decodeUnknownSync(StarknetEvent)({ ...rawEvent(), event_index: 3 })
    expect(event.blockNumber).toBe(BigInt(10))
    expect(event.data).toStrictEqual(["0x" + "0".repeat(63) + "1", "0x" + "0".repeat(63) + "2"])
    expect(event.eventIndex).toBe(3)
    expect(event.transactionIndex).toBeUndefined()
  })

  it("rejects a pre-confirmed event and malformed fields", () => {
    for (const overrides of [{ block_number: null }, { block_hash: null }, { block_number: "0xa" }, { keys: ["x"] }]) {
      expect(() => Schema.decodeUnknownSync(StarknetEvent)(rawEvent(overrides))).toThrow()
    }
  })
})

describe("StarknetRpc", () => {
  it.effect("decodes chainId, blockNumber, getEvents and getTransactionReceipt", () => {
    const { run } = setup({
      a: {
        starknet_blockNumber: head(20),
        starknet_getEvents: () => ({ result: { events: [rawEvent()] } }),
        starknet_getTransactionReceipt: () => ({
          result: {
            transaction_hash: TX,
            block_number: 10,
            block_hash: baseEvent.block_hash,
            actual_fee: { amount: "0x2a", unit: "FRI" },
            execution_status: "REVERTED",
            finality_status: "ACCEPTED_ON_L2",
            revert_reason: "out of gas",
            events: [{ from_address: TOKEN, keys: ["0x1"], data: [] }]
          }
        })
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.chainId).toBe("SN_MAIN")
        expect(yield* rpc.blockNumber).toBe(BigInt(20))
        expect(yield* rpc.getEvents(filter)).toStrictEqual({
          events: [Schema.decodeUnknownSync(StarknetEvent)(rawEvent())],
          cursor: undefined
        })
        expect(yield* rpc.getTransactionReceipt({ transactionHash: TX })).toStrictEqual({
          transactionHash: TX,
          blockNumber: BigInt(10),
          blockHash: baseEvent.block_hash,
          actualFee: { amount: BigInt(42), unit: "FRI" },
          executionStatus: "REVERTED",
          events: [{ fromAddress: TOKEN, keys: ["0x" + "0".repeat(63) + "1"], data: [] }],
          // every field the library does not type, as the node returned it
          raw: { finality_status: "ACCEPTED_ON_L2", revert_reason: "out of gas" }
        })
      })
    )
  })

  it("a receipt encodes back to the fields the node returned", () => {
    const raw = {
      transaction_hash: TX,
      block_number: 10,
      block_hash: baseEvent.block_hash,
      actual_fee: { amount: "0x2a", unit: "WEI" },
      execution_status: "SUCCEEDED",
      type: "INVOKE",
      messages_sent: [],
      events: [{ from_address: TOKEN, keys: [baseEvent.block_hash], data: [] }]
    }
    const { result } = RpcMethods.getTransactionReceipt
    expect(Schema.encodeSync(result)(Schema.decodeUnknownSync(result)(raw))).toStrictEqual(raw)
  })

  it.effect("getTransactionStatus decodes the status and falls back past an endpoint without the transaction", () => {
    const notFound = () => ({ error: { code: 29, message: "Transaction hash not found" } })
    const known = setup({
      a: { starknet_getTransactionStatus: notFound },
      b: {
        starknet_getTransactionStatus: () => ({
          result: { finality_status: "ACCEPTED_ON_L2", execution_status: "REVERTED", failure_reason: "out of gas" }
        })
      }
    })
    const received = setup({
      a: { starknet_getTransactionStatus: () => ({ result: { finality_status: "RECEIVED" } }) }
    })
    // Madara answers a null execution status for a transaction it has only received
    const madara = setup({
      a: {
        starknet_getTransactionStatus: () => ({ result: { finality_status: "RECEIVED", execution_status: null } })
      }
    })
    // starknet-devnet answers a null reason for a transaction that did not revert
    const devnet = setup({
      a: {
        starknet_getTransactionStatus: () => ({
          result: { finality_status: "ACCEPTED_ON_L2", execution_status: "SUCCEEDED", failure_reason: null }
        })
      }
    })
    const unknown = setup({
      a: { starknet_getTransactionStatus: notFound },
      b: {
        starknet_getTransactionStatus: notFound
      }
    })
    // an endpoint refusing the request is an error, not an unknown transaction, wherever it comes in the order
    const failing = setup({ a: { starknet_getTransactionStatus: notFound }, b: {} })
    const refusedFirst = setup({ a: {}, b: { starknet_getTransactionStatus: notFound } })
    // an endpoint that is down says nothing about the transaction
    const down = () => ({ error: { code: 63, message: "An unexpected error occurred" } })
    const downLast = setup({
      a: { starknet_getTransactionStatus: notFound },
      b: { starknet_getTransactionStatus: down }
    })
    const allDown = setup({ a: { starknet_getTransactionStatus: down }, b: { starknet_getTransactionStatus: down } })
    const status = (rpc: StarknetRpc.StarknetRpc["Service"]) => rpc.getTransactionStatus({ transactionHash: TX })
    return Effect.gen(function*() {
      expect(yield* known.run(status)).toStrictEqual({
        finalityStatus: "ACCEPTED_ON_L2",
        executionStatus: "REVERTED",
        failureReason: "out of gas"
      })
      expect(known.calls.filter((call) => call.endsWith("starknet_getTransactionStatus"))).toHaveLength(2)
      expect(yield* received.run(status)).toStrictEqual({ finalityStatus: "RECEIVED" })
      expect(yield* madara.run(status)).toStrictEqual({ finalityStatus: "RECEIVED" })
      expect(yield* devnet.run(status)).toStrictEqual({
        finalityStatus: "ACCEPTED_ON_L2",
        executionStatus: "SUCCEEDED"
      })
      expect(yield* unknown.run(status)).toBeNull()
      expect(yield* Effect.flip(failing.run(status))).toMatchObject({ reason: { _tag: "Lagging" }, code: 29 })
      expect(yield* Effect.flip(refusedFirst.run(status))).toMatchObject({ reason: { _tag: "Lagging" }, code: 29 })
      expect(yield* downLast.run(status)).toBeNull()
      expect(yield* Effect.flip(allDown.run(status))).toMatchObject({ reason: { _tag: "Unavailable" }, code: 63 })
    })
  })

  it.effect("encodes getEvents params by name", () => {
    let params: Schema.Json = null
    const { run } = setup({
      a: {
        starknet_blockNumber: head(20),
        starknet_getEvents: (p) => {
          params = p
          return { result: { events: [] } }
        }
      }
    })
    return run((rpc) =>
      rpc.getEvents({ ...filter, keys: [["0xab"], []], chunkSize: 10 }).pipe(
        Effect.map(() =>
          expect(params).toStrictEqual({
            filter: {
              address: TOKEN,
              from_block: { block_number: 10 },
              to_block: { block_number: 20 },
              keys: [["0xab"], []],
              chunk_size: 10
            }
          })
        ),
        Effect.andThen(rpc.getEvents({ ...filter, keys: undefined })),
        // undefined is not JSON: the key is left out, the page size defaults to 1000
        Effect.map(() =>
          expect(params).toStrictEqual({
            filter: {
              address: TOKEN,
              from_block: { block_number: 10 },
              to_block: { block_number: 20 },
              chunk_size: 1000
            }
          })
        )
      )
    )
  })

  it.effect("returns a cursor tied to its endpoint and only asks that endpoint with it", () => {
    const tokens: Array<Schema.Json> = []
    const page = (p: Schema.Json) => {
      tokens.push(p)
      return { result: { events: [rawEvent()], continuation_token: "page-2" } }
    }
    const { calls, run } = setup({
      a: { starknet_blockNumber: () => new Response("down", { status: 503 }) },
      b: { starknet_blockNumber: head(20), starknet_getEvents: page }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        const first = yield* rpc.getEvents(filter)
        assert.isDefined(first.cursor)
        expect(first.cursor).toStrictEqual({ endpoint: "b", cursor: "page-2" })
        calls.length = 0
        yield* rpc.getEvents({ ...filter, cursor: first.cursor })
        expect(calls).toStrictEqual(["b:starknet_getEvents"])
        expect(tokens[1]).toMatchObject({ filter: { continuation_token: "page-2" } })
      })
    )
  })

  it.effect("does not fall back from a failed cursor", () => {
    const invalid = () => ({ error: { code: 33, message: "invalid continuation token" } })
    const { calls, run } = setup({ a: { starknet_blockNumber: head(20), starknet_getEvents: invalid }, b: {} })
    const cursor = StarknetRpc.StarknetEventsCursor.make({ endpoint: "a", cursor: "x" })
    return run((rpc) => Effect.flip(rpc.getEvents({ ...filter, cursor }))).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: 33, endpoint: "a" })
      expect(calls.every((call) => call.startsWith("a:"))).toBe(true)
    }))
  })

  it.effect("fails a cursor from an unknown endpoint without a request", () => {
    const { calls, run } = setup({ a: {} })
    const cursor = StarknetRpc.StarknetEventsCursor.make({ endpoint: "gone", cursor: "x" })
    return run((rpc) => Effect.flip(rpc.getEvents({ ...filter, cursor }))).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Rejected" }, endpoint: "gone" })
      assert.instanceOf(error.cause, Error)
      expect(error.cause.message).toBe("no endpoint named gone")
      expect(calls).toStrictEqual([])
    }))
  })

  it.effect("maps the chain error codes to reasons", () =>
    Effect.gen(function*() {
      const cases: Array<readonly [number, JsonRpc.CodeReason]> = [
        [63, "Unavailable"],
        [-32603, "Unavailable"],
        [-32005, "Unavailable"],
        [429, "Unavailable"],
        [24, "Lagging"],
        [29, "Lagging"],
        [31, "Rejected"]
      ]
      for (const [code, reason] of cases) {
        const { run } = setup({ a: { starknet_blockNumber: () => ({ error: { code, message: "no" } }) } })
        const error = yield* run((rpc) => Effect.flip(rpc.blockNumber))
        expect(error).toMatchObject({ reason: { _tag: reason }, code, method: "starknet_blockNumber", endpoint: "a" })
        expect(error.message).toBe(`starknet_blockNumber failed on a: ${reason} (${code})`)
      }
    }))

  it.effect("fails WrongNetwork on a network mismatch", () => {
    const { calls, run } = setup({ a: { starknet_chainId: () => ({ result: "0x534e5f5345504f4c4941" }) }, b: {} })
    return run((rpc) => Effect.flip(rpc.chainId)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({
        reason: { _tag: "WrongNetwork", expected: "SN_MAIN", actual: "SN_SEPOLIA" },
        method: "starknet_chainId",
        endpoint: "a"
      })
      expect(error.message).toBe("starknet_chainId failed on a: WrongNetwork")
      assert.instanceOf(error.cause, Error)
      expect(error.cause.message).toBe("expected chain ID SN_MAIN for Starknet, got SN_SEPOLIA")
      expect(calls).toStrictEqual(["a:starknet_chainId"])
    }))
  })

  it.effect("falls back to the next endpoint through the layer", () => {
    const { calls, run } = setup({
      a: { starknet_blockNumber: () => new Response("down", { status: 503 }) },
      b: { starknet_blockNumber: head(7) }
    })
    return run((rpc) => rpc.blockNumber).pipe(Effect.map((block) => {
      expect(block).toBe(BigInt(7))
      expect(calls).toStrictEqual([
        "a:starknet_chainId",
        "a:starknet_blockNumber",
        "b:starknet_chainId",
        "b:starknet_blockNumber"
      ])
    }))
  })

  it.effect("skips a lagging endpoint and remembers heads", () => {
    const events = () => ({ result: { events: [rawEvent()] } })
    const { calls, run } = setup({
      a: { starknet_blockNumber: head(15), starknet_getEvents: events },
      b: { starknet_blockNumber: head(30), starknet_getEvents: events }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect((yield* rpc.getEvents(filter)).events).toHaveLength(1)
        expect(calls).toStrictEqual([
          "a:starknet_chainId",
          "a:starknet_blockNumber",
          "b:starknet_chainId",
          "b:starknet_blockNumber",
          "b:starknet_getEvents"
        ])
        calls.length = 0
        yield* rpc.getEvents({ ...filter, toBlock: BigInt(12) })
        // a's known head 15 covers block 12: no starknet_blockNumber
        expect(calls).toStrictEqual(["a:starknet_getEvents"])
      })
    )
  })

  it.effect("returns Lagging when no endpoint reached toBlock", () =>
    setup({ a: { starknet_blockNumber: head(15) } }).run((rpc) => Effect.flip(rpc.getEvents(filter))).pipe(
      Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Lagging" }, method: "starknet_getEvents" }))
    ))

  it.effect("rejects pre-confirmed, out-of-range and foreign events", () =>
    Effect.gen(function*() {
      for (
        const bad of [
          { block_number: null, block_hash: null },
          { block_hash: null },
          { block_number: 9 },
          { block_number: 21 },
          { from_address: OTHER }
        ]
      ) {
        const { run } = setup({
          a: { starknet_blockNumber: head(20), starknet_getEvents: () => ({ result: { events: [rawEvent(bad)] } }) }
        })
        expect((yield* run((rpc) => Effect.flip(rpc.getEvents(filter)))).reason._tag, JSON.stringify(bad)).toBe(
          "InvalidResponse"
        )
      }
    }))

  describe("getBlockWithTxHashes", () => {
    const block = {
      block_number: 10,
      block_hash: baseEvent.block_hash,
      parent_hash: "0x1",
      timestamp: 1746611705,
      status: "ACCEPTED_ON_L2",
      transactions: [TX],
      sequencer_address: "0x2"
    }

    it.effect("decodes a confirmed block and sends the block number by name", () => {
      let params: Schema.Json = null
      const { run } = setup({
        a: {
          starknet_blockNumber: head(20),
          starknet_getBlockWithTxHashes: (p) => {
            params = p
            return { result: block }
          }
        }
      })
      return run((rpc) => rpc.getBlockWithTxHashes({ blockNumber: BigInt(10) })).pipe(Effect.map((decoded) => {
        expect(params).toStrictEqual({ block_id: { block_number: 10 } })
        expect(decoded).toStrictEqual({
          blockNumber: BigInt(10),
          blockHash: baseEvent.block_hash,
          parentHash: "0x" + "0".repeat(63) + "1",
          timestamp: BigInt(1746611705),
          status: "ACCEPTED_ON_L2",
          transactions: [TX]
        })
      }))
    })

    it.effect("returns Lagging on BLOCK_NOT_FOUND and below the head, without asking for the block", () =>
      Effect.gen(function*() {
        const notFound = setup({
          a: {
            starknet_blockNumber: head(20),
            starknet_getBlockWithTxHashes: () => ({ error: { code: 24, message: "Block not found" } })
          }
        })
        expect(yield* notFound.run((rpc) => Effect.flip(rpc.getBlockWithTxHashes({ blockNumber: BigInt(10) }))))
          .toMatchObject({ reason: { _tag: "Lagging" }, code: 24, method: "starknet_getBlockWithTxHashes" })

        const behind = setup({ a: { starknet_blockNumber: head(5) } })
        expect(yield* behind.run((rpc) => Effect.flip(rpc.getBlockWithTxHashes({ blockNumber: BigInt(10) }))))
          .toMatchObject({ reason: { _tag: "Lagging" }, method: "starknet_getBlockWithTxHashes" })
        expect(behind.calls).not.toContain("a:starknet_getBlockWithTxHashes")
      }))

    it.effect("rejects a pre-confirmed block", () =>
      Effect.gen(function*() {
        // the v0.9 pre-confirmed shape: no block hash, parent hash or status
        const { block_hash: _hash, parent_hash: _parent, status: _status, ...preConfirmed } = block
        for (const bad of [preConfirmed, { ...block, status: "PRE_CONFIRMED" }]) {
          const { run } = setup({
            a: { starknet_blockNumber: head(20), starknet_getBlockWithTxHashes: () => ({ result: bad }) }
          })
          expect((yield* run((rpc) => Effect.flip(rpc.getBlockWithTxHashes({ blockNumber: BigInt(10) })))).reason._tag)
            .toBe("InvalidResponse")
        }
      }))
  })

  describe("call", () => {
    const options = { contractAddress: TOKEN, entryPointSelector: "0x5", calldata: ["0x6"], blockNumber: BigInt(10) }
    const setupCall = (result: Schema.Json) => {
      const params = new Array<Schema.Json>()
      const { calls, run } = setup({
        a: {
          starknet_blockNumber: head(20),
          starknet_call: (p) => {
            params.push(p)
            return { result }
          }
        }
      })
      return { calls, params, run }
    }

    it.effect("call sends the request by name and returns the raw felts, padded", () => {
      const { params, run } = setupCall(["0x1", "0x2"])
      return run((rpc) => rpc.call(options)).pipe(Effect.map((felts) => {
        expect(params).toStrictEqual([{
          request: { contract_address: TOKEN, entry_point_selector: "0x5", calldata: ["0x6"] },
          block_id: { block_number: 10 }
        }])
        expect(felts).toStrictEqual(["0x" + "0".repeat(63) + "1", "0x" + "0".repeat(63) + "2"])
      }))
    })

    it.effect("returns Lagging below the head without calling", () => {
      const { calls, run } = setupCall(["0x1", "0x0"])
      return run((rpc) => Effect.flip(rpc.call({ ...options, blockNumber: BigInt(21) }))).pipe(
        Effect.map((error) => {
          expect(error).toMatchObject({ reason: { _tag: "Lagging" }, method: "starknet_call" })
          expect(calls).not.toContain("a:starknet_call")
        })
      )
    })
  })

  it.effect("makes no call for an empty range", () => {
    const { calls, run } = setup({ a: {} })
    return run((rpc) => rpc.getEvents({ ...filter, fromBlock: BigInt(21) })).pipe(Effect.map((page) => {
      expect(page).toStrictEqual({ events: [], cursor: undefined })
      expect(calls).toStrictEqual([])
    }))
  })

  it.effect("getNonce reads the nonce at a block tag, hash or number", () => {
    const params: Array<Schema.Json> = []
    const { run } = setup({
      a: { starknet_blockNumber: head(12), starknet_getNonce: (p) => (params.push(p), { result: "0x1f" }) }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getNonce({ address: TOKEN, blockTag: "pre_confirmed" })).toBe(BigInt(31))
        expect(yield* rpc.getNonce({ address: TOKEN, blockHash: "0xab" })).toBe(BigInt(31))
        expect(yield* rpc.getNonce({ address: TOKEN, blockNumber: BigInt(12) })).toBe(BigInt(31))
        expect(params).toStrictEqual([
          { block_id: "pre_confirmed", contract_address: TOKEN },
          { block_id: { block_hash: "0xab" }, contract_address: TOKEN },
          { block_id: { block_number: 12 }, contract_address: TOKEN }
        ])
        // a block number is only asked to an endpoint whose head has reached it
        const lagging = yield* Effect.flip(rpc.getNonce({ address: TOKEN, blockNumber: BigInt(13) }))
        expect(lagging).toMatchObject({ reason: { _tag: "Lagging" }, method: "starknet_getNonce" })
        expect(params).toHaveLength(3)
      })
    )
  })

  it.effect("getClassHashAt reads the class hash at a block tag, and an address without a contract is Rejected", () => {
    let params: Schema.Json = null
    const deployed = setup({ a: { starknet_getClassHashAt: (p) => (params = p, { result: "0x5b4b" }) } })
    const empty = setup({
      a: { starknet_getClassHashAt: () => ({ error: { code: 20, message: "Contract not found" } }) }
    })
    return Effect.gen(function*() {
      expect(yield* deployed.run((rpc) => rpc.getClassHashAt({ address: TOKEN, blockTag: "latest" }))).toBe(
        "0x" + "5b4b".padStart(64, "0")
      )
      expect(params).toStrictEqual({ block_id: "latest", contract_address: TOKEN })
      expect(yield* Effect.flip(empty.run((rpc) => rpc.getClassHashAt({ address: OTHER, blockTag: "pre_confirmed" }))))
        .toMatchObject({ reason: { _tag: "Rejected" }, code: 20, method: "starknet_getClassHashAt" })
    })
  })

  const resourceBounds = {
    l1Gas: { maxAmount: BigInt(1), maxPricePerUnit: BigInt(2) },
    l1DataGas: { maxAmount: BigInt(3), maxPricePerUnit: BigInt(4) },
    l2Gas: { maxAmount: BigInt(5), maxPricePerUnit: BigInt(6) }
  }
  const v3 = {
    version: "0x3",
    resource_bounds: {
      l1_gas: { max_amount: "0x1", max_price_per_unit: "0x2" },
      l2_gas: { max_amount: "0x5", max_price_per_unit: "0x6" },
      l1_data_gas: { max_amount: "0x3", max_price_per_unit: "0x4" }
    },
    tip: "0x0",
    paymaster_data: [],
    nonce_data_availability_mode: "L1",
    fee_data_availability_mode: "L1"
  }
  const invoke: StarknetInvokeTransaction = {
    type: "INVOKE",
    chainId: "SN_MAIN",
    senderAddress: TOKEN,
    calldata: ["0x1", "0xab"],
    nonce: BigInt(7),
    resourceBounds,
    tip: BigInt(0),
    signature: ["0xa", "0xb"]
  }
  const rawInvoke = {
    type: "INVOKE",
    sender_address: TOKEN,
    calldata: ["0x1", "0xab"],
    account_deployment_data: [],
    signature: ["0xa", "0xb"],
    nonce: "0x7",
    ...v3
  }
  const deployAccount: StarknetDeployAccountTransaction = {
    type: "DEPLOY_ACCOUNT",
    chainId: "SN_MAIN",
    classHash: "0xc1a55",
    contractAddressSalt: "0x5a17",
    constructorCalldata: ["0x9"],
    nonce: BigInt(0),
    resourceBounds,
    tip: BigInt(0),
    signature: []
  }
  const rawDeployAccount = {
    type: "DEPLOY_ACCOUNT",
    class_hash: "0xc1a55",
    contract_address_salt: "0x5a17",
    constructor_calldata: ["0x9"],
    signature: [],
    nonce: "0x0",
    ...v3
  }

  it.effect("estimateFee sends V3 transactions and decodes one estimate each", () => {
    const params: Array<Schema.Json> = []
    const estimate = {
      l1_gas_consumed: "0x0",
      l1_gas_price: "0x10",
      l1_data_gas_consumed: "0x80",
      l1_data_gas_price: "0x20",
      l2_gas_consumed: "0x1000",
      l2_gas_price: "0x30",
      overall_fee: "0x31000",
      unit: "FRI"
    }
    const { run } = setup({
      a: { starknet_estimateFee: (p) => (params.push(p), { result: [estimate, estimate] }) }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        const estimates = yield* rpc.estimateFee({
          transactions: [deployAccount, invoke],
          skipValidate: true,
          blockTag: "latest"
        })
        expect(estimates).toHaveLength(2)
        expect(estimates[0]).toStrictEqual({
          l1GasConsumed: BigInt(0),
          l1GasPrice: BigInt(16),
          l1DataGasConsumed: BigInt(128),
          l1DataGasPrice: BigInt(32),
          l2GasConsumed: BigInt(4096),
          l2GasPrice: BigInt(48),
          overallFee: BigInt(200704)
        })
        yield* rpc.estimateFee({ transactions: [invoke], blockTag: "pre_confirmed" })
        expect(params).toStrictEqual([
          { request: [rawDeployAccount, rawInvoke], simulation_flags: ["SKIP_VALIDATE"], block_id: "latest" },
          { request: [rawInvoke], simulation_flags: [], block_id: "pre_confirmed" }
        ])
      })
    )
  })

  it.effect("addInvokeTransaction and addDeployAccountTransaction submit the transaction", () => {
    const params: Array<Schema.Json> = []
    const { run } = setup({
      a: {
        starknet_addInvokeTransaction: (p) => (params.push(p), { result: { transaction_hash: "0xcd" } }),
        starknet_addDeployAccountTransaction: (p) => (params.push(p), {
          result: { transaction_hash: "0xef", contract_address: "0x22" }
        })
      },
      b: {
        starknet_addInvokeTransaction: () => ({ error: { code: 59, message: "A transaction with the same hash" } })
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.addInvokeTransaction({ transaction: invoke })).toBe("0x" + "cd".padStart(64, "0"))
        expect(yield* rpc.addDeployAccountTransaction({ transaction: deployAccount })).toStrictEqual({
          transactionHash: "0x" + "ef".padStart(64, "0"),
          contractAddress: "0x" + "22".padStart(64, "0")
        })
        expect(params).toStrictEqual([
          { invoke_transaction: rawInvoke },
          { deploy_account_transaction: rawDeployAccount }
        ])
      })
    )
  })

  it.effect("a refused transaction is Rejected with the spec's error code", () => {
    const { run } = setup({
      a: { starknet_addInvokeTransaction: () => ({ error: { code: 52, message: "Invalid transaction nonce" } }) }
    })
    return run((rpc) => Effect.flip(rpc.addInvokeTransaction({ transaction: invoke }))).pipe(
      Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: 52 }))
    )
  })
  describe("standard methods", () => {
    const HASH = "0x" + "ab".repeat(32)
    const felt = (value: number) => "0x" + value.toString(16).padStart(64, "0")
    const rawTransaction = { transaction_hash: TX, type: "INVOKE", version: "0x3", sender_address: TOKEN }
    const transactionWithHash = {
      transactionHash: TX,
      type: "INVOKE",
      raw: { version: "0x3", sender_address: TOKEN }
    }
    const header = {
      block_number: 10,
      block_hash: HASH,
      parent_hash: HASH,
      timestamp: 1700000000,
      status: "ACCEPTED_ON_L2",
      sequencer_address: "0x1"
    }
    const decodedHeader = {
      blockNumber: BigInt(10),
      blockHash: HASH,
      parentHash: HASH,
      timestamp: BigInt(1700000000),
      status: "ACCEPTED_ON_L2"
    }
    const estimate = {
      l1_gas_consumed: "0x1",
      l1_gas_price: "0x2",
      l1_data_gas_consumed: "0x3",
      l1_data_gas_price: "0x4",
      l2_gas_consumed: "0x5",
      l2_gas_price: "0x6",
      overall_fee: "0x7",
      unit: "WEI"
    }
    const decodedEstimate = {
      l1GasConsumed: BigInt(1),
      l1GasPrice: BigInt(2),
      l1DataGasConsumed: BigInt(3),
      l1DataGasPrice: BigInt(4),
      l2GasConsumed: BigInt(5),
      l2GasPrice: BigInt(6),
      overallFee: BigInt(7)
    }

    // one endpoint answering `replies`, recording the params of each method
    const recording = (replies: Record<string, Schema.Json>) => {
      const params: Record<string, Array<Schema.Json>> = {}
      const node: Node = { starknet_blockNumber: head(20) }
      for (const [method, result] of Object.entries(replies)) {
        node[method] = (p) => {
          ;(params[method] ??= []).push(p)
          return { result }
        }
      }
      return { params, ...setup({ a: node }) }
    }

    it.effect("reads the spec version, the head and the sync status", () => {
      const sync = {
        starting_block_hash: "0x1",
        starting_block_num: 1,
        current_block_hash: "0x2",
        current_block_num: 2,
        highest_block_hash: "0x3",
        highest_block_num: 3
      }
      const { run } = recording({
        starknet_specVersion: "0.10.2",
        starknet_blockHashAndNumber: { block_hash: "0xab", block_number: 20 },
        starknet_syncing: sync
      })
      return run((rpc) =>
        Effect.gen(function*() {
          expect(yield* rpc.specVersion).toBe("0.10.2")
          expect(yield* rpc.blockHashAndNumber).toStrictEqual({ blockHash: felt(0xab), blockNumber: BigInt(20) })
          expect(yield* rpc.syncing).toStrictEqual({
            startingBlockHash: felt(1),
            startingBlockNumber: BigInt(1),
            currentBlockHash: felt(2),
            currentBlockNumber: BigInt(2),
            highestBlockHash: felt(3),
            highestBlockNumber: BigInt(3)
          })
        })
      )
    })

    it.effect("reads a synced node's status as false", () =>
      recording({ starknet_syncing: false }).run((rpc) => rpc.syncing).pipe(
        Effect.map((status) => expect(status).toBe(false))
      ))

    it.effect("sends a block number, hash or tag, checking the head for a number only", () => {
      const { calls, params, run } = recording({ starknet_getBlockTransactionCount: 4 })
      return run((rpc) =>
        Effect.gen(function*() {
          expect(yield* rpc.getBlockTransactionCount({ blockNumber: BigInt(12) })).toBe(4)
          yield* rpc.getBlockTransactionCount({ blockHash: HASH })
          yield* rpc.getBlockTransactionCount({ blockTag: "l1_accepted" })
          expect(params.starknet_getBlockTransactionCount).toStrictEqual([
            { block_id: { block_number: 12 } },
            { block_id: { block_hash: HASH } },
            { block_id: "l1_accepted" }
          ])
          expect(calls.filter((call) => call === "a:starknet_blockNumber")).toHaveLength(1)
          const lagging = yield* Effect.flip(rpc.getBlockTransactionCount({ blockNumber: BigInt(21) }))
          expect(lagging).toMatchObject({ reason: { _tag: "Lagging" } })
        })
      )
    })

    it.effect("decodes a block with its transactions or receipts and a transaction by hash or index", () => {
      const { params, run } = recording({
        starknet_getBlockWithTxs: { ...header, transactions: [rawTransaction] },
        starknet_getBlockWithReceipts: {
          ...header,
          transactions: [{ transaction: { type: "INVOKE" }, receipt: { transaction_hash: TX } }]
        },
        starknet_getTransactionByHash: rawTransaction,
        starknet_getTransactionByBlockIdAndIndex: rawTransaction
      })
      return run((rpc) =>
        Effect.gen(function*() {
          expect(yield* rpc.getBlockWithTxs({ blockTag: "latest" })).toStrictEqual({
            ...decodedHeader,
            transactions: [transactionWithHash]
          })
          expect(yield* rpc.getBlockWithReceipts({ blockHash: HASH })).toStrictEqual({
            ...decodedHeader,
            transactions: [{ transaction: { type: "INVOKE" }, receipt: { transaction_hash: TX } }]
          })
          expect(yield* rpc.getTransactionByHash({ transactionHash: TX })).toStrictEqual(transactionWithHash)
          expect(yield* rpc.getTransactionByBlockIdAndIndex({ blockNumber: BigInt(10), index: 2 })).toStrictEqual(
            transactionWithHash
          )
          expect(params.starknet_getTransactionByHash).toStrictEqual([{ transaction_hash: TX }])
          expect(params.starknet_getTransactionByBlockIdAndIndex).toStrictEqual([
            { block_id: { block_number: 10 }, index: 2 }
          ])
        })
      )
    })

    it.effect("decodes a state update and filters it by contract", () => {
      const { params, run } = recording({
        starknet_getStateUpdate: {
          block_hash: HASH,
          old_root: "0x1",
          new_root: "0x2",
          state_diff: {
            storage_diffs: [{ address: TOKEN, storage_entries: [{ key: "0x5", value: "0x6" }] }],
            deprecated_declared_classes: ["0x7"],
            declared_classes: [{ class_hash: "0x8", compiled_class_hash: "0x9" }],
            replaced_classes: [{ contract_address: OTHER, class_hash: "0xa" }],
            deployed_contracts: [{ address: OTHER, class_hash: "0xb" }],
            nonces: [{ contract_address: TOKEN, nonce: "0xc" }]
          }
        }
      })
      return run((rpc) =>
        Effect.gen(function*() {
          expect(yield* rpc.getStateUpdate({ blockNumber: BigInt(10), contractAddresses: [TOKEN] })).toStrictEqual({
            blockHash: HASH,
            oldRoot: felt(1),
            newRoot: felt(2),
            stateDiff: {
              storageDiffs: [{ address: TOKEN, storageEntries: [{ key: felt(5), value: felt(6) }] }],
              deprecatedDeclaredClasses: [felt(7)],
              declaredClasses: [{ classHash: felt(8), compiledClassHash: felt(9) }],
              replacedClasses: [{ contractAddress: OTHER, classHash: felt(0xa) }],
              deployedContracts: [{ address: OTHER, classHash: felt(0xb) }],
              nonces: [{ contractAddress: TOKEN, nonce: BigInt(12) }]
            }
          })
          yield* rpc.getStateUpdate({ blockTag: "latest" })
          expect(params.starknet_getStateUpdate).toStrictEqual([
            { block_id: { block_number: 10 }, contract_addresses: [TOKEN] },
            { block_id: "latest" }
          ])
        })
      )
    })

    it.effect("sends the storage, class and proof reads by name", () => {
      const { params, run } = recording({
        starknet_getStorageAt: "0x2a",
        starknet_getClass: { sierra_program: ["0x1"], contract_class_version: "0.1.0" },
        starknet_getClassAt: { program: "AAAA" },
        starknet_getStorageProof: { global_roots: { block_hash: HASH } }
      })
      return run((rpc) =>
        Effect.gen(function*() {
          expect(yield* rpc.getStorageAt({ address: TOKEN, key: "0x5", blockTag: "pre_confirmed" })).toBe(felt(42))
          expect(yield* rpc.getClass({ classHash: "0xc1a55", blockTag: "latest" })).toStrictEqual({
            sierra_program: ["0x1"],
            contract_class_version: "0.1.0"
          })
          expect(yield* rpc.getClassAt({ address: TOKEN, blockHash: HASH })).toStrictEqual({ program: "AAAA" })
          yield* rpc.getStorageProof({
            blockTag: "latest",
            contractsStorageKeys: [{ contractAddress: TOKEN, storageKeys: ["0x1"] }]
          })
          expect(params).toMatchObject({
            starknet_getStorageAt: [{ contract_address: TOKEN, key: "0x5", block_id: "pre_confirmed" }],
            starknet_getClass: [{ block_id: "latest", class_hash: "0xc1a55" }],
            starknet_getClassAt: [{ block_id: { block_hash: HASH }, contract_address: TOKEN }],
            starknet_getStorageProof: [{
              block_id: "latest",
              contracts_storage_keys: [{ contract_address: TOKEN, storage_keys: ["0x1"] }]
            }]
          })
          // the optional lists that are not set are not sent
          expect(Object.keys(params.starknet_getStorageProof[0] as object)).toStrictEqual([
            "block_id",
            "contracts_storage_keys"
          ])
        })
      )
    })

    it.effect("reads the status and fee of L1 to L2 messages", () => {
      const L1_HASH = "0x" + "12".repeat(32)
      const L1_ADDRESS = "0x" + "34".repeat(20)
      const { params, run } = recording({
        starknet_getMessagesStatus: [{
          transaction_hash: TX,
          finality_status: "ACCEPTED_ON_L2",
          execution_status: "REVERTED",
          failure_reason: "boom"
        }],
        starknet_estimateMessageFee: estimate
      })
      return run((rpc) =>
        Effect.gen(function*() {
          expect(yield* rpc.getMessagesStatus({ l1TransactionHash: L1_HASH })).toStrictEqual([{
            transactionHash: TX,
            finalityStatus: "ACCEPTED_ON_L2",
            executionStatus: "REVERTED",
            failureReason: "boom"
          }])
          expect(
            yield* rpc.estimateMessageFee({
              fromAddress: L1_ADDRESS,
              toAddress: TOKEN,
              entryPointSelector: "0x99",
              payload: ["0x1"],
              blockTag: "latest"
            })
          ).toStrictEqual(decodedEstimate)
          expect(params.starknet_getMessagesStatus).toStrictEqual([{ transaction_hash: L1_HASH }])
          expect(params.starknet_estimateMessageFee).toStrictEqual([{
            message: { from_address: L1_ADDRESS, to_address: TOKEN, entry_point_selector: "0x99", payload: ["0x1"] },
            block_id: "latest"
          }])
        })
      )
    })

    it.effect("reads traces and simulates transactions with their flags", () => {
      const trace = { type: "INVOKE", execute_invocation: { revert_reason: "no" }, execution_resources: {} }
      const { params, run } = recording({
        starknet_traceTransaction: trace,
        starknet_traceBlockTransactions: [{ transaction_hash: TX, trace_root: trace }],
        starknet_simulateTransactions: [{ transaction_trace: trace, fee_estimation: estimate }]
      })
      return run((rpc) =>
        Effect.gen(function*() {
          expect(yield* rpc.traceTransaction({ transactionHash: TX })).toStrictEqual(trace)
          expect(yield* rpc.traceBlockTransactions({ blockNumber: BigInt(10) })).toStrictEqual([
            { transactionHash: TX, trace }
          ])
          expect(
            yield* rpc.simulateTransactions({
              transactions: [invoke],
              skipValidate: true,
              skipFeeCharge: true,
              blockTag: "latest"
            })
          ).toStrictEqual([{ trace, feeEstimate: decodedEstimate }])
          yield* rpc.simulateTransactions({ transactions: [deployAccount], blockTag: "latest" })
          expect(params.starknet_simulateTransactions).toStrictEqual([
            { block_id: "latest", transactions: [rawInvoke], simulation_flags: ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"] },
            { block_id: "latest", transactions: [rawDeployAccount], simulation_flags: [] }
          ])
        })
      )
    })

    it.effect("addDeclareTransaction submits a V3 DECLARE with its class", () => {
      const contractClass = { sierra_program: ["0x1"], contract_class_version: "0.1.0", entry_points_by_type: {} }
      const { params, run } = recording({
        starknet_addDeclareTransaction: { transaction_hash: TX, class_hash: "0xc1a55" }
      })
      return run((rpc) =>
        rpc.addDeclareTransaction({
          transaction: {
            type: "DECLARE",
            chainId: "SN_MAIN",
            senderAddress: TOKEN,
            compiledClassHash: "0xcafe",
            contractClass,
            nonce: BigInt(7),
            resourceBounds,
            tip: BigInt(0),
            signature: ["0xa", "0xb"]
          }
        })
      ).pipe(Effect.map((declared) => {
        expect(declared).toStrictEqual({ transactionHash: TX, classHash: felt(0xc1a55) })
        expect(params.starknet_addDeclareTransaction).toStrictEqual([{
          declare_transaction: {
            type: "DECLARE",
            sender_address: TOKEN,
            compiled_class_hash: "0xcafe",
            contract_class: contractClass,
            account_deployment_data: [],
            signature: ["0xa", "0xb"],
            nonce: "0x7",
            ...v3
          }
        }])
      }))
    })
  })
})

describe("layerConfig", () => {
  const endpoints = Config.all([Config.all({ name: Config.succeed("a"), url: Config.Redacted("STARKNET_RPC_URL") })])
  const run = (env: Record<string, string>) => {
    const { calls, fetch } = setup({ a: { starknet_blockNumber: head(20) } })
    const layer = StarknetRpc.layerConfig({
      network: Config.succeed("Starknet"),
      endpoints,
      retries: Config.succeed(0)
    }).pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
    )
    return {
      calls,
      effect: Effect.gen(function*() {
        return yield* (yield* StarknetRpc.StarknetRpc).blockNumber
      }).pipe(Effect.provide(layer))
    }
  }

  it.effect("builds from config", () =>
    Effect.gen(function*() {
      const { calls, effect } = run({ STARKNET_RPC_URL: "https://a.rpc.test/secret-key" })
      expect(yield* effect).toStrictEqual(BigInt(20))
      expect(calls.length).toBeGreaterThan(0)
    }))

  it.effect("fails with a ConfigError when a value is missing", () =>
    Effect.gen(function*() {
      const { calls, effect } = run({})
      expect(yield* Effect.flip(effect)).toMatchObject({ _tag: "ConfigError" })
      expect(calls).toStrictEqual([])
    }))

  it("keeps the endpoint url redacted", () => {
    StarknetRpc.layerConfig({
      network: Config.succeed("Starknet"),
      // @ts-expect-error a plain string url is rejected
      endpoints: Config.all([Config.all({ name: Config.succeed("a"), url: Config.String("STARKNET_RPC_URL") })])
    })
  })
})

describe("StarknetRpc.request", () => {
  const version = JsonRpc.method({ name: "juno_version", params: Schema.Undefined, result: Schema.String })
  const storageAt = JsonRpc.method({
    name: "starknet_getStorageAt",
    params: Schema.Struct({ contract_address: Schema.String, key: Schema.String, block_id: Schema.Literal("latest") }),
    result: Schema.String
  })

  it.effect("sends no params when they encode to undefined, and falls back on a JSON-RPC error", () => {
    let params: Schema.Json | undefined = null
    const { calls, run } = setup({
      a: {},
      b: {
        juno_version: (p) => {
          params = p
          return { result: "0.14.0" }
        }
      }
    })
    return run((rpc) => rpc.request(version, undefined)).pipe(Effect.map((result) => {
      expect(result).toBe("0.14.0")
      expect(params).toBeUndefined()
      expect(calls).toStrictEqual(["a:starknet_chainId", "a:juno_version", "b:starknet_chainId", "b:juno_version"])
    }))
  })

  it.effect("fails with the reason of the Starknet error code", () => {
    const { run } = setup({ a: { starknet_getStorageAt: () => ({ error: { code: 63, message: "unexpected" } }) } })
    return run((rpc) =>
      Effect.flip(rpc.request(storageAt, { contract_address: TOKEN, key: "0x1", block_id: "latest" }))
    ).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, method: "starknet_getStorageAt", code: 63 })
    }))
  })

  it.effect("requestAt fails Lagging when no endpoint reached the block", () => {
    const { calls, run } = setup({
      a: { starknet_blockNumber: head(5), starknet_getStorageAt: () => ({ result: "0x0" }) }
    })
    return run((rpc) =>
      Effect.flip(rpc.requestAt(storageAt, { contract_address: TOKEN, key: "0x1", block_id: "latest" }, BigInt(10)))
    ).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Lagging", head: BigInt(5), toBlock: BigInt(10) } })
      expect(calls).toStrictEqual(["a:starknet_chainId", "a:starknet_blockNumber"])
    }))
  })
})

describe("custom network", () => {
  // a devnet started with `--chain-id SN_DEVNET`: "SN_DEVNET" as a felt
  const DEVNET = { ...StarknetNetwork.make("StarknetSepolia"), name: "Devnet", chainId: "SN_DEVNET" }
  const devnet = () => ({ result: "0x534e5f4445564e4554" })

  it.effect("checks endpoints against the chain ID of a custom network", () => {
    const { run } = setup({ a: { starknet_chainId: devnet } }, DEVNET)
    return run((rpc) =>
      Effect.gen(function*() {
        expect(rpc.network).toStrictEqual(DEVNET)
        expect(yield* rpc.chainId).toBe("SN_DEVNET")
      })
    )
  })

  it.effect("fails WrongNetwork with the custom chain ID and name", () => {
    const { run } = setup({ a: {} }, DEVNET)
    return run((rpc) => Effect.flip(rpc.chainId)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "WrongNetwork", expected: "SN_DEVNET", actual: "SN_MAIN" } })
      expect(error.cause).toMatchObject({ message: "expected chain ID SN_DEVNET for Devnet, got SN_MAIN" })
    }))
  })
})
