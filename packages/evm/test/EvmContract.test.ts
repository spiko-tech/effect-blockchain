import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmContract from "@effect-blockchain/evm/EvmContract"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import { encodeAbiParameters, encodeErrorResult, encodeFunctionData } from "viem"

const TOKEN = EvmAddress.make("0x1111111111111111111111111111111111111111")
const OWNER = EvmAddress.make("0x2222222222222222222222222222222222222222")

const abi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "owner", type: "address" }],
    outputs: [{ name: "", type: "uint256" }]
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }]
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }],
    outputs: [{ name: "", type: "bool" }]
  },
  {
    type: "function",
    name: "deposit",
    stateMutability: "payable",
    inputs: [{ name: "tier", type: "uint8" }],
    outputs: []
  },
  {
    type: "error",
    name: "InsufficientBalance",
    inputs: [{ name: "available", type: "uint256" }, { name: "required", type: "uint256" }]
  }
] as const

const token = EvmContract.make({ address: TOKEN, abi })

const word = (value: bigint) => encodeAbiParameters([{ type: "uint256" }], [value])
const insufficient = encodeErrorResult({ abi, errorName: "InsufficientBalance", args: [BigInt(1), BigInt(2)] })
const panic = encodeErrorResult({
  abi: [{ type: "error", name: "Panic", inputs: [{ name: "", type: "uint256" }] }],
  errorName: "Panic",
  args: [BigInt(0x11)]
})
// the `Error(string)` data a node returns for `require(false, "ERC20: transfer amount exceeds balance")`
const errorString = encodeErrorResult({
  abi: [{ type: "error", name: "Error", inputs: [{ name: "", type: "string" }] }],
  errorName: "Error",
  args: ["ERC20: transfer amount exceeds balance"]
})

type Reply = { readonly result: Schema.Json } | { readonly error: Schema.Json }

// a node answering each method with `replies`, recording the params of each request
const setup = (replies: Record<string, (params: ReadonlyArray<Schema.Json>) => Reply>) => {
  const params: Record<string, ReadonlyArray<Schema.Json>> = {}
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const body: { id: number; method: string; params: ReadonlyArray<Schema.Json> } = JSON.parse(
      await new Response(init?.body).text()
    )
    params[body.method] = body.params
    const reply = body.method === "eth_chainId"
      ? { result: "0x1" }
      : body.method === "eth_blockNumber"
      ? { result: "0x14" }
      : replies[body.method]?.(body.params) ?? { error: { code: -32601, message: "method not found" } }
    return Response.json({ jsonrpc: "2.0", id: body.id, ...reply })
  }
  const layer = EvmRpc.layer({
    network: "Ethereum",
    endpoints: [{ name: "a", url: Redacted.make("https://a.rpc.test") }],
    retries: 0
  }).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))
  return { params, layer }
}

const simulated = (call: Schema.Json) => ({
  result: [{
    number: "0xa",
    hash: "0x" + "ab".repeat(32),
    parentHash: "0x" + "cd".repeat(32),
    timestamp: "0x1",
    calls: [call]
  }]
})

