// `SolanaSubmission` on Solana devnet, where an endpoint keeps a part of the ledger only: the `Expired` proof of
// `SolanaRelayer.fetchTransactionStatus` is answered by a real provider. Run by hand: see `utils/devnet.ts`.
import * as Submission from "@effect-blockchain/core/Submission"
import type { SolanaAddress } from "@effect-blockchain/solana/SolanaAddress"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import type * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import { getBase58Decoder } from "@solana/kit"
import type * as Arr from "effect/Array"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import { AMOUNT, explain, layer, payer, poll, raw, url } from "./utils/devnet.ts"
import { generate, transfer } from "./utils/validator.ts"
import { workflowOf } from "./utils/workflow.ts"

// how long the endpoint is given to prove an expiry, once a finalized block has closed the window
const PROOF_TIMEOUT = "5 minutes"

// A blockhash is valid for 150 blocks, and its window is closed once the block after them is finalized. A ledger that
// holds fewer slots than this cannot hold the window when it closes: the margin covers the skipped slots and the
// time to finalize
const WINDOW_SLOTS = 600

// A scenario that lands a transaction, paid by the funded account. Without one it is skipped, with the reason. The
// skip is decided outside the effect: thrown inside, it would be logged as a failure of the test
const paid = (
  name: string,
  scenario: (
    signer: SolanaSigner.SolanaSigner
  ) => Effect.Effect<void, unknown, SolanaRelayer.SolanaRelayer | SolanaRpc.SolanaRpc>,
  timeout?: number
) =>
  it(name, async (ctx) => {
    const funding = await Effect.runPromise(payer)
    if (Result.isFailure(funding)) return ctx.skip(funding.failure)
    await Effect.runPromise(scenario(funding.success).pipe(Effect.provide(layer)), { signal: ctx.signal })
  }, timeout)

const balanceOf = (address: SolanaAddress) =>
  Effect.flatMap(SolanaRpc.SolanaRpc, (rpc) => Effect.map(rpc.getBalance({ address }), ({ value }) => value))

const seconds = (from: number, to: number) => `${((to - from) / 1000).toFixed(1)} s`

// a signature no transaction has: 64 random bytes
const unknownSignature = () =>
  SolanaTransactionHash.make(getBase58Decoder().decode(crypto.getRandomValues(new Uint8Array(64))))

const slotOf = (answer: { readonly result?: unknown }) => typeof answer.result === "number" ? answer.result : undefined

// Follows an attempt that is never sent, as an application polling `fetchTransactionStatus` does: until a finalized
// block closes its window, then until the endpoint proves the expiry. It fails when no proof comes in `PROOF_TIMEOUT`
const watchExpiry = Effect.fnUntraced(function*(attempt: SolanaSubmission.SolanaAttempt) {
  const rpc = yield* SolanaRpc.SolanaRpc
  const relayer = yield* SolanaRelayer.SolanaRelayer
  const signedAt = yield* Clock.currentTimeMillis
  const closing = yield* rpc.getEpochInfo({ commitment: "finalized" }).pipe(
    Effect.retry(poll),
    Effect.repeat({ schedule: poll, until: (finalized) => finalized.blockHeight > attempt.lastValidBlockHeight })
  )
  const closedAt = yield* Clock.currentTimeMillis
  const answers: Array<string> = []
  const read = relayer.fetchTransactionStatus(attempt).pipe(
    Effect.retry(poll),
    Effect.tap((status) => Effect.sync(() => void answers.push(status._tag)))
  )
  const proof = yield* read.pipe(
    Effect.repeat({ schedule: poll, until: (status) => status._tag === "Expired" }),
    Effect.timeoutOption(PROOF_TIMEOUT)
  )
  const provenAt = yield* Clock.currentTimeMillis
  const before = answers.length
  // what the adapter read last, with the slots the proof compares
  const retained = yield* Effect.result(rpc.getRetainedSignatureStatus({ signature: attempt.hash }))
  const lines = [
    `attempt ${attempt.hash}, never sent`,
    `  blockhash slot ${attempt.blockhashSlot}, last valid block height ${attempt.lastValidBlockHeight}`,
    `  window closed by the finalized slot ${closing.absoluteSlot} (block height ${closing.blockHeight}), ` +
    `${seconds(signedAt, closedAt)} after the signature`,
    Result.isSuccess(retained)
      ? `  getRetainedSignatureStatus: value ${JSON.stringify(retained.success.value)}, finalized slot ` +
        `${retained.success.finalizedSlot}, lowest slot ${retained.success.lowestSlot}`
      : `  ${explain(retained.failure)}`
  ]
  if (proof._tag === "None") {
    console.log([
      ...lines,
      `  never Expired: ${before} reads in ${PROOF_TIMEOUT} after the window closed answered ${
        [...new Set(answers)].join(", ")
      }`
    ].join("\n"))
    return yield* Effect.fail(`the endpoint did not prove the expiry in ${PROOF_TIMEOUT}`)
  }
  // an endpoint in front of several nodes can answer the next reads from a node that proves nothing
  yield* Effect.repeat(read, { schedule: poll, times: 4 })
  const later = answers.slice(before)
  console.log([
    ...lines,
    `  Expired ${seconds(closedAt, provenAt)} after the window closed, at read ${before} (${before - 1} NotFound)`,
    `  the ${later.length} reads after it: ${later.join(", ")}`
  ].join("\n"))
  return later
})

