import * as Submission from "@effect-blockchain/core/Submission"
import type { SolanaAddress } from "@effect-blockchain/solana/SolanaAddress"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import type * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import type { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { funded, generate, layer, poll, SOL, transfer, url } from "./utils/validator.ts"

type TransferEvent = TransactionHooks.TransactionEvent<
  SolanaSubmission.SolanaAttempt,
  SolanaTransactionHash,
  SolanaRpc.SolanaTransactionError,
  SolanaSubmission.SolanaSubmissionError
>

// The real `TransactionWorkflow` over the `SolanaSubmission` of `signer`, on the memory engine, with hooks that
// record every event. `submission` wraps the adapter, to lose a broadcast on its way to the validator
const workflowOf = Effect.fnUntraced(function*(options: {
  readonly signer: SolanaSigner.SolanaSigner
  readonly policy?: Submission.PolicyOptions | undefined
  readonly submission?:
    | ((submission: SolanaSubmission.SolanaSubmission) => SolanaSubmission.SolanaSubmission)
    | undefined
}) {
  const events: Array<TransferEvent> = []
  const transactions = TransactionWorkflow.make({
    name: "SolanaTransfers",
    submission: (options.submission ?? ((submission) => submission))(
      SolanaSubmission.make({ signer: options.signer })
    ),
    policy: yield* Submission.makePolicy(options.policy),
    pollInterval: "200 millis",
    retry: Schedule.spaced("200 millis"),
    isFinal: SolanaSubmission.isFinal
  })
  const hooks = TransactionHooks.layer((event) =>
    transactions.isEvent(event)
      ? Effect.sync(() => void events.push(event))
      : Effect.die("an event of another workflow")
  )
  return {
    transactions,
    events,
    tags: (key: string) => events.filter((event) => event.key === key).map((event) => event._tag),
    signed: (key: string) =>
      events.flatMap((event) => event.key === key && event._tag === "Signed" ? [event.signed] : []),
    layer: transactions.layer.pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory),
      Layer.provide([Sequencer.layerMemory, hooks])
    )
  }
})

const balanceOf = (address: SolanaAddress) =>
  Effect.flatMap(SolanaRpc.SolanaRpc, (rpc) => Effect.map(rpc.getBalance({ address }), ({ value }) => value))

// A relayer whose first `sign` takes the oldest blockhash the validator still accepts, a real one that expires 120
// blocks sooner than the latest: the expiry is then proven by the validator without waiting 150 blocks for it
const layerOldBlockhash = Layer.unwrap(Effect.gen(function*() {
  const rpc = yield* SolanaRpc.SolanaRpc
  let used = false
  const oldest = Effect.gen(function*() {
    const head = yield* rpc.getSlot({ commitment: "confirmed" })
    const from = head > BigInt(121) ? head - BigInt(120) : BigInt(1)
    const [slot = head] = yield* rpc.getBlocksWithLimit({ startSlot: from, limit: 1, commitment: "confirmed" })
    const block = yield* rpc.getBlock({ slot, commitment: "confirmed", transactionDetails: "none", rewards: false })
    if (block.blockHeight === null) return yield* Effect.die("the validator answered a block without its height")
    // `get_blockhash_last_valid_block_height` in https://github.com/anza-xyz/agave/blob/v3.1.10/runtime/src/bank.rs:
    // a blockhash is valid for the 150 blocks after its own
    return { slot, blockhash: block.blockhash, lastValidBlockHeight: block.blockHeight + BigInt(150) }
  })
  return SolanaRelayer.layer().pipe(
    Layer.provide(Layer.succeed(
      SolanaRpc.SolanaRpc,
      SolanaRpc.SolanaRpc.of({
        ...rpc,
        getLatestBlockhash: (options) =>
          Effect.suspend(() => {
            if (used) return rpc.getLatestBlockhash(options)
            used = true
            return oldest
          })
      })
    ))
  )
}))

