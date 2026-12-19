import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import { EvmLog } from "@effect-blockchain/evm/EvmLog"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import { EvmTransactionReceipt, totalFee } from "@effect-blockchain/evm/EvmTransaction"
import { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Metric from "effect/Metric"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"

type Reply = { readonly result: Schema.Json } | { readonly error: { code: number; message: string } } | Response
type Node = Record<string, (params: ReadonlyArray<Schema.Json>) => Reply>

const TOKEN = EvmAddress.make("0x1111111111111111111111111111111111111111")
const OTHER = EvmAddress.make("0x2222222222222222222222222222222222222222")

const baseLog = {
  address: TOKEN,
  topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"],
  data: "0x",
  blockNumber: "0xa",
  blockHash: "0x" + "ab".repeat(32),
  transactionHash: "0x" + "cd".repeat(32),
  transactionIndex: "0x0",
  logIndex: "0x0",
  removed: false
}

const rawLog = (overrides: { readonly [K in keyof typeof baseLog]?: Schema.Json } = {}) => ({
  ...baseLog,
  ...overrides
})

const defaults: Node = { eth_chainId: () => ({ result: "0x1" }) }

// one fake fetch serving every endpoint, routed by host: `https://<name>.rpc.test/secret-key`
// no retries by default: a 503 falls back at once
const setup = (nodes: Record<string, Node>, retries = 0, network: EvmNetwork.EvmNetworkInput = "Ethereum") => {
  const calls: Array<string> = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const name = new URL(String(input)).hostname.split(".")[0]
    const body: { id: number; method: string; params: ReadonlyArray<Schema.Json> } = JSON.parse(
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
  const layer = EvmRpc.layer({
    network,
    endpoints: Arr.map(names, (name) => ({ name, url: Redacted.make(`https://${name}.rpc.test/secret-key`) })),
    retries,
    retryDelay: "1 millis"
  }).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))
  const run = <A, E>(f: (rpc: EvmRpc.EvmRpc["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function*() {
      return yield* f(yield* EvmRpc.EvmRpc)
    }).pipe(Effect.provide(layer))
  return { calls, fetch, run }
}

const filter: EvmRpc.EvmLogsFilter = { addresses: [TOKEN], fromBlock: BigInt(10), toBlock: BigInt(20) }
const head = (block: number) => () => ({ result: `0x${block.toString(16)}` })

describe("EvmLog", () => {
  it("decodes a raw JSON-RPC log, hex quantities included", () => {
    const log = Schema.decodeUnknownSync(EvmLog)(rawLog({ blockNumber: "0x1B4", logIndex: "0x10" }))
    expect(log.blockNumber).toBe(BigInt(436))
    expect(log.logIndex).toBe(16)
    expect(log.transactionIndex).toBe(0)
  })

  it("rejects a pending log and malformed quantities", () => {
    for (const overrides of [{ blockNumber: null }, { logIndex: "16" }, { blockNumber: "0x" }]) {
      expect(() => Schema.decodeUnknownSync(EvmLog)(rawLog(overrides))).toThrow()
    }
  })
})

describe("EvmRpc", () => {
  it.effect("decodes chainId, blockNumber and getLogs", () => {
    const { run } = setup({ a: { eth_blockNumber: head(20), eth_getLogs: () => ({ result: [rawLog()] }) } })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.chainId).toBe(EvmNetwork.make("Ethereum").chainId)
        expect(yield* rpc.blockNumber).toBe(BigInt(20))
        const logs = yield* rpc.getLogs(filter)
        expect(logs).toStrictEqual([Schema.decodeUnknownSync(EvmLog)(rawLog())])
      })
    )
  })

  it.effect("encodes getLogs params as hex quantities", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { run } = setup({
      a: {
        eth_blockNumber: head(20),
        eth_getLogs: (p) => {
          params = p
          return { result: [] }
        }
      }
    })
    return run((rpc) =>
      rpc.getLogs({ ...filter, addresses: [TOKEN, OTHER], topics: [null, [EvmHexData.make("0xab")]] }).pipe(
        Effect.map(() =>
          expect(params).toStrictEqual([{
            address: [TOKEN, OTHER],
            fromBlock: "0xa",
            toBlock: "0x14",
            topics: [null, ["0xab"]]
          }])
        ),
        Effect.andThen(rpc.getLogs({ ...filter, topics: undefined })),
        // undefined is not JSON: the key is left out, and a single address is still sent as an array
        Effect.map(() => expect(params).toStrictEqual([{ address: [TOKEN], fromBlock: "0xa", toBlock: "0x14" }]))
      )
    )
  })

  it.effect("encodes the transaction methods' params and decodes their results", () => {
    const sent: Record<string, ReadonlyArray<Schema.Json>> = {}
    const answer = (method: string, result: Schema.Json) => (params: ReadonlyArray<Schema.Json>) => {
      sent[method] = params
      return { result }
    }
    const hash = EvmTransactionHash.make("0x" + "cd".repeat(32))
    const { run } = setup({
      a: {
        eth_sendRawTransaction: answer("send", hash),
        eth_getTransactionCount: answer("count", "0x2a"),
        eth_estimateGas: answer("gas", "0x5208"),
        // no percentile requested: geth leaves `reward` out
        eth_feeHistory: answer("fees", { oldestBlock: "0xa", baseFeePerGas: ["0x7", "0x8"], gasUsedRatio: [0.5] }),
        eth_getTransactionByHash: answer("transaction", {
          hash,
          from: TOKEN,
          to: null,
          nonce: "0x2a",
          value: "0x0",
          input: "0x",
          gas: "0x5208",
          blockNumber: null,
          blockHash: null,
          transactionIndex: null
        })
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.sendRawTransaction({ signed: EvmHexData.make("0x02ab") })).toBe(hash)
        expect(yield* rpc.getTransactionCount({ address: TOKEN, blockTag: "latest" })).toBe(BigInt(42))
        expect(yield* rpc.estimateGas({ from: TOKEN, to: OTHER, data: EvmHexData.make("0xab") })).toBe(BigInt(21000))
        expect(yield* rpc.feeHistory({ blockCount: 1, newestBlock: "pending", rewardPercentiles: [] })).toStrictEqual({
          oldestBlock: BigInt(10),
          baseFeePerGas: [BigInt(7), BigInt(8)],
          gasUsedRatio: [0.5]
        })
        // a pending contract creation
        expect(yield* rpc.getTransactionByHash({ hash })).toMatchObject({
          to: null,
          nonce: BigInt(42),
          blockNumber: null
        })
        expect(sent).toStrictEqual({
          send: ["0x02ab"],
          count: [TOKEN, "latest"],
          gas: [{ from: TOKEN, to: OTHER, data: "0xab" }],
          fees: ["0x1", "pending", []],
          transaction: [hash]
        })
      })
    )
  })

  it.effect("rejects a refused transaction with the node's message, after every endpoint", () => {
    const refuse = () => ({ error: { code: -32000, message: "nonce too low" } })
    const { calls, run } = setup({ a: { eth_sendRawTransaction: refuse }, b: { eth_sendRawTransaction: refuse } })
    return run((rpc) => Effect.flip(rpc.sendRawTransaction({ signed: EvmHexData.make("0x02ab") }))).pipe(
      Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: -32000, endpoint: "b" })
        expect(error.cause).toMatchObject({ errors: [{}, { cause: { message: "nonce too low" } }] })
        expect(calls.filter((call) => call.endsWith("eth_sendRawTransaction"))).toHaveLength(2)
      })
    )
  })

  it.effect("encodes call params, decodes its data and falls back on a revert", () => {
    const sent: Array<ReadonlyArray<Schema.Json>> = []
    const revert = (params: ReadonlyArray<Schema.Json>) => {
      sent.push(params)
      return { error: { code: 3, message: "execution reverted", data: "0x08c379a0" } }
    }
    const { calls, run } = setup({
      a: { eth_call: revert },
      b: {
        eth_call: (params) => {
          sent.push(params)
          return { result: "0x" + "AB".repeat(32) }
        }
      }
    })
    const data = EvmHexData.make("0x313ce567")
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.call({ to: OTHER, data, blockTag: "latest" })).toBe("0x" + "ab".repeat(32))
        expect(sent).toStrictEqual([[{ to: OTHER, data }, "latest"], [{ to: OTHER, data }, "latest"]])
        expect(calls).toStrictEqual(["a:eth_chainId", "a:eth_call", "b:eth_chainId", "b:eth_call"])
      })
    ).pipe(
      Effect.andThen(
        setup({ a: { eth_call: revert }, b: { eth_call: revert } }).run((rpc) =>
          Effect.flip(rpc.call({ to: OTHER, data, from: TOKEN, blockTag: "pending" }))
        )
      ),
      Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: 3, endpoint: "b" })
        expect(error.cause).toMatchObject({ errors: [{}, { cause: { message: "execution reverted" } }] })
        expect(sent[sent.length - 1]).toStrictEqual([{ from: TOKEN, to: OTHER, data }, "pending"])
      })
    )
  })

  it.effect("does not fall back on an unknown transaction, and rejects a receipt without a status", () => {
    const { calls, run } = setup({
      a: {
        eth_getTransactionReceipt: (params) => ({
          result: params[0] === "0x" + "cd".repeat(32) ? null : { root: "0x" + "ab".repeat(32) }
        })
      },
      b: { eth_getTransactionReceipt: () => ({ result: null }) }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getTransactionReceipt({ hash: EvmTransactionHash.make("0x" + "cd".repeat(32)) })).toBeNull()
        expect(calls).toStrictEqual(["a:eth_chainId", "a:eth_getTransactionReceipt"])
        // a's reply does not decode: InvalidResponse falls back to b
        expect(yield* rpc.getTransactionReceipt({ hash: EvmTransactionHash.make("0x" + "ef".repeat(32)) })).toBeNull()
        expect(calls.slice(2)).toStrictEqual([
          "a:eth_getTransactionReceipt",
          "b:eth_chainId",
          "b:eth_getTransactionReceipt"
        ])
      })
    )
  })

  it.effect("maps the chain error codes to reasons", () =>
    Effect.gen(function*() {
      const cases: Array<readonly [number, JsonRpc.CodeReason]> = [
        [-32005, "Unavailable"],
        [-32603, "Unavailable"],
        [-32007, "Unavailable"],
        [-1, "Unavailable"],
        [429, "Unavailable"],
        [-32602, "Rejected"]
      ]
      for (const [code, reason] of cases) {
        const { run } = setup({ a: { eth_blockNumber: () => ({ error: { code, message: "no" } }) } })
        expect(yield* run((rpc) => Effect.flip(rpc.blockNumber))).toMatchObject({ reason: { _tag: reason }, code })
      }
    }))

  it.effect("matches a reason with catchReason", () => {
    const { run } = setup({ a: { eth_chainId: () => ({ result: "0x89" }) } })
    return run((rpc) =>
      rpc.chainId.pipe(
        Effect.map(String),
        Effect.catchReason("EvmRpcError", "WrongNetwork", (reason) => Effect.succeed(reason.actual))
      )
    ).pipe(Effect.map((actual) => expect(actual).toBe("137")))
  })

  it.effect("fails WrongNetwork on a network mismatch", () => {
    const { calls, run } = setup({ a: { eth_chainId: () => ({ result: "0x89" }) } })
    return run((rpc) => Effect.flip(rpc.chainId)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({
        reason: { _tag: "WrongNetwork", expected: "1", actual: "137" },
        method: "eth_chainId",
        endpoint: "a"
      })
      expect(error.message).toBe("eth_chainId failed on a: WrongNetwork")
      expect(calls).toStrictEqual(["a:eth_chainId"])
    }))
  })

  it.effect("falls back to the next endpoint through the layer", () => {
    const { calls, run } = setup({
      a: { eth_blockNumber: () => new Response("down", { status: 503 }) },
      b: { eth_blockNumber: head(7) }
    })
    return run((rpc) => rpc.blockNumber).pipe(Effect.map((block) => {
      expect(block).toBe(BigInt(7))
      expect(calls).toStrictEqual(["a:eth_chainId", "a:eth_blockNumber", "b:eth_chainId", "b:eth_blockNumber"])
    }))
  })

  it.effect("skips a lagging endpoint and remembers heads", () => {
    const logs = () => ({ result: [rawLog()] })
    const { calls, run } = setup({
      a: { eth_blockNumber: head(15), eth_getLogs: logs },
      b: { eth_blockNumber: head(30), eth_getLogs: logs }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getLogs(filter)).toHaveLength(1)
        expect(calls).toStrictEqual([
          "a:eth_chainId",
          "a:eth_blockNumber",
          "b:eth_chainId",
          "b:eth_blockNumber",
          "b:eth_getLogs"
        ])
        calls.length = 0
        yield* rpc.getLogs({ ...filter, toBlock: BigInt(12) })
        // a's known head 15 covers block 12: no eth_blockNumber
        expect(calls).toStrictEqual(["a:eth_getLogs"])
      })
    )
  })

  it.effect("returns Lagging when no endpoint reached toBlock", () =>
    setup({ a: { eth_blockNumber: head(15) } }).run((rpc) => Effect.flip(rpc.getLogs(filter))).pipe(
      Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Lagging" }, method: "eth_getLogs" }))
    ))

  it.effect("rejects removed, out-of-range, foreign and pending logs", () =>
    Effect.gen(function*() {
      for (
        const bad of [
          { removed: true },
          { blockNumber: "0x9" },
          { blockNumber: "0x15" },
          { address: OTHER },
          { blockHash: null, blockNumber: null }
        ]
      ) {
        const { run } = setup({ a: { eth_blockNumber: head(20), eth_getLogs: () => ({ result: [rawLog(bad)] }) } })
        expect((yield* run((rpc) => Effect.flip(rpc.getLogs(filter)))).reason._tag, JSON.stringify(bad)).toBe(
          "InvalidResponse"
        )
      }
    }))

  it.effect("sorts logs by block then log index", () => {
    const { run } = setup({
      a: {
        eth_blockNumber: head(20),
        eth_getLogs: () => ({
          result: [
            rawLog({ blockNumber: "0xc", logIndex: "0x0" }),
            rawLog({ blockNumber: "0xb", logIndex: "0x2" }),
            rawLog({ blockNumber: "0xb", logIndex: "0x1" })
          ]
        })
      }
    })
    return run((rpc) => rpc.getLogs(filter)).pipe(
      Effect.map((logs) =>
        expect(logs.map((log) => [log.blockNumber, log.logIndex])).toStrictEqual([
          [BigInt(11), 1],
          [BigInt(11), 2],
          [BigInt(12), 0]
        ])
      )
    )
  })

  it.effect("makes no call for an empty range", () => {
    const { calls, run } = setup({ a: {} })
    return run((rpc) => rpc.getLogs({ ...filter, fromBlock: BigInt(21) })).pipe(Effect.map((logs) => {
      expect(logs).toStrictEqual([])
      expect(calls).toStrictEqual([])
    }))
  })
})

