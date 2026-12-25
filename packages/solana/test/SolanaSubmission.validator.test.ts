import type { SolanaAddress } from "@effect-blockchain/solana/SolanaAddress"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { funded, generate, layer, poll, SOL, transfer, url } from "./utils/validator.ts"
import { workflowOf } from "./utils/workflow.ts"

const balanceOf = (address: SolanaAddress) =>
  Effect.flatMap(SolanaRpc.SolanaRpc, (rpc) => Effect.map(rpc.getBalance({ address }), ({ value }) => value))

// The scenarios the stories cannot assert: the balances, the stored form of an attempt and the error of a rejection.
// A broadcast lost on its way and the expiry of an attempt are told by `SolanaSubmission.stories.test.ts` and
// `SolanaSubmission.node.stories.test.ts`
describe.skipIf(url === "")("SolanaSubmission on solana-test-validator", { timeout: 120_000 }, () => {
  it.live("confirms a transfer through the workflow and tells each step to the hooks", () =>
    Effect.gen(function*() {
      const payer = yield* funded
      const other = yield* generate
      const workflow = yield* workflowOf({ signer: payer })
      const payload = { instructions: [transfer(payer.address, other.address, SOL / BigInt(10))] as const }
      // the same key twice: the second execution joins the first, and nothing is signed again
      const execute = workflow.transactions.workflow.execute({ key: "transfer-1", payload })
      const [outcome, again] = yield* Effect.all([execute, execute]).pipe(Effect.provide(workflow.layer))
      expect(again).toStrictEqual(outcome)
      const attempts = workflow.signed("transfer-1")
      expect(attempts).toHaveLength(1)
      expect(outcome).toMatchObject({ _tag: "Confirmed", hash: attempts[0]?.hash, attempts })
      expect(workflow.tags("transfer-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Included", "Confirmed"])
      expect(yield* balanceOf(other.address)).toBe(SOL / BigInt(10))
      // the attempt holds what its status lookup needs, and the journal stores it
      const [attempt] = attempts
      expect(attempt !== undefined && attempt.blockhashSlot > BigInt(0)).toBe(true)
      expect(attempt !== undefined && attempt.lastValidBlockHeight > BigInt(150)).toBe(true)
      const codec = Schema.toCodecJson(SolanaSubmission.SolanaAttempt)
      expect(
        Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(attempt!))))
      ).toStrictEqual(attempt)
    }).pipe(Effect.provide(layer)))

  it.live("keeps two executions of one account in flight at once", () =>
    Effect.gen(function*() {
      const payer = yield* funded
      const first = yield* generate
      const second = yield* generate
      const workflow = yield* workflowOf({ signer: payer })
      const execute = (key: string, to: SolanaAddress) =>
        workflow.transactions.workflow.execute({
          key,
          payload: { instructions: [transfer(payer.address, to, SOL / BigInt(10))] }
        })
      const outcomes = yield* Effect.all([execute("first", first.address), execute("second", second.address)], {
        concurrency: "unbounded"
      }).pipe(Effect.provide(workflow.layer))
      expect(outcomes.map((outcome) => outcome._tag)).toStrictEqual(["Confirmed", "Confirmed"])
      expect(workflow.signed("first")).toHaveLength(1)
      expect(workflow.signed("second")).toHaveLength(1)
      expect(workflow.signed("first")[0]?.hash).not.toBe(workflow.signed("second")[0]?.hash)
      // both were signed before either was final: the lane allocates nothing, so neither waits for the other
      const tags = workflow.events.map((event) => event._tag)
      expect(tags.lastIndexOf("Signed") < tags.indexOf("Confirmed")).toBe(true)
      expect(yield* balanceOf(first.address)).toBe(SOL / BigInt(10))
      expect(yield* balanceOf(second.address)).toBe(SOL / BigInt(10))
    }).pipe(Effect.provide(layer)))

  it.live("rejects instructions that would fail at prepare, before anything is signed", () =>
    Effect.gen(function*() {
      const payer = yield* funded
      const workflow = yield* workflowOf({ signer: payer })
      // more than the payer holds
      const payload = { instructions: [transfer(payer.address, (yield* generate).address, SOL * BigInt(10))] as const }
      const outcome = yield* workflow.transactions.workflow.execute({ key: "too-much", payload }).pipe(
        Effect.provide(workflow.layer)
      )
      expect(outcome).toMatchObject({
        _tag: "Rejected",
        error: {
          _tag: "SolanaSimulationError",
          reason: { _tag: "SimulationFailed", error: { InstructionError: [2, { Custom: 1 }] } }
        }
      })
      expect(workflow.tags("too-much")).toStrictEqual(["Rejected"])
      // no transaction, so no fee: the airdrop is all the account ever held, once it is finalized
      const balance = yield* balanceOf(payer.address).pipe(
        Effect.repeat({ schedule: poll, until: (lamports) => lamports > BigInt(0) })
      )
      expect(balance).toBe(SOL)
    }).pipe(Effect.provide(layer)))
})