describe.skipIf(url === "")("SolanaSubmission on solana-test-validator", { timeout: 120_000 }, () => {
  it.live("confirms a transfer through the workflow and tells each step to the hooks", () =>
    Effect.gen(function*() {
      const payer = yield* funded
      const other = yield* generate
      const workflow = yield* workflowOf({ signer: payer })
      const intent = { instructions: [transfer(payer.address, other.address, SOL / BigInt(10))] as const }
      // the same key twice: the second execution joins the first, and nothing is signed again
      const execute = workflow.transactions.workflow.execute({ key: "transfer-1", intent })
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
          intent: { instructions: [transfer(payer.address, to, SOL / BigInt(10))] }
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
      const intent = { instructions: [transfer(payer.address, (yield* generate).address, SOL * BigInt(10))] as const }
      const outcome = yield* workflow.transactions.workflow.execute({ key: "too-much", intent }).pipe(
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

  it.live("broadcasts again a transaction that never reached the validator", () =>
    Effect.gen(function*() {
      const payer = yield* funded
      const other = yield* generate
      let broadcasts = 0
      const workflow = yield* workflowOf({
        signer: payer,
        policy: { rebroadcastAfter: "2 seconds" },
        // the first broadcast succeeds for the caller and sends nothing
        submission: (submission) => ({
          ...submission,
          broadcast: (attempt) => Effect.suspend(() => ++broadcasts === 1 ? Effect.void : submission.broadcast(attempt))
        })
      })
      const outcome = yield* workflow.transactions.workflow.execute({
        key: "lost",
        intent: { instructions: [transfer(payer.address, other.address, SOL / BigInt(10))] }
      }).pipe(Effect.provide(workflow.layer))
      const attempts = workflow.signed("lost")
      expect(attempts).toHaveLength(1)
      expect(outcome).toMatchObject({ _tag: "Confirmed", hash: attempts[0]?.hash })
      expect(broadcasts).toBe(2)
      expect(workflow.tags("lost")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Included", "Confirmed"])
      expect(yield* balanceOf(other.address)).toBe(SOL / BigInt(10))
    }).pipe(Effect.provide(layer)))

  it.live(
    "signs again once the validator proves the first attempt expired, and never before",
    () =>
      Effect.gen(function*() {
        const relayer = yield* SolanaRelayer.SolanaRelayer
        const payer = yield* funded
        const other = yield* generate
        const lost = new Set<string>()
        const workflow = yield* workflowOf({
          signer: payer,
          // `replace` is asked every 3 seconds and answers `NotReplaceableYet` while the first attempt can land
          policy: { rebroadcastAfter: "5 seconds", replaceAfter: "3 seconds", maxAttempts: 3 },
          // the first attempt never reaches the validator, whatever sends it
          submission: (submission) => ({
            ...submission,
            broadcast: (attempt) =>
              Effect.suspend(() => {
                if (lost.size === 0) lost.add(attempt.hash)
                return lost.has(attempt.hash) ? Effect.void : submission.broadcast(attempt)
              })
          })
        })
        const intent = { instructions: [transfer(payer.address, other.address, SOL / BigInt(10))] as const }
        const outcome = yield* workflow.transactions.workflow.execute({ key: "expiring", intent }).pipe(
          Effect.provide(workflow.layer)
        )
        const attempts = workflow.signed("expiring")
        expect(attempts).toHaveLength(2)
        const [first, second] = attempts
        if (first === undefined || second === undefined) return yield* Effect.die("two attempts were signed")
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: second.hash, attempts })
        expect(second.lastValidBlockHeight > first.lastValidBlockHeight).toBe(true)
        expect(second.computeUnitPrice >= first.computeUnitPrice).toBe(true)
        // the second attempt follows the expiry: `Expired` then `Signed`, or a `replace` that read the expiry first
        const tags = workflow.tags("expiring")
        expect(tags.slice(0, 3)).toStrictEqual(["Prepared", "Signed", "Broadcast"])
        expect(tags.includes("Expired") || tags.includes("Replaced")).toBe(true)
        expect(tags.at(-1)).toBe("Confirmed")
        // only one transfer landed
        expect(yield* balanceOf(other.address)).toBe(SOL / BigInt(10))
        expect(yield* relayer.fetchTransactionStatus(first)).toStrictEqual({ _tag: "Expired" })

        // with a confirmed attempt, the adapter signs nothing more
        const submission = SolanaSubmission.make({ signer: payer })
        const prepared = yield* submission.prepare(intent)
        expect(
          yield* Effect.flip(submission.sign({ intent, prepared, sequence: undefined, previous: [first, second] }))
        ).toMatchObject({ _tag: "SolanaAttemptNotExpired", hash: second.hash, status: "Confirmed" })
        expect(
          yield* Effect.flip(
            submission.replace({ intent, prepared, attempts: [first, second], policy: yield* Submission.makePolicy() })
          )
        ).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "NotReplaceableYet" } })
      }).pipe(Effect.provide(layerOldBlockhash), Effect.provide(layer)),
    240_000
  )
})