describe("EvmRpc.getBalance", () => {
  const address = EvmAddress.make("0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae")
  const balance = () => ({ result: "0x139092bf9246076ac07" })

  it.effect("sends the address and the block as a hex quantity, and decodes wei", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { run } = setup({
      a: {
        eth_blockNumber: head(20),
        eth_getBalance: (p) => {
          params = p
          return balance()
        }
      }
    })
    return run((rpc) => rpc.getBalance({ address, blockNumber: BigInt(10) })).pipe(Effect.map((wei) => {
      expect(params).toStrictEqual([address, "0xa"])
      expect(wei).toBe(BigInt("5774491790776062094343"))
    }))
  })

  it.effect("skips an endpoint whose head is below the block", () => {
    const { calls, run } = setup({
      a: { eth_blockNumber: head(5), eth_getBalance: balance },
      b: { eth_blockNumber: head(20), eth_getBalance: balance }
    })
    return run((rpc) => rpc.getBalance({ address, blockNumber: BigInt(10) })).pipe(Effect.map(() => {
      expect(calls).toStrictEqual([
        "a:eth_chainId",
        "a:eth_blockNumber",
        "b:eth_chainId",
        "b:eth_blockNumber",
        "b:eth_getBalance"
      ])
    }))
  })
})

describe("EvmRpc.getCode", () => {
  const address = EvmAddress.make("0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae")

  it.effect("sends the address and the block as a hex quantity, on an endpoint that reached the block", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { calls, run } = setup({
      a: { eth_blockNumber: head(5) },
      b: {
        eth_blockNumber: head(20),
        eth_getCode: (p) => {
          params = p
          return { result: "0x6000" }
        }
      }
    })
    return run((rpc) => rpc.getCode({ address, blockNumber: BigInt(10) })).pipe(Effect.map((code) => {
      expect(params).toStrictEqual([address, "0xa"])
      expect(code).toBe("0x6000")
      expect(calls.at(-1)).toBe("b:eth_getCode")
    }))
  })
})

