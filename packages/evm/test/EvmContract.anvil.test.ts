import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmContract from "@effect-blockchain/evm/EvmContract"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import { getAddress } from "viem"

// runs against a local Anvil (`anvil`, then `ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run`), skipped otherwise
const url = process.env.ANVIL_RPC_URL ?? ""

// Anvil's first well-known key: https://getfoundry.sh/anvil/overview
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
const STORE = EvmAddress.make("0x" + "c0".repeat(20))

const abi = [
  { type: "function", name: "get", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  {
    type: "function",
    name: "set",
    stateMutability: "nonpayable",
    inputs: [{ name: "value", type: "uint256" }],
    outputs: []
  },
  { type: "function", name: "boom", stateMutability: "view", inputs: [], outputs: [] },
  { type: "error", name: "ZeroValue", inputs: [{ name: "caller", type: "address" }] }
] as const

// hand-assembled, without a compiler: `get()` returns slot 0, `set(v)` stores `v` in slot 0 and reverts with
// `ZeroValue(msg.sender)` when `v` is 0, and any other selector reverts with `Panic(1)`
const CODE = "0x60003560e01c80636d4ce63c14602f57806360fe47b114603b57634e487b7160e01b600052600160045260246000fd5b" +
  "60005460005260206000f35b60043580605757632fb48a2760e01b6000523360045260246000fd5b60005500"

// Anvil's own methods, outside the standard `EvmRpc`
const anvil = (method: string, params: ReadonlyArray<Schema.Json>) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  )

const layer = EvmRelayer.layer().pipe(
  Layer.provideMerge(EvmRpc.layer({ network: "Anvil", endpoints: [{ name: "anvil", url: Redacted.make(url) }] })),
  Layer.provide(FetchHttpClient.layer)
)

describe.skipIf(url === "")("EvmContract on Anvil", () => {
  it.live("reads, simulates and writes a contract, and decodes its reverts", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      yield* anvil("anvil_setCode", [STORE, CODE])
      const store = EvmContract.make({ address: STORE, abi })

      expect(yield* store.simulate({ functionName: "set", args: [BigInt(7)], blockTag: "latest" })).toBeUndefined()
      const zero = yield* Effect.flip(
        store.simulate({ functionName: "set", args: [BigInt(0)], from: signer.address, blockTag: "latest" })
      )
      expect(zero.reason).toMatchObject({
        _tag: "Reverted",
        errorName: "ZeroValue",
        args: [getAddress(signer.address)]
      })
      const panic = yield* Effect.flip(store.simulate({ functionName: "boom", blockTag: "latest" }))
      expect(panic.reason).toMatchObject({ _tag: "Reverted", errorName: "Panic", args: [BigInt(1)] })
      // the relayer's gas estimate reverts too, and the engine drops the revert data of `eth_estimateGas`
      const refused = yield* Effect.flip(
        relayer.sign({ signer, ...yield* store.write({ functionName: "set", args: [BigInt(0)] }) })
      )
      expect(refused).toMatchObject({ _tag: "EvmSimulationError", reason: { _tag: "SimulationFailed" } })

      const value = BigInt(Date.now())
      const { hash, signed } = yield* relayer.sign({
        signer,
        ...yield* store.write({ functionName: "set", args: [value] })
      })
      yield* relayer.broadcast({ signed })
      yield* relayer.awaitConfirmation({ hash, poll: Schedule.spaced("50 millis") })
      expect(yield* store.read({ functionName: "get", blockTag: "latest" })).toBe(value)
      const reverted = yield* Effect.flip(store.read({ functionName: "boom", blockTag: "latest" }))
      expect(reverted).toMatchObject({ _tag: "EvmRpcError", reason: { _tag: "Rejected" }, code: 3 })
    }).pipe(Effect.provide(layer)))
})
