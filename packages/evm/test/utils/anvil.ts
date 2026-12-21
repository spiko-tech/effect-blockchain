// What the tests against a local Anvil share: they run with `anvil`, then
// `ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run`, and are skipped otherwise.
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"

export const url = process.env.ANVIL_RPC_URL ?? ""

// Anvil's second account: https://getfoundry.sh/anvil/overview
export const TO = Schema.decodeSync(EvmAddress)("0x70997970c51812dc3a010c7d01b50e0d17dc79c8")
export const REVERTING = Schema.decodeSync(EvmAddress)("0x" + "5e".repeat(20))

// Anvil's own methods, outside the standard `EvmRpc`
export const anvil = (method: string, params: ReadonlyArray<Schema.Json>) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  )

export const layer = EvmRelayer.layer().pipe(
  Layer.provideMerge(EvmRpc.layer({ network: "Anvil", endpoints: [{ name: "anvil", url: Redacted.make(url) }] })),
  Layer.provide(FetchHttpClient.layer)
)

export const poll = Schedule.spaced("50 millis")