describe("EvmRpc.getBlockByNumber", () => {
  const rawBlock = (number: string) => ({
    number,
    hash: "0x" + "ab".repeat(32),
    parentHash: "0x" + "cd".repeat(32),
    timestamp: "0x6abbc2eb",
    transactions: ["0x" + "ef".repeat(32)]
  })
  const block = (params: ReadonlyArray<Schema.Json>) => ({ result: rawBlock(String(params[0])) })

  it.effect("sends the block as a hex quantity without transactions, and decodes the header", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { run } = setup({
      a: {
        eth_blockNumber: head(20),
        eth_getBlockByNumber: (p) => {
          params = p
          return block(p)
        }
      }
    })
    return run((rpc) => rpc.getBlockByNumber({ blockNumber: BigInt(10) })).pipe(Effect.map((decoded) => {
      expect(params).toStrictEqual(["0xa", false])
      expect(decoded).toStrictEqual({
        number: BigInt(10),
        hash: "0x" + "ab".repeat(32),
        parentHash: "0x" + "cd".repeat(32),
        timestamp: BigInt(1790690027),
        transactions: ["0x" + "ef".repeat(32)]
      })
    }))
  })

  it.effect("asks for the full transactions and keeps the fields it does not type", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const transaction = {
      hash: "0x" + "ef".repeat(32),
      from: TOKEN,
      to: OTHER,
      nonce: "0x1",
      value: "0xde0b6b3a7640000",
      input: "0x",
      gas: "0x5208",
      blockNumber: "0xa",
      blockHash: "0x" + "ab".repeat(32),
      transactionIndex: "0x0",
      type: "0x2",
      accessList: []
    }
    const withdrawal = { index: "0x1", validatorIndex: "0x2", address: OTHER, amount: "0x3b9aca00" }
    const { run } = setup({
      a: {
        eth_blockNumber: head(20),
        eth_getBlockByNumber: (p) => {
          params = p
          return {
            result: { ...rawBlock("0xa"), miner: TOKEN, transactions: [transaction], withdrawals: [withdrawal] }
          }
        }
      }
    })
    return run((rpc) => rpc.getBlockByNumber({ blockNumber: BigInt(10), fullTransactions: true })).pipe(
      Effect.map((decoded) => {
        expect(params).toStrictEqual(["0xa", true])
        expect(decoded.miner).toBe(TOKEN)
        expect(decoded.withdrawals).toStrictEqual([
          { index: BigInt(1), validatorIndex: BigInt(2), address: OTHER, amount: BigInt(1000000000) }
        ])
        expect(decoded.transactions).toStrictEqual([{
          ...transaction,
          nonce: BigInt(1),
          value: BigInt("1000000000000000000"),
          gas: BigInt(21000),
          blockNumber: BigInt(10),
          transactionIndex: 0
        }])
      })
    )
  })

  it.effect("fails InvalidResponse on hashes answered for the full transactions", () => {
    const { run } = setup({ a: { eth_blockNumber: head(20), eth_getBlockByNumber: block } })
    return run((rpc) => Effect.flip(rpc.getBlockByNumber({ blockNumber: BigInt(10), fullTransactions: true }))).pipe(
      Effect.map((error) => expect(error.reason._tag).toBe("InvalidResponse"))
    )
  })

  it.effect("skips an endpoint whose head is below the block", () => {
    const { calls, run } = setup({
      a: { eth_blockNumber: head(5), eth_getBlockByNumber: block },
      b: { eth_blockNumber: head(20), eth_getBlockByNumber: block }
    })
    return run((rpc) => rpc.getBlockByNumber({ blockNumber: BigInt(10) })).pipe(Effect.map((decoded) => {
      expect(decoded.number).toBe(BigInt(10))
      expect(calls).toStrictEqual([
        "a:eth_chainId",
        "a:eth_blockNumber",
        "b:eth_chainId",
        "b:eth_blockNumber",
        "b:eth_getBlockByNumber"
      ])
    }))
  })

  it.effect("fails Lagging on a null block below the head and falls back", () =>
    Effect.gen(function*() {
      const unknown = () => ({ result: null })
      const alone = setup({ a: { eth_blockNumber: head(20), eth_getBlockByNumber: unknown } })
      expect(yield* alone.run((rpc) => Effect.flip(rpc.getBlockByNumber({ blockNumber: BigInt(10) })))).toMatchObject({
        reason: { _tag: "Lagging", head: BigInt(20), toBlock: BigInt(10) },
        method: "eth_getBlockByNumber"
      })
      const { calls, run } = setup({
        a: { eth_blockNumber: head(20), eth_getBlockByNumber: unknown },
        b: { eth_blockNumber: head(20), eth_getBlockByNumber: block }
      })
      expect((yield* run((rpc) => rpc.getBlockByNumber({ blockNumber: BigInt(10) }))).number).toBe(BigInt(10))
      expect(calls).toContain("b:eth_getBlockByNumber")
    }))

  it.effect("fails InvalidResponse on another block or a malformed one", () =>
    Effect.gen(function*() {
      for (const reply of [rawBlock("0xb"), { ...rawBlock("0xa"), timestamp: null }]) {
        const { run } = setup({ a: { eth_blockNumber: head(20), eth_getBlockByNumber: () => ({ result: reply }) } })
        expect((yield* run((rpc) => Effect.flip(rpc.getBlockByNumber({ blockNumber: BigInt(10) })))).reason._tag)
          .toBe("InvalidResponse")
      }
    }))
})

