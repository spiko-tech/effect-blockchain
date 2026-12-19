import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmContract from "@effect-blockchain/evm/EvmContract"
import type { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import type * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import type * as Effect from "effect/Effect"
import { describe, expect, it } from "tstyche"

declare const address: EvmAddress
declare const owner: `0x${string}`
declare const data: EvmHexData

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
    name: "metadata",
    stateMutability: "pure",
    inputs: [],
    outputs: [{ name: "name", type: "string" }, { name: "decimals", type: "uint8" }]
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }],
    outputs: [{ name: "", type: "bool" }]
  },
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
  { type: "error", name: "Unauthorized", inputs: [{ name: "caller", type: "address" }] }
] as const

const token = EvmContract.make({ address, abi })

type Failure = EvmContract.EvmContractError | EvmRpc.EvmRpcError

describe("EvmContract.make", () => {
  it("keeps the ABI and the address", () => {
    expect(token.abi).type.toBe<typeof abi>()
    expect(token.address).type.toBe<EvmAddress>()
  })
})

describe("read", () => {
  it("infers the result of a view or pure function", () => {
    expect(token.read({ functionName: "balanceOf", args: [owner], blockTag: "latest" })).type.toBe<
      Effect.Effect<bigint, Failure, EvmRpc.EvmRpc>
    >()
    expect(token.read({ functionName: "metadata", blockTag: "latest" })).type.toBe<
      Effect.Effect<readonly [string, number], Failure, EvmRpc.EvmRpc>
    >()
  })

  it("rejects a state-changing function, wrong arguments and a missing block", () => {
    expect(token.read).type.not.toBeCallableWith({
      functionName: "transfer",
      args: [owner, BigInt(1)],
      blockTag: "latest"
    })
    expect(token.read).type.not.toBeCallableWith({ functionName: "balanceOf", args: [BigInt(1)], blockTag: "latest" })
    expect(token.read).type.not.toBeCallableWith({ functionName: "balanceOf", blockTag: "latest" })
    expect(token.read).type.not.toBeCallableWith({ functionName: "metadata" })
  })
})

describe("simulate", () => {
  it("infers the result of any function at any block id", () => {
    expect(token.simulate({ functionName: "transfer", args: [owner, BigInt(1)], blockHash: data })).type.toBe<
      Effect.Effect<boolean, Failure, EvmRpc.EvmRpc>
    >()
  })
})

describe("write", () => {
  it("returns the fields of EvmRelayer.sign", () => {
    expect(token.write({ functionName: "transfer", args: [owner, BigInt(1)] })).type.toBe<
      Effect.Effect<EvmContract.EvmContractCall, EvmContract.EvmContractError>
    >()
  })

  it("accepts a value for a payable function only", () => {
    expect(token.write).type.toBeCallableWith({ functionName: "deposit", value: BigInt(1) })
    expect(token.write).type.not.toBeCallableWith({
      functionName: "transfer",
      args: [owner, BigInt(1)],
      value: BigInt(1)
    })
  })

  it("rejects a view function", () => {
    expect(token.write).type.not.toBeCallableWith({ functionName: "balanceOf", args: [owner] })
  })
})

describe("decodeRevert", () => {
  it("infers the errors of the ABI, Error(string) and Panic(uint256)", () => {
    expect(token.decodeRevert({ data })).type.toBe<
      Effect.Effect<
        | { readonly errorName: "Unauthorized"; readonly args: readonly [`0x${string}`] }
        | { readonly errorName: "Error"; readonly args: readonly [message: string] }
        | { readonly errorName: "Panic"; readonly args: readonly [code: bigint] },
        EvmContract.EvmContractError
      >
    >()
  })
})