describe("EvmContract", () => {
  it.effect("reads a view function with eth_call and decodes its result", () => {
    const { layer, params } = setup({ eth_call: () => ({ result: word(BigInt(42)) }) })
    return Effect.gen(function*() {
      const balance = yield* token.read({ functionName: "balanceOf", args: [OWNER], blockTag: "finalized" })
      expect(balance).toBe(BigInt(42))
      expect(params.eth_call).toStrictEqual([{
        to: TOKEN,
        data: encodeFunctionData({ abi, functionName: "balanceOf", args: [OWNER] })
      }, "finalized"])
      expect(yield* token.read({ functionName: "decimals", from: OWNER, blockTag: "latest" })).toBe(42)
      expect(params.eth_call).toStrictEqual([{ to: TOKEN, data: "0x313ce567", from: OWNER }, "latest"])
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails a read that does not decode with DecodeFailed", () => {
    const { layer } = setup({ eth_call: () => ({ result: "0x" }) })
    return Effect.gen(function*() {
      const error = yield* Effect.flip(token.read({ functionName: "decimals", blockTag: "latest" }))
      expect(error).toMatchObject({
        _tag: "EvmContractError",
        address: TOKEN,
        reason: { _tag: "DecodeFailed", functionName: "decimals", data: "0x" }
      })
      expect(error.message).toBe(`decimals of ${TOKEN}: DecodeFailed`)
    }).pipe(Effect.provide(layer))
  })

  it.effect("fails a reverted read with the Rejected EvmRpcError of eth_call", () => {
    const { layer } = setup({
      eth_call: () => ({ error: { code: 3, message: "execution reverted", data: insufficient } })
    })
    return Effect.gen(function*() {
      const error = yield* Effect.flip(token.read({ functionName: "decimals", blockTag: "latest" }))
      expect(error).toMatchObject({ _tag: "EvmRpcError", reason: { _tag: "Rejected" }, code: 3 })
    }).pipe(Effect.provide(layer))
  })

  it.effect("encodes a write for EvmRelayer.sign, with a value for a payable function only", () =>
    Effect.gen(function*() {
      expect(yield* token.write({ functionName: "transfer", args: [OWNER, BigInt(5)] })).toStrictEqual({
        to: TOKEN,
        data: encodeFunctionData({ abi, functionName: "transfer", args: [OWNER, BigInt(5)] })
      })
      expect(yield* token.write({ functionName: "deposit", args: [1], value: BigInt(7) })).toStrictEqual({
        to: TOKEN,
        data: encodeFunctionData({ abi, functionName: "deposit", args: [1] }),
        value: BigInt(7)
      })
    }))

  it.effect("fails arguments that do not encode with EncodeFailed", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(token.write({ functionName: "deposit", args: [256] }))
      expect(error).toMatchObject({ address: TOKEN, reason: { _tag: "EncodeFailed", functionName: "deposit" } })
      expect(error.cause).toBeInstanceOf(Error)
    }))

  it.effect("simulates a call with eth_simulateV1 and decodes its result", () => {
    const { layer, params } = setup({
      eth_simulateV1: () => simulated({ status: "0x1", returnData: word(BigInt(1)), gasUsed: "0x5208", logs: [] })
    })
    return Effect.gen(function*() {
      const result = yield* token.simulate({
        functionName: "transfer",
        args: [OWNER, BigInt(5)],
        from: OWNER,
        blockNumber: BigInt(10)
      })
      expect(result).toBe(true)
      expect(params.eth_simulateV1).toStrictEqual([{
        blockStateCalls: [{
          calls: [{
            from: OWNER,
            to: TOKEN,
            data: encodeFunctionData({ abi, functionName: "transfer", args: [OWNER, BigInt(5)] })
          }]
        }]
      }, "0xa"])
    }).pipe(Effect.provide(layer))
  })

  it.effect("decodes the revert of a simulation from error.data, as geth returns it", () => {
    const { layer } = setup({
      eth_simulateV1: () =>
        simulated({
          status: "0x0",
          returnData: "0x",
          gasUsed: "0x5208",
          logs: [],
          error: { code: 3, message: "execution reverted: ERC20: transfer amount exceeds balance", data: errorString }
        })
    })
    return Effect.gen(function*() {
      const error = yield* Effect.flip(
        token.simulate({ functionName: "transfer", args: [OWNER, BigInt(5)], blockTag: "latest" })
      )
      expect(error.reason).toStrictEqual(
        new EvmContract.Reverted({
          functionName: "transfer",
          data: EvmHexData.make(errorString),
          errorName: "Error",
          args: ["ERC20: transfer amount exceeds balance"],
          error: "execution reverted: ERC20: transfer amount exceeds balance"
        })
      )
      expect(error.message).toBe(`transfer of ${TOKEN}: Reverted with Error`)
    }).pipe(Effect.provide(layer))
  })

  it.effect("decodes the revert of a simulation from returnData, as Anvil returns it", () => {
    const { layer } = setup({
      eth_simulateV1: () =>
        simulated({
          status: "0x0",
          returnData: insufficient,
          gasUsed: "0x5208",
          logs: [],
          error: { code: -3200, message: "execution failed" }
        })
    })
    return Effect.gen(function*() {
      const error = yield* Effect.flip(token.simulate({ functionName: "decimals", blockTag: "latest" }))
      expect(error.reason).toMatchObject({
        _tag: "Reverted",
        data: insufficient,
        errorName: "InsufficientBalance",
        args: [BigInt(1), BigInt(2)]
      })
    }).pipe(Effect.provide(layer))
  })

  it.effect("keeps the revert data of a simulation that the ABI does not decode", () => {
    const { layer } = setup({
      eth_simulateV1: () => simulated({ status: "0x0", returnData: "0xdeadbeef", gasUsed: "0x5208", logs: [] })
    })
    return Effect.gen(function*() {
      const error = yield* Effect.flip(token.simulate({ functionName: "decimals", blockTag: "latest" }))
      expect(error.reason).toStrictEqual(
        new EvmContract.Reverted({ functionName: "decimals", data: EvmHexData.make("0xdeadbeef") })
      )
    }).pipe(Effect.provide(layer))
  })

  it.effect("decodes revert data as an ABI error, Error(string) or Panic(uint256)", () =>
    Effect.gen(function*() {
      expect(yield* token.decodeRevert({ data: EvmHexData.make(insufficient) })).toStrictEqual({
        errorName: "InsufficientBalance",
        args: [BigInt(1), BigInt(2)]
      })
      expect(yield* token.decodeRevert({ data: EvmHexData.make(errorString) })).toStrictEqual({
        errorName: "Error",
        args: ["ERC20: transfer amount exceeds balance"]
      })
      expect(yield* token.decodeRevert({ data: EvmHexData.make(panic) })).toStrictEqual({
        errorName: "Panic",
        args: [BigInt(0x11)]
      })
      for (const data of ["0x", "0xdeadbeef"]) {
        const error = yield* Effect.flip(token.decodeRevert({ data: EvmHexData.make(data) }))
        expect(error.reason).toStrictEqual(new EvmContract.DecodeFailed({ data: EvmHexData.make(data) }))
        expect(error.message).toBe(`revert data of ${TOKEN}: DecodeFailed`)
      }
    }))
})
