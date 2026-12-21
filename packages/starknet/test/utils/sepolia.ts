// What the suite against Starknet Sepolia shares. It is run by hand and is no CI job:
// `STARKNET_SEPOLIA_RPC_URL=<url> pnpm vitest run packages/starknet/test/StarknetSubmission.sepolia.test.ts`
// It is skipped without `STARKNET_SEPOLIA_RPC_URL`, an endpoint of the JSON-RPC spec v0.10.
// `STARKNET_SEPOLIA_ACCOUNT_ADDRESS` is a deployed account, and `STARKNET_SEPOLIA_PRIVATE_KEY` its Stark private key:
// the scenarios that send a transaction need both, and STRK on the account. `STARKNET_SEPOLIA_ACCOUNT_TYPE` names the
// account contract (`openzeppelin`, `argent` or `braavos`) for the expectations that depend on it.
// The key is read here only, wrapped in a `Redacted`, and never printed.
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"

export const url = process.env.STARKNET_SEPOLIA_RPC_URL ?? ""

const address = process.env.STARKNET_SEPOLIA_ACCOUNT_ADDRESS ?? ""
const key = process.env.STARKNET_SEPOLIA_PRIVATE_KEY ?? ""

export const account = address === "" ? undefined : Schema.decodeSync(StarknetAddress)(address)

export const hasKey = account !== undefined && key !== ""

export const accountType = (process.env.STARKNET_SEPOLIA_ACCOUNT_TYPE ?? "").toLowerCase()

export const layer = StarknetRelayer.layer().pipe(
  Layer.provideMerge(
    StarknetRpc.layer({ network: "StarknetSepolia", endpoints: [{ name: "sepolia", url: Redacted.make(url) }] })
  ),
  Layer.provide(FetchHttpClient.layer)
)

export const poll = Schedule.spaced("2 seconds")

// the signer of the account, for the scenarios that are skipped without the address and the key
export const signer = Effect.suspend(() =>
  account === undefined || key === ""
    ? Effect.die("STARKNET_SEPOLIA_ACCOUNT_ADDRESS and STARKNET_SEPOLIA_PRIVATE_KEY are not set")
    : StarknetSigner.fromPrivateKey({ address: account, key: Redacted.make(key) })
)

// a signer of `address` with a key made for the test: what it signs is never sent
export const throwaway = (address: StarknetAddress) =>
  StarknetSigner.fromPrivateKey({
    address,
    key: Redacted.make(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(31))).toString("hex")}`)
  })

// One raw JSON-RPC request, which keeps the exact answer of the endpoint: the library drops the `data` of an error,
// where a node puts the reason of a failed execution
export const raw = (method: string, params: unknown) =>
  Effect.promise(async (): Promise<{ readonly result?: unknown; readonly error?: unknown }> => {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      })
      const text = await response.text()
      try {
        const body: unknown = JSON.parse(text)
        if (typeof body === "object" && body !== null && ("result" in body || "error" in body)) return body
      } catch {
        // not JSON: the status and the text are the answer
      }
      return { error: `HTTP ${response.status}: ${text.slice(0, 200)}` }
    } catch (cause) {
      return { error: `no answer: ${String(cause)}` }
    }
  })