const rawReceipt = (overrides: Record<string, Schema.Json> = {}) => ({
  transactionHash: "0x" + "cd".repeat(32),
  transactionIndex: "0x0",
  blockNumber: "0xa",
  blockHash: "0x" + "ab".repeat(32),
  from: TOKEN,
  to: OTHER,
  status: "0x1",
  gasUsed: "0x5208",
  effectiveGasPrice: "0x3",
  logs: [],
  ...overrides
})

describe("EvmRpc.getBlockReceipts", () => {
  it.effect("sends the block as a hex quantity and returns the receipts in block order, raw fields kept", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { run } = setup({
      a: {
        eth_blockNumber: head(20),
        eth_getBlockReceipts: (p) => {
          params = p
          return {
            result: [rawReceipt({ transactionIndex: "0x1", l1Fee: "0x7", l1GasUsed: "0x640" }), rawReceipt()]
          }
        }
      }
    })
    return run((rpc) => rpc.getBlockReceipts({ blockNumber: BigInt(10) })).pipe(Effect.map((receipts) => {
      expect(params).toStrictEqual(["0xa"])
      expect(receipts.map((receipt) => receipt.transactionIndex)).toStrictEqual([0, 1])
      expect(receipts[1]).toMatchObject({ l1Fee: BigInt(7), l1GasUsed: "0x640" })
    }))
  })

  it.effect("decodes a block whose receipts send blob fields as null, omit them or set them", () => {
    const { run } = setup({
      a: {
        eth_blockNumber: head(20),
        eth_getBlockReceipts: () => ({
          result: [
            rawReceipt({ blobGasUsed: null, blobGasPrice: null, l1Fee: null }),
            rawReceipt({ transactionIndex: "0x1" }),
            rawReceipt({ transactionIndex: "0x2", blobGasUsed: "0x20000", blobGasPrice: "0x2" })
          ]
        })
      }
    })
    return run((rpc) => rpc.getBlockReceipts({ blockNumber: BigInt(10) })).pipe(Effect.map((receipts) => {
      expect(receipts.map((receipt) => "blobGasUsed" in receipt)).toStrictEqual([false, false, true])
      expect(receipts.map(totalFee)).toStrictEqual([BigInt(63000), BigInt(63000), BigInt(63000 + 262144)])
    }))
  })

  it.effect("skips an endpoint whose head is below the block, and one that does not know it", () => {
    const receipts = () => ({ result: [rawReceipt()] })
    const { calls, run } = setup({
      a: { eth_blockNumber: head(5), eth_getBlockReceipts: receipts },
      b: { eth_blockNumber: head(20), eth_getBlockReceipts: () => ({ result: null }) },
      c: { eth_blockNumber: head(20), eth_getBlockReceipts: receipts }
    })
    return run((rpc) => rpc.getBlockReceipts({ blockNumber: BigInt(10) })).pipe(Effect.map((decoded) => {
      expect(decoded).toHaveLength(1)
      expect(calls.filter((call) => call.endsWith("eth_getBlockReceipts"))).toStrictEqual([
        "b:eth_getBlockReceipts",
        "c:eth_getBlockReceipts"
      ])
    }))
  })

  it.effect("fails Lagging on an unknown block and InvalidResponse on a receipt of another block", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<readonly [Schema.Json, JsonRpc.CodeReason]> = [
        [null, "Lagging"],
        [[rawReceipt(), rawReceipt({ blockNumber: "0xb" })], "InvalidResponse"]
      ]
      for (const [result, reason] of cases) {
        const { run } = setup({ a: { eth_blockNumber: head(20), eth_getBlockReceipts: () => ({ result }) } })
        expect(yield* run((rpc) => Effect.flip(rpc.getBlockReceipts({ blockNumber: BigInt(10) })))).toMatchObject({
          reason: { _tag: reason },
          method: "eth_getBlockReceipts"
        })
      }
    }))
})

