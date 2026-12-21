// What the tests against a local network share: they run with
// `docker run -p 8000:8000 stellar/quickstart --local --enable rpc`, then
// `QUICKSTART_RPC_URL=http://127.0.0.1:8000/rpc pnpm vitest run`, and are skipped otherwise.
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import { Asset, Operation } from "@stellar/stellar-sdk"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"

export const url = process.env.QUICKSTART_RPC_URL ?? ""

// the local friendbot funds a new account
export const fund = (address: string) =>
  Effect.promise(async () => {
    const response = await fetch(new URL(`/friendbot?addr=${address}`, url))
    if (!response.ok) throw new Error(`friendbot did not fund ${address}`)
  })

export const payment = (destination: string, amount: string) =>
  StellarXdr.fromOperation(Operation.payment({ destination, asset: Asset.native(), amount }))

export const layer = StellarRelayer.layer().pipe(
  Layer.provideMerge(
    StellarRpc.layer({ network: "StellarStandalone", endpoints: [{ name: "quickstart", url: Redacted.make(url) }] })
  ),
  Layer.provide(FetchHttpClient.layer)
)

export const poll = Schedule.spaced("200 millis")
