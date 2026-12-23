// What the tests against a local devnet share: they run with starknet-devnet 0.12.0 started with `--seed 0`, then
// `STARKNET_DEVNET_RPC_URL=http://127.0.0.1:5050 pnpm vitest run`, and are skipped otherwise.
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import { STRK_TOKEN_ADDRESS } from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"

export const url = process.env.STARKNET_DEVNET_RPC_URL ?? ""

// the second account `starknet-devnet --seed 0` predeploys and prints:
// https://0xspaceshard.github.io/starknet-devnet/docs/predeployed
export const TO = StarknetAddress.make("0x049dfb8ce986e21d354ac93ea65e6a11f639c1934ea253e5ff14ca62eca0f38e")

export const STRK = BigInt("1000000000000000000")

// `transfer(recipient, amount)` of the STRK token, the amount being a u256 as two felts
export const transfer = (to: StarknetAddress, amount: bigint): StarknetRelayer.StarknetCall => ({
  contractAddress: STRK_TOKEN_ADDRESS,
  entrypoint: "transfer",
  calldata: [to, `0x${amount.toString(16)}`, "0x0"]
})

export const layer = StarknetRelayer.layer().pipe(
  // devnet's default chain ID is the one of Sepolia
  Layer.provideMerge(
    StarknetRpc.layer({ network: "StarknetSepolia", endpoints: [{ name: "devnet", url: Redacted.make(url) }] })
  ),
  Layer.provide(FetchHttpClient.layer)
)

export const poll = Schedule.spaced("50 millis")