describe("EvmTransactionReceipt", () => {
  it("encodes back to the reply of the node, the fields it does not type included", () => {
    const { removed: _removed, ...log } = rawLog()
    const raw = rawReceipt({
      logs: [log],
      l1Fee: "0x7",
      contractAddress: null,
      type: "0x2",
      extra: { list: [1, true] }
    })
    expect(Schema.encodeSync(EvmTransactionReceipt)(Schema.decodeUnknownSync(EvmTransactionReceipt)(raw)))
      .toStrictEqual(raw)
  })
})

describe("totalFee", () => {
  const cases: ReadonlyArray<readonly [string, Record<string, Schema.Json>, number]> = [
    ["gas only", {}, 63000],
    ["an OP Stack L1 fee", { l1Fee: "0x7" }, 63007],
    ["a blob fee", { blobGasUsed: "0x20000", blobGasPrice: "0x2" }, 63000 + 262144],
    ["nothing for null blob fields", { blobGasUsed: null, blobGasPrice: null }, 63000],
    ["an OP Stack DA footprint, which has no price", { l1Fee: "0x7", blobGasUsed: "0x677c" }, 63007]
  ]
  for (const [name, overrides, expected] of cases) {
    it(`adds ${name}`, () => {
      expect(totalFee(Schema.decodeUnknownSync(EvmTransactionReceipt)(rawReceipt(overrides)))).toBe(BigInt(expected))
    })
  }
})

describe("EvmRpc.getTransactionCount", () => {
  it.effect("sends a block number as a hex quantity, to an endpoint whose head has reached it", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const count = (p: ReadonlyArray<Schema.Json>) => {
      params = p
      return { result: "0x2a" }
    }
    const { calls, run } = setup({
      a: { eth_blockNumber: head(5), eth_getTransactionCount: count },
      b: { eth_blockNumber: head(20), eth_getTransactionCount: count }
    })
    return run((rpc) => rpc.getTransactionCount({ address: TOKEN, blockNumber: BigInt(10) })).pipe(
      Effect.map((nonce) => {
        expect(nonce).toBe(BigInt(42))
        expect(params).toStrictEqual([TOKEN, "0xa"])
        expect(calls.filter((call) => call.endsWith("eth_getTransactionCount"))).toStrictEqual([
          "b:eth_getTransactionCount"
        ])
      })
    )
  })
})

describe("EvmRpc call and estimateGas", () => {
  const HASH = EvmHexData.make("0x" + "ab".repeat(32))
  const data = EvmHexData.make("0x313ce567")

  // two endpoints at heads 5 and 20, recording the params each one is sent
  const nodes = () => {
    const sent: Array<string> = []
    const reply = (name: string, result: Schema.Json) => (params: ReadonlyArray<Schema.Json>) => {
      sent.push(`${name} ${JSON.stringify(params)}`)
      return { result }
    }
    const node = (name: string, block: number): Node => ({
      eth_blockNumber: head(block),
      eth_call: reply(name, "0x2a"),
      eth_estimateGas: reply(name, "0x5208")
    })
    return { sent, ...setup({ a: node("a", 5), b: node("b", 20) }) }
  }

  it.effect("sends a block by number to an endpoint whose head has reached it, by tag or EIP-1898 hash to the first", () => {
    const { run, sent } = nodes()
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.call({ to: OTHER, data, blockNumber: BigInt(10) })).toBe("0x2a")
        yield* rpc.call({ to: OTHER, data, from: TOKEN, blockHash: HASH })
        yield* rpc.call({ data, blockTag: "safe" })
        expect(sent).toStrictEqual([
          `b ${JSON.stringify([{ to: OTHER, data }, "0xa"])}`,
          `a ${JSON.stringify([{ from: TOKEN, to: OTHER, data }, { blockHash: HASH }])}`,
          `a ${JSON.stringify([{ data }, "safe"])}`
        ])
      })
    )
  })

  it.effect("estimates gas without a block, or at a block by number, tag or EIP-1898 hash", () => {
    const { run, sent } = nodes()
    const call = { from: TOKEN, to: OTHER, value: BigInt(1), gas: BigInt(30000) }
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.estimateGas(call)).toBe(BigInt(21000))
        yield* rpc.estimateGas({ ...call, blockNumber: BigInt(10) })
        yield* rpc.estimateGas({ ...call, blockHash: HASH })
        yield* rpc.estimateGas({ ...call, blockTag: "pending" })
        const encoded = { from: TOKEN, to: OTHER, gas: "0x7530", value: "0x1" }
        expect(sent).toStrictEqual([
          `a ${JSON.stringify([encoded])}`,
          `b ${JSON.stringify([encoded, "0xa"])}`,
          `a ${JSON.stringify([encoded, { blockHash: HASH }])}`,
          `a ${JSON.stringify([encoded, "pending"])}`
        ])
      })
    )
  })

  it.effect("fails Lagging when no endpoint has reached the block", () =>
    Effect.gen(function*() {
      const { run, sent } = nodes()
      const call = yield* run((rpc) => Effect.flip(rpc.call({ to: OTHER, data, blockNumber: BigInt(21) })))
      expect(call).toMatchObject({ reason: { _tag: "Lagging", toBlock: BigInt(21) }, method: "eth_call" })
      const gas = yield* run((rpc) => Effect.flip(rpc.estimateGas({ to: OTHER, blockNumber: BigInt(21) })))
      expect(gas).toMatchObject({ reason: { _tag: "Lagging", toBlock: BigInt(21) }, method: "eth_estimateGas" })
      expect(sent).toStrictEqual([])
    }))
})