describe.skipIf(url === "")("SolanaSubmission on Solana devnet", { concurrent: false, timeout: 180_000 }, () => {
  paid("confirms a transfer through the workflow", (signer) =>
    Effect.gen(function*() {
      const other = yield* generate
      const workflow = yield* workflowOf({ signer, pollInterval: "2 seconds" })
      const payload = { instructions: [transfer(signer.address, other.address, AMOUNT)] as const }
      const outcome = yield* workflow.transactions.workflow.execute({ key: "transfer", payload }).pipe(
        Effect.provide(workflow.layer)
      )
      const attempts = workflow.signed("transfer")
      expect(attempts).toHaveLength(1)
      expect(outcome).toMatchObject({ _tag: "Confirmed", hash: attempts[0]?.hash, attempts })
      // `Included` is skipped when the first read after the broadcast already finds the block finalized
      expect(workflow.tags("transfer").filter((tag) => tag !== "Included")).toStrictEqual([
        "Prepared",
        "Signed",
        "Broadcast",
        "Confirmed"
      ])
      expect(yield* balanceOf(other.address)).toBe(AMOUNT)
    }))

  paid(
    "signs again once the endpoint proves that an attempt never sent expired, and confirms",
    (signer) =>
      Effect.gen(function*() {
        const relayer = yield* SolanaRelayer.SolanaRelayer
        const other = yield* generate
        const first = yield* Deferred.make<SolanaSubmission.SolanaAttempt>()
        const workflow = yield* workflowOf({
          signer,
          pollInterval: "2 seconds",
          policy: { rebroadcastAfter: "10 seconds", replaceAfter: "10 seconds", maxAttempts: 3 },
          onEvent: (event) =>
            event._tag === "Signed" ? Effect.asVoid(Deferred.succeed(first, event.signed)) : Effect.void,
          // the first attempt never reaches a node, whatever sends it: its window is the real one, about 150 blocks
          submission: (submission) => ({
            ...submission,
            broadcast: (attempt) =>
              Effect.flatMap(
                Deferred.await(first),
                (lost) => attempt.hash === lost.hash ? Effect.void : submission.broadcast(attempt)
              )
          })
        })
        const payload = { instructions: [transfer(signer.address, other.address, AMOUNT)] as const }
        const [outcome, later] = yield* Effect.all([
          workflow.transactions.workflow.execute({ key: "expiring", payload }).pipe(Effect.provide(workflow.layer)),
          Effect.flatMap(Deferred.await(first), watchExpiry)
        ], { concurrency: "unbounded" })
        const attempts = workflow.signed("expiring")
        expect(attempts).toHaveLength(2)
        const [lost, second] = attempts
        if (lost === undefined || second === undefined) return yield* Effect.die("two attempts were signed")
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: second.hash, attempts })
        expect(second.lastValidBlockHeight > lost.lastValidBlockHeight).toBe(true)
        // the second attempt follows the expiry: `Expired` then `Signed`, or a `replace` that read the expiry first
        const tags = workflow.tags("expiring")
        expect(tags.slice(0, 3)).toStrictEqual(["Prepared", "Signed", "Broadcast"])
        expect(tags.includes("Expired") || tags.includes("Replaced")).toBe(true)
        expect(tags.at(-1)).toBe("Confirmed")
        // only one transfer landed
        expect(yield* balanceOf(other.address)).toBe(AMOUNT)
        // once proven, the expiry is never taken back for a status the attempt cannot have
        expect(later.filter((tag) => tag !== "Expired" && tag !== "NotFound")).toStrictEqual([])
        expect((yield* relayer.fetchTransactionStatus(second))._tag).toBe("Confirmed")
      }),
    600_000
  )

  // The same proof without funds: the steps of the adapter are called as the workflow calls them, and no transaction
  // is ever sent, so the account that signs needs no SOL
  it.live(
    "proves the expiry of an attempt never sent through the steps of the adapter, without funds",
    () =>
      Effect.gen(function*() {
        const signer = yield* generate
        const other = yield* generate
        const submission = SolanaSubmission.make({ signer })
        const payload = { instructions: [transfer(signer.address, other.address, AMOUNT)] as const }
        // `prepare` simulates, which fails for an account without SOL: this budget is never spent
        const prepared = { fees: { computeUnitPrice: BigInt(1) }, computeUnitLimit: 1000 }
        const policy = yield* Submission.makePolicy()
        const observe = (attempts: Arr.NonEmptyReadonlyArray<SolanaSubmission.SolanaAttempt>) =>
          submission.observe({ payload, attempts, sequence: undefined })
        const first = yield* submission.sign({ payload, prepared, sequence: undefined, previous: [] })
        // while the window is open, nothing is signed next to the attempt
        expect(yield* observe([first])).toStrictEqual({ _tag: "NotFound" })
        expect(
          yield* Effect.flip(submission.sign({ payload, prepared, sequence: undefined, previous: [first] }))
        ).toMatchObject({ _tag: "SolanaAttemptNotExpired", hash: first.hash, status: "NotFound" })
        expect(
          yield* Effect.flip(submission.replace({ payload, prepared, attempts: [first], policy }))
        ).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "NotReplaceableYet" } })

        const later = yield* watchExpiry(first)
        expect(later.filter((tag) => tag !== "Expired" && tag !== "NotFound")).toStrictEqual([])
        // a read answered by a node that proves nothing is `NotFound`: the workflow reads again, as here
        const again = { schedule: poll, times: 10 }
        expect(
          yield* observe([first]).pipe(
            Effect.repeat({ ...again, until: (observation) => observation._tag === "Expired" })
          )
        ).toStrictEqual({ _tag: "Expired" })
        const second = yield* submission.sign({ payload, prepared, sequence: undefined, previous: [first] }).pipe(
          Effect.retry(again)
        )
        expect(second.hash).not.toBe(first.hash)
        expect(second.lastValidBlockHeight > first.lastValidBlockHeight).toBe(true)
        expect(second.computeUnitPrice).toBe(first.computeUnitPrice)
        // the second attempt can land: the submission is not expired any more
        expect(yield* observe([first, second])).toStrictEqual({ _tag: "NotFound" })
        expect(
          yield* Effect.flip(submission.replace({ payload, prepared, attempts: [first, second], policy }))
        ).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "NotReplaceableYet" } })
        const replacement = yield* submission.replace({ payload, prepared, attempts: [first], policy }).pipe(
          Effect.retry(again)
        )
        expect(replacement.computeUnitPrice > first.computeUnitPrice).toBe(true)
        expect(replacement.lastValidBlockHeight > first.lastValidBlockHeight).toBe(true)
      }).pipe(Effect.provide(layer)),
    600_000
  )

  it.live("reports what the endpoint answers to the requests of the Expired proof", () =>
    Effect.gen(function*() {
      const rpc = yield* SolanaRpc.SolanaRpc
      const signature = unknownSignature()
      const rounds = yield* Effect.forEach([1, 2, 3, 4, 5], () =>
        Effect.all({
          finalized: raw("getSlot", [{ commitment: "finalized" }]),
          statuses: raw("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]),
          firstAvailableBlock: raw("getFirstAvailableBlock", []),
          minimumLedgerSlot: raw("minimumLedgerSlot", [])
        }).pipe(Effect.delay("1 second")))
      const version = yield* raw("getVersion", [])
      // five rounds: one URL in front of several nodes shows it by ledgers that start at different slots
      const lowest = rounds.flatMap((round) => {
        const [first, minimum] = [slotOf(round.firstAvailableBlock), slotOf(round.minimumLedgerSlot)]
        return first === undefined || minimum === undefined ? [] : [Math.max(first, minimum)]
      })
      const finalized = rounds.flatMap((round) => slotOf(round.finalized) ?? [])
      const head = Math.max(...finalized)
      const depth = lowest.length === 0 ? undefined : head - Math.max(...lowest)
      // the first answer, as the slots of the others differ, and every distinct one for the start of the ledger
      const answers = (name: "finalized" | "statuses" | "firstAvailableBlock" | "minimumLedgerSlot") => {
        const distinct = [...new Set(rounds.map((round) => JSON.stringify(round[name])))]
        return name === "finalized" || name === "statuses" ? distinct[0] : distinct.join(" | ")
      }
      // what the adapter reads, with the retries of the layer: the raw requests above are the evidence
      const retained = yield* Effect.result(rpc.getRetainedSignatureStatus({ signature }))
      const provable = Result.isSuccess(retained) && retained.success.lowestSlot !== undefined &&
        retained.success.finalizedSlot - retained.success.lowestSlot >= BigInt(WINDOW_SLOTS)
      console.log([
        `endpoint ${new URL(url).host}, ${JSON.stringify(version.result ?? version.error)}`,
        `  getSlot finalized: ${answers("finalized")}`,
        `  getSignatureStatuses with searchTransactionHistory, unknown signature: ${answers("statuses")}`,
        `  getFirstAvailableBlock: ${answers("firstAvailableBlock")}`,
        `  minimumLedgerSlot: ${answers("minimumLedgerSlot")}`,
        depth === undefined
          ? "  the ledger start is unknown"
          : `  the ledger holds ${depth} slots below the finalized slot ${head}` +
            (new Set(lowest).size > 1
              ? `, and its start moved between ${Math.min(...lowest)} and ${Math.max(...lowest)}`
              : ""),
        Result.isSuccess(retained)
          ? `  getRetainedSignatureStatus: finalized slot ${retained.success.finalizedSlot}, lowest slot ` +
            `${retained.success.lowestSlot}`
          : `  ${explain(retained.failure)}`,
        provable
          ? `  Expired can be proven for an attempt whose window closes in the ${WINDOW_SLOTS} slots after its blockhash`
          : Result.isSuccess(retained) && retained.success.lowestSlot !== undefined
          // a shorter ledger still proves the expiry of an attempt whose blockhash slot it holds
          ? `  inconclusive: the ledger holds fewer than ${WINDOW_SLOTS} slots, so Expired is proven only for an ` +
            `attempt whose blockhash was read at the slot ${retained.success.lowestSlot} or later`
          : "  Expired cannot be proven here: the observation of a submission stays NotFound, and nothing is signed again"
      ].join("\n"))
      // a run where no raw request was answered, as under a rate limit, reports nothing
      expect(finalized.length).toBeGreaterThan(0)
      // the adapter reads what the raw requests show: a method the endpoint refuses fails its read
      if (lowest.length === rounds.length) expect(Result.isSuccess(retained)).toBe(true)
      if (lowest.length === 0 && finalized.length === rounds.length) expect(provable).toBe(false)
      if (Result.isSuccess(retained) && lowest.length > 0) {
        expect(retained.success.value).toBeNull()
        expect(Number(retained.success.lowestSlot) >= Math.min(...lowest)).toBe(true)
        expect(Number(retained.success.finalizedSlot) >= Math.min(...finalized)).toBe(true)
      }
    }).pipe(Effect.provide(layer)))
})
