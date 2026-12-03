import type * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import { StarknetEvent } from "@effect-blockchain/starknet/StarknetEvent"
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
const setup = (nodes: Record<string, Node>) => {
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
    network: "Starknet",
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

  it.effect("getNonce reads the nonce at a block tag", () => {
    let params: Schema.Json = null
    const { run } = setup({ a: { starknet_getNonce: (p) => (params = p, { result: "0x1f" }) } })
    return run((rpc) => rpc.getNonce({ address: TOKEN, blockTag: "pre_confirmed" })).pipe(Effect.map((nonce) => {
      expect(nonce).toBe(BigInt(31))
      expect(params).toStrictEqual({ block_id: "pre_confirmed", contract_address: TOKEN })
    }))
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