describe("EvmRpc traces", () => {
  const hash = EvmTransactionHash.make("0x" + "cd".repeat(32))
  const frame = {
    type: "CALL",
    from: TOKEN,
    to: OTHER,
    value: "0x0",
    gas: "0xea60",
    calls: [
      { type: "STATICCALL", from: OTHER, to: TOKEN, input: "0x" },
      { type: "CALL", from: OTHER, to: TOKEN, value: "0x2a", error: "out of gas", calls: [] }
    ]
  }
  const decoded = {
    ...frame,
    value: BigInt(0),
    calls: [frame.calls[0], { ...frame.calls[1], value: BigInt(42) }]
  }

  it.effect("traces a transaction with the callTracer and decodes the nested frames", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { run } = setup({
      a: {
        debug_traceTransaction: (p) => {
          params = p
          return { result: frame }
        }
      }
    })
    return run((rpc) => rpc.traceTransaction({ hash })).pipe(Effect.map((trace) => {
      expect(params).toStrictEqual([hash, { tracer: "callTracer" }])
      expect(trace).toStrictEqual(decoded)
    }))
  })

  it.effect("traces a block on an endpoint whose head has reached it", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const traces = (p: ReadonlyArray<Schema.Json>) => {
      params = p
      return { result: [{ txHash: hash, result: frame }] }
    }
    const { calls, run } = setup({
      a: { eth_blockNumber: head(5), debug_traceBlockByNumber: traces },
      b: { eth_blockNumber: head(20), debug_traceBlockByNumber: traces }
    })
    return run((rpc) => rpc.traceBlockByNumber({ blockNumber: BigInt(10) })).pipe(Effect.map((block) => {
      expect(params).toStrictEqual(["0xa", { tracer: "callTracer" }])
      expect(block).toStrictEqual([{ txHash: hash, result: decoded }])
      expect(calls.filter((call) => call.endsWith("debug_traceBlockByNumber"))).toStrictEqual([
        "b:debug_traceBlockByNumber"
      ])
    }))
  })

  // the replies of providers without the method: Infura, Alchemy's free tier, geth without the `debug` namespace
  const unsupported: ReadonlyArray<readonly [string, () => Reply]> = [
    ["-32601", () => ({ error: { code: -32601, message: "The method debug_traceTransaction does not exist" } })],
    [
      "HTTP 400",
      () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32600, message: "debug_traceTransaction is not available on the Free tier" }
        }, { status: 400 })
    ],
    ["not supported", () => ({ error: { code: -32000, message: "method not supported" } })],
    ["HTTP 403", () => new Response("not available on this network", { status: 403 })]
  ]
  for (const [name, reply] of unsupported) {
    it.effect(`falls back from an endpoint without the method, without retrying it (${name})`, () => {
      const { calls, run } = setup({
        a: { debug_traceTransaction: reply },
        b: { debug_traceTransaction: () => ({ result: frame }) }
      }, 3)
      return run((rpc) => rpc.traceTransaction({ hash })).pipe(Effect.map((trace) => {
        expect(trace.type).toBe("CALL")
        expect(calls).toStrictEqual([
          "a:eth_chainId",
          "a:debug_traceTransaction",
          "b:eth_chainId",
          "b:debug_traceTransaction"
        ])
      }))
    })
  }

  it.effect("fails Rejected when no endpoint has the method", () => {
    const { calls, run } = setup({ a: {}, b: {} }, 3)
    return run((rpc) => Effect.flip(rpc.traceTransaction({ hash }))).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Rejected" }, method: "debug_traceTransaction", code: -32601 })
      expect(calls.filter((call) => call.endsWith("debug_traceTransaction"))).toHaveLength(2)
    }))
  })
})

