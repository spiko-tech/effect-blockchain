// What the suite against Solana devnet shares. It is run by hand and is no CI job:
// `SOLANA_DEVNET_RPC_URL=https://api.devnet.solana.com pnpm vitest run packages/solana/test/SolanaSubmission.devnet.test.ts`
// It is skipped without `SOLANA_DEVNET_RPC_URL`. `SOLANA_DEVNET_SECRET_KEY` is the base58 secret key (64 bytes) of an
// account that already holds SOL on devnet: without it a key is generated and funded by airdrop.
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import { generate } from "./validator.ts"

export const url = process.env.SOLANA_DEVNET_RPC_URL ?? ""

const secretKey = process.env.SOLANA_DEVNET_SECRET_KEY ?? ""

export const layer = SolanaRelayer.layer().pipe(
  Layer.provideMerge(
    SolanaRpc.layer({ network: "SolanaDevnet", endpoints: [{ name: "devnet", url: Redacted.make(url) }] })
  ),
  Layer.provide(FetchHttpClient.layer)
)

// spaced for a public endpoint, which limits the requests of each caller
export const poll = Schedule.spaced("2 seconds")

// what one run of the suite spends: two transfers of `AMOUNT` and their fees
export const AMOUNT = BigInt(1_000_000)
const AIRDROP = BigInt(50_000_000)
const MINIMUM = AMOUNT * BigInt(5)

// One raw JSON-RPC request, which keeps the exact answer of the endpoint: its result, its error or its HTTP status
export const raw = (method: string, params: ReadonlyArray<unknown>) =>
  Effect.promise(async (): Promise<{ readonly result?: unknown; readonly error?: unknown }> => {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      })
      const text = await response.text()
      try {
        // a slot fits in a double until 2^53, far above the slots of today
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

// an error of the endpoint in one line: the method, the reason and the answer it gave
export const explain = (error: SolanaRpc.SolanaRpcError) => {
  const code = error.code === undefined ? "" : ` (code ${error.code})`
  const cause = error.cause instanceof Error ? error.cause.message : String(error.cause)
  return `${error.method} failed with ${error.reason._tag}${code}: ${cause}`
}

const balanceOf = Effect.fnUntraced(function*(signer: SolanaSigner.SolanaSigner) {
  const rpc = yield* SolanaRpc.SolanaRpc
  return (yield* rpc.getBalance({ address: signer.address })).value
})

// The account that pays in the scenarios that land a transaction, or why there is none. The public endpoints of
// devnet and testnet closed their RPC faucet and refuse `requestAirdrop`: the airdrop is for an endpoint that still has
// one, and is asked again only when the endpoint limits the rate
const fund = Effect.gen(function*() {
  if (secretKey !== "") {
    const signer = yield* SolanaSigner.fromPrivateKey({ key: Redacted.make(secretKey) })
    const balance = yield* balanceOf(signer)
    return balance >= MINIMUM
      ? Result.succeed(signer)
      : Result.fail(`${signer.address} holds ${balance} lamports on devnet, the suite needs ${MINIMUM}`)
  }
  const signer = yield* generate
  const airdrop = yield* raw("requestAirdrop", [signer.address, Number(AIRDROP), { commitment: "confirmed" }]).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("5 seconds"),
      times: 2,
      until: (answer) => !JSON.stringify(answer.error ?? "").includes("429")
    })
  )
  if (typeof airdrop.result !== "string") {
    return Result.fail(
      `the endpoint refused requestAirdrop: ${JSON.stringify(airdrop.error)}. Pass the base58 secret key of an ` +
        "account funded on devnet as SOLANA_DEVNET_SECRET_KEY"
    )
  }
  // `getBalance` reads the finalized balance
  const balance = yield* balanceOf(signer).pipe(
    Effect.repeat({ schedule: poll, until: (lamports) => lamports >= AIRDROP }),
    Effect.timeoutOption("2 minutes")
  )
  return balance._tag === "Some"
    ? Result.succeed(signer)
    : Result.fail(`the airdrop ${airdrop.result} to ${signer.address} was not finalized after 2 minutes`)
}).pipe(
  Effect.catch((error) =>
    Effect.succeed(
      Result.fail(error._tag === "SolanaRpcError" ? explain(error) : "SOLANA_DEVNET_SECRET_KEY is invalid")
    )
  ),
  Effect.provide(layer)
)

let funding: Promise<Result.Result<SolanaSigner.SolanaSigner, string>> | undefined

// funded once for the run: every scenario pays from the same account, as an airdrop is scarce
export const payer = Effect.promise(() => funding ??= Effect.runPromise(fund))
