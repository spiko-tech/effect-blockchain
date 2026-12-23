// What the tests against a local network share: they run with
// `docker run -p 8000:8000 -p 11626:11626 stellar/quickstart --local --enable rpc`, then
// `QUICKSTART_RPC_URL=http://127.0.0.1:8000/rpc QUICKSTART_ADMIN_URL=http://127.0.0.1:11626 pnpm vitest run
// packages/stellar/test --no-file-parallelism`, and are skipped otherwise. `QUICKSTART_ADMIN_URL` is the admin port
// of the validator, which `setLedgerLimit` needs: the tests that hold a transaction in the queue of the validator
// are skipped without it. The files run one at a time, as two of them change the ledger limit of the one validator.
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

export const adminUrl = process.env.QUICKSTART_ADMIN_URL ?? ""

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

// The classic operations a ledger of the local network holds, `maxTxSetSize` of its header, when no test lowered it
export const LEDGER_LIMIT = 100

// The ledger of the validator, from the `info` command of its admin port:
// https://github.com/stellar/stellar-core/blob/v30.0.0/docs/software/commands.md#http-commands
const validatorLedger = Effect.promise(async () => {
  const response = await fetch(new URL("/info", adminUrl))
  const body = await response.json() as {
    readonly info: { readonly ledger: { readonly num: number; readonly maxTxSetSize: number } }
  }
  return body.info.ledger
})

/**
 * Sets the classic operations a ledger holds, with the `upgrades` command of the validator, and returns once the
 * validator closed the ledger that carries the upgrade and the RPC node read it: about one second.
 *
 * The queue of a validator holds two ledgers of operations (`TRANSACTION_QUEUE_SIZE_MULTIPLIER` in
 * https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/HerderImpl.cpp#L64). A transaction of more operations than
 * the limit, and at most twice the limit, is therefore accepted in the queue and enters no ledger: it stays queued
 * until the limit is raised, or until the validator drops it, 4 ledgers later. A transaction of fewer operations
 * than the limit is not held back.
 */
export const setLedgerLimit = (operations: number) =>
  Effect.gen(function*() {
    if (adminUrl === "") return yield* Effect.die(new Error("QUICKSTART_ADMIN_URL is not set"))
    if ((yield* validatorLedger).maxTxSetSize !== operations) {
      // an upgrade time in the past: the validator proposes the upgrade for its next ledger
      yield* Effect.promise(() =>
        fetch(new URL(`/upgrades?mode=set&upgradetime=1970-01-01T00:00:00Z&maxtxsetsize=${operations}`, adminUrl))
      )
    }
    const upgraded = yield* validatorLedger.pipe(
      Effect.repeat({ until: (ledger) => ledger.maxTxSetSize === operations, schedule: Schedule.spaced("20 millis") })
    )
    // the RPC node queues with the limit of the last ledger it applied
    const rpc = yield* StellarRpc.StellarRpc
    yield* rpc.getLatestLedger.pipe(
      Effect.repeat({
        until: (latest) => latest.sequence >= BigInt(upgraded.num),
        schedule: Schedule.spaced("20 millis")
      })
    )
  }).pipe(
    Effect.timeoutOrElse({
      duration: "20 seconds",
      orElse: () => Effect.die(new Error(`the ledger limit did not become ${operations} within 20 seconds`))
    })
  )