describe("EvmRpc standard methods", () => {
  const HASH = EvmHexData.make("0x" + "ab".repeat(32))
  const TX = EvmTransactionHash.make("0x" + "cd".repeat(32))
  const rawTransaction = {
    hash: TX,
    from: TOKEN,
    to: OTHER,
    nonce: "0x1",
    value: "0x0",
    input: "0x",
    gas: "0x5208",
    blockNumber: "0xa",
    blockHash: HASH,
    transactionIndex: "0x0"
  }
  const rawBlock = { number: "0xa", hash: HASH, parentHash: HASH, timestamp: "0x64", transactions: [TX] }

  // one endpoint at head 20 answering `replies`, recording the params of each method
  const recording = (replies: Record<string, Schema.Json>) => {
    const params: Record<string, Array<ReadonlyArray<Schema.Json>>> = {}
    const node: Node = { eth_blockNumber: head(20) }
    for (const [method, result] of Object.entries(replies)) {
      node[method] = (p) => {
        ;(params[method] ??= []).push(p)
        return { result }
      }
    }
    return { params, ...setup({ a: node }) }
  }

  it.effect("reads the node, fee and network methods", () => {
    const { params, run } = recording({
      eth_gasPrice: "0x3b9aca00",
      eth_maxPriorityFeePerGas: "0x1",
      eth_blobBaseFee: "0x2",
      eth_syncing: { startingBlock: "0x1", currentBlock: "0x2", highestBlock: "0x3", healedBytecodes: "0x0" },
      net_version: "1",
      net_listening: true,
      net_peerCount: "0x19",
      web3_clientVersion: "Geth/v1.16.0",
      web3_sha3: HASH
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.gasPrice).toBe(BigInt(1000000000))
        expect(yield* rpc.maxPriorityFeePerGas).toBe(BigInt(1))
        expect(yield* rpc.blobBaseFee).toBe(BigInt(2))
        expect(yield* rpc.syncing).toStrictEqual({
          startingBlock: BigInt(1),
          currentBlock: BigInt(2),
          highestBlock: BigInt(3)
        })
        expect(yield* rpc.version).toBe("1")
        expect(yield* rpc.listening).toBe(true)
        expect(yield* rpc.peerCount).toBe(25)
        expect(yield* rpc.clientVersion).toBe("Geth/v1.16.0")
        expect(yield* rpc.sha3({ data: EvmHexData.make("0x68656c6c6f") })).toBe(HASH)
        expect(params.eth_gasPrice).toStrictEqual([[]])
        expect(params.web3_sha3).toStrictEqual([["0x68656c6c6f"]])
      })
    )
  })

  it.effect("reads a synced node's status as false", () =>
    recording({ eth_syncing: false }).run((rpc) => rpc.syncing).pipe(
      Effect.map((status) => expect(status).toBe(false))
    ))

  it.effect("reads a block, its transaction count and a transaction by hash and index", () => {
    const { params, run } = recording({
      eth_getBlockByHash: rawBlock,
      eth_getBlockTransactionCountByHash: "0x1",
      eth_getBlockTransactionCountByNumber: "0x2",
      eth_getTransactionByBlockHashAndIndex: rawTransaction,
      eth_getTransactionByBlockNumberAndIndex: null
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getBlockByHash({ blockHash: HASH })).toMatchObject({ number: BigInt(10), hash: HASH })
        expect(yield* rpc.getBlockTransactionCountByHash({ blockHash: HASH })).toBe(1)
        expect(yield* rpc.getBlockTransactionCountByNumber({ blockNumber: BigInt(10) })).toBe(2)
        expect(yield* rpc.getBlockTransactionCountByNumber({ blockTag: "finalized" })).toBe(2)
        expect(yield* rpc.getTransactionByBlockHashAndIndex({ blockHash: HASH, index: 0 })).toMatchObject({
          hash: TX,
          nonce: BigInt(1)
        })
        expect(yield* rpc.getTransactionByBlockNumberAndIndex({ blockNumber: BigInt(10), index: 3 })).toBeNull()
        expect(params).toMatchObject({
          eth_getBlockByHash: [[HASH, false]],
          eth_getBlockTransactionCountByNumber: [["0xa"], ["finalized"]],
          eth_getTransactionByBlockHashAndIndex: [[HASH, "0x0"]],
          eth_getTransactionByBlockNumberAndIndex: [["0xa", "0x3"]]
        })
      })
    )
  })

  it.effect("fails a block count Lagging on an unknown block and above the head", () =>
    Effect.gen(function*() {
      const { run } = recording({ eth_getBlockTransactionCountByNumber: null })
      const unknown = yield* run((rpc) =>
        Effect.flip(rpc.getBlockTransactionCountByNumber({ blockNumber: BigInt(10) }))
      )
      expect(unknown).toMatchObject({ reason: { _tag: "Lagging" } })
      const ahead = yield* run((rpc) => Effect.flip(rpc.getBlockTransactionCountByNumber({ blockNumber: BigInt(21) })))
      expect(ahead).toMatchObject({ reason: { _tag: "Lagging", head: BigInt(20), toBlock: BigInt(21) } })
    }))

  it.effect("sends a block by number, tag or EIP-1898 hash to the state reads", () => {
    const { params, run } = recording({
      eth_getStorageAt: "0x" + "00".repeat(31) + "2a",
      eth_getProof: {
        address: TOKEN,
        accountProof: ["0xf8"],
        balance: "0x64",
        codeHash: HASH,
        nonce: "0x1",
        storageHash: HASH,
        storageProof: [{ key: "0x0", value: "0x2a", proof: ["0xe2"] }]
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getStorageAt({ address: TOKEN, slot: BigInt(0), blockNumber: BigInt(10) })).toBe(
          "0x" + "00".repeat(31) + "2a"
        )
        yield* rpc.getStorageAt({ address: TOKEN, slot: BigInt(1), blockHash: HASH })
        expect(yield* rpc.getProof({ address: TOKEN, storageKeys: [BigInt(0)], blockTag: "safe" })).toStrictEqual({
          address: TOKEN,
          accountProof: ["0xf8"],
          balance: BigInt(100),
          codeHash: HASH,
          nonce: BigInt(1),
          storageHash: HASH,
          storageProof: [{ key: BigInt(0), value: BigInt(42), proof: ["0xe2"] }]
        })
        expect(params).toStrictEqual({
          eth_getStorageAt: [[TOKEN, "0x0000000000000000000000000000000000000000000000000000000000000000", "0xa"], [
            TOKEN,
            "0x0000000000000000000000000000000000000000000000000000000000000001",
            { blockHash: HASH }
          ]],
          eth_getProof: [[TOKEN, ["0x0000000000000000000000000000000000000000000000000000000000000000"], "safe"]]
        })
      })
    )
  })

  it.effect("creates an access list and simulates calls, sending only the fields set", () => {
    const simulated = [{
      ...rawBlock,
      calls: [{ status: "0x1", returnData: "0x", gasUsed: "0x5208", logs: [rawLog()] }, {
        status: "0x0",
        returnData: "0x",
        gasUsed: "0x6000",
        logs: [],
        error: { code: 3, message: "execution reverted", data: "0x08c379a0" }
      }]
    }]
    const { params, run } = recording({
      eth_createAccessList: { accessList: [{ address: TOKEN, storageKeys: [HASH] }], gasUsed: "0x6000" },
      eth_simulateV1: simulated
    })
    const call = { from: TOKEN, to: OTHER, data: EvmHexData.make("0xab"), maxFeePerGas: BigInt(2) }
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.createAccessList({ call, blockTag: "latest" })).toStrictEqual({
          accessList: [{ address: TOKEN, storageKeys: [HASH] }],
          gasUsed: BigInt(0x6000)
        })
        const blocks = yield* rpc.simulateV1({
          blockStateCalls: [{ calls: [call, { to: TOKEN }], stateOverrides: { [TOKEN]: { balance: "0x1" } } }],
          traceTransfers: true,
          blockTag: "latest"
        })
        expect(blocks).toMatchObject([{
          number: BigInt(10),
          calls: [{ status: 1, gasUsed: BigInt(21000), logs: [{ address: TOKEN }] }, {
            status: 0,
            error: { code: 3, message: "execution reverted" }
          }]
        }])
        expect(params).toStrictEqual({
          eth_createAccessList: [[{ from: TOKEN, to: OTHER, maxFeePerGas: "0x2", data: "0xab" }, "latest"]],
          eth_simulateV1: [[{
            blockStateCalls: [{
              stateOverrides: { [TOKEN]: { balance: "0x1" } },
              calls: [{ from: TOKEN, to: OTHER, maxFeePerGas: "0x2", data: "0xab" }, { to: TOKEN }]
            }],
            traceTransfers: true
          }, "latest"]]
        })
      })
    )
  })

  it.effect("reads the raw encodings and the bad blocks of the debug namespace", () => {
    const { params, run } = recording({
      debug_getRawBlock: "0xf9",
      debug_getRawHeader: "0xf8",
      debug_getRawReceipts: ["0x02f9"],
      debug_getRawTransaction: "0x02f8",
      debug_getBadBlocks: [{ hash: HASH, rlp: "0xf9", block: { number: "0xa" } }]
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getRawBlock({ blockNumber: BigInt(10) })).toBe("0xf9")
        expect(yield* rpc.getRawHeader({ blockHash: HASH })).toBe("0xf8")
        expect(yield* rpc.getRawReceipts({ blockTag: "latest" })).toStrictEqual(["0x02f9"])
        expect(yield* rpc.getRawTransaction({ hash: TX })).toBe("0x02f8")
        expect(yield* rpc.getBadBlocks).toStrictEqual([{ hash: HASH, rlp: "0xf9", block: { number: "0xa" } }])
        // the debug namespace takes a block hash as a plain string
        expect(params).toMatchObject({
          debug_getRawBlock: [["0xa"]],
          debug_getRawHeader: [[HASH]],
          debug_getRawReceipts: [["latest"]],
          debug_getRawTransaction: [[TX]]
        })
      })
    )
  })
})

describe("layerConfig", () => {
  const endpoints = Config.all([Config.all({ name: Config.succeed("a"), url: Config.Redacted("ETHEREUM_RPC_URL") })])
  const run = (env: Record<string, string>) => {
    const { calls, fetch } = setup({ a: { eth_blockNumber: head(42) } })
    const layer = EvmRpc.layerConfig({ network: Config.succeed("Ethereum"), endpoints, retries: Config.succeed(0) })
      .pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
      )
    return {
      calls,
      effect: Effect.gen(function*() {
        return yield* (yield* EvmRpc.EvmRpc).blockNumber
      }).pipe(Effect.provide(layer))
    }
  }

  it.effect("builds from config", () =>
    Effect.gen(function*() {
      const { calls, effect } = run({ ETHEREUM_RPC_URL: "https://a.rpc.test/secret-key" })
      expect(yield* effect).toStrictEqual(BigInt(42))
      expect(calls.length).toBeGreaterThan(0)
    }))

  it.effect("fails with a ConfigError when a value is missing", () =>
    Effect.gen(function*() {
      const { calls, effect } = run({})
      expect(yield* Effect.flip(effect)).toMatchObject({ _tag: "ConfigError" })
      expect(calls).toStrictEqual([])
    }))

  it("keeps the endpoint url redacted", () => {
    EvmRpc.layerConfig({
      network: Config.succeed("Ethereum"),
      // @ts-expect-error a plain string url is rejected
      endpoints: Config.all([Config.all({ name: Config.succeed("a"), url: Config.String("ETHEREUM_RPC_URL") })])
    })
  })
})

describe("EvmRpc.request", () => {
  const traceFilter = JsonRpc.method({
    name: "trace_filter",
    params: Schema.Tuple([Schema.Struct({ fromBlock: Schema.String, toBlock: Schema.String })]),
    result: Schema.Array(Schema.Struct({ blockNumber: Schema.Number }))
  })
  const traces = () => ({ result: [{ blockNumber: 150, subtraces: 0 }] })

  it.effect("sends the encoded params, decodes the result and falls back on a JSON-RPC error", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { calls, run } = setup({
      a: {},
      b: {
        trace_filter: (p) => {
          params = p
          return traces()
        }
      }
    })
    return run((rpc) => rpc.request(traceFilter, [{ fromBlock: "0x64", toBlock: "0xc8" }])).pipe(
      Effect.map((result) => {
        expect(result).toStrictEqual([{ blockNumber: 150 }])
        expect(params).toStrictEqual([{ fromBlock: "0x64", toBlock: "0xc8" }])
        expect(calls).toStrictEqual(["a:eth_chainId", "a:trace_filter", "b:eth_chainId", "b:trace_filter"])
      })
    )
  })

  it.effect("fails with the reason of the EVM error code, and InvalidResponse on a result that does not decode", () =>
    Effect.gen(function*() {
      const limited = setup({ a: { trace_filter: () => ({ error: { code: -32005, message: "limit exceeded" } }) } })
      expect(yield* limited.run((rpc) => Effect.flip(rpc.request(traceFilter, [{ fromBlock: "0x1", toBlock: "0x2" }]))))
        .toMatchObject({ reason: { _tag: "Unavailable" }, method: "trace_filter", endpoint: "a", code: -32005 })
      const invalid = setup({ a: { trace_filter: () => ({ result: [{ blockNumber: "0x96" }] }) } })
      expect(yield* invalid.run((rpc) => Effect.flip(rpc.request(traceFilter, [{ fromBlock: "0x1", toBlock: "0x2" }]))))
        .toMatchObject({ reason: { _tag: "InvalidResponse" }, method: "trace_filter" })
    }))

  it.effect("requestAt skips an endpoint whose head is below the block", () => {
    const { calls, run } = setup({
      a: { eth_blockNumber: head(150), trace_filter: traces },
      b: { eth_blockNumber: head(250), trace_filter: traces }
    })
    return run((rpc) => rpc.requestAt(traceFilter, [{ fromBlock: "0x64", toBlock: "0xc8" }], BigInt(200))).pipe(
      Effect.map((result) => {
        expect(result).toStrictEqual([{ blockNumber: 150 }])
        expect(calls).toStrictEqual([
          "a:eth_chainId",
          "a:eth_blockNumber",
          "b:eth_chainId",
          "b:eth_blockNumber",
          "b:trace_filter"
        ])
      })
    )
  })
})

describe("custom network", () => {
  // Scroll is not a preset: chain ID 534352 is 0x82750
  const SCROLL = { name: "Scroll", chainId: EvmNetwork.EvmChainId.make(534352), confirmations: 30 }

  it.effect("checks endpoints against the chain ID of a custom network", () => {
    const { run } = setup({ a: { eth_chainId: () => ({ result: "0x82750" }), eth_blockNumber: head(7) } }, 0, SCROLL)
    return run((rpc) =>
      Effect.gen(function*() {
        expect(rpc.network).toStrictEqual(SCROLL)
        expect(yield* rpc.chainId).toBe(534352)
        expect(yield* rpc.blockNumber).toBe(BigInt(7))
      })
    )
  })

  it.effect("fails WrongNetwork with the custom chain ID and name", () => {
    const { run } = setup({ a: {} }, 0, SCROLL)
    return run((rpc) => Effect.flip(rpc.chainId)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "WrongNetwork", expected: "534352", actual: "1" } })
      expect(error.cause).toMatchObject({ message: "expected chain ID 534352 for Scroll, got 1" })
    }))
  })

  it.effect("labels metrics with the name of the custom network", () =>
    Effect.gen(function*() {
      const { run } = setup({ a: { eth_chainId: () => ({ result: "0x82750" }), eth_blockNumber: head(7) } }, 0, SCROLL)
      yield* run((rpc) => rpc.blockNumber)
      const requests = (yield* Metric.snapshot).filter((snapshot) =>
        snapshot.id === "effect_blockchain_rpc_requests_total"
      )
      expect(requests.length).toBeGreaterThan(0)
      expect(requests.map((snapshot) => snapshot.attributes?.network)).toStrictEqual(requests.map(() => "Scroll"))
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())))

  it.effect("reads a custom network from Config", () => {
    const { fetch } = setup({ a: { eth_chainId: () => ({ result: "0x82750" }) } })
    const layer = EvmRpc.layerConfig({
      network: Config.schema(EvmNetwork.EvmNetworkInput, ["EVM", "NETWORK"]),
      endpoints: Config.succeed([{ name: "a", url: Redacted.make("https://a.rpc.test/secret-key") }])
    }).pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({
        env: { EVM_NETWORK_name: "Scroll", EVM_NETWORK_chainId: "534352", EVM_NETWORK_confirmations: "30" }
      })))
    )
    return Effect.gen(function*() {
      const rpc = yield* EvmRpc.EvmRpc
      expect(rpc.network).toStrictEqual(SCROLL)
      expect(yield* rpc.chainId).toBe(534352)
    }).pipe(Effect.provide(layer))
  })
})
