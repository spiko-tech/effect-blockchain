import * as Submission from "@effect-blockchain/core/Submission"
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import * as StellarSigner from "@effect-blockchain/stellar/StellarSigner"
import * as StellarSubmission from "@effect-blockchain/stellar/StellarSubmission"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import {
  Address,
  Asset,
  FeeBumpTransaction,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  TransactionBuilder
} from "@stellar/stellar-sdk"
import type * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { layer, payment, poll, url } from "./utils/quickstart.ts"

type SubmissionEvent = TransactionHooks.TransactionEvent<
  StellarSubmission.StellarSubmissionAttempt,
  StellarSubmission.StellarSubmissionAttempt["hash"],
  StellarSubmission.StellarSubmissionFailure,
  StellarSubmission.StellarSubmissionError
>

// a new account funded by friendbot, which takes two requests at once and keeps a third one waiting for 30 seconds
const funded = Effect.gen(function*() {
  const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(Keypair.random().secret()) })
  yield* Effect.retry(
    Effect.tryPromise(async () => {
      const response = await fetch(new URL(`/friendbot?addr=${signer.address}`, url))
      if (!response.ok) throw new Error(`friendbot did not fund ${signer.address}`)
    }),
    { times: 10, schedule: Schedule.spaced("500 millis") }
  )
  return signer
})

const transfer = (name: string, from: string, to: string) =>
  StellarXdr.fromOperation(Operation.invokeContractFunction({
    contract: Asset.native().contractId(Networks.STANDALONE),
    function: name,
    args: [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(1, { type: "i128" })]
  }))

// the contract of the native asset, which the invocations call: creating it fails once it exists
const nativeContract = Effect.gen(function*() {
  const relayer = yield* StellarRelayer.StellarRelayer
  const signer = yield* funded
  const created = yield* relayer.sign({
    signer,
    operations: [StellarXdr.fromOperation(Operation.createStellarAssetContract({ asset: Asset.native() }))]
  }).pipe(Effect.tap((signed) => relayer.broadcast(signed)), Effect.result)
  if (created._tag === "Success") yield* relayer.awaitConfirmation({ ...created.success, poll })
})

// The real `TransactionWorkflow` over the submission of `options.signer`, on a memory engine and a memory sequencer
// of its own, with hooks that record every event. `submission` wraps the adapter, to keep a broadcast from the node
const workflowOver = Effect.fnUntraced(function*(
  options: Omit<StellarSubmission.StellarSubmissionOptions, "network"> & {
    readonly policy?: Submission.PolicyOptions
    // the inclusion fee per operation `prepare` answers, in place of the recent fees of the node, which the fee bumps
    // of the other scenarios raise
    readonly fee?: bigint
    readonly submission?: (submission: StellarSubmission.StellarSubmission) => StellarSubmission.StellarSubmission
  }
) {
  const { fee, policy, submission = (submission) => submission, ...account } = options
  const made = StellarSubmission.make({ network: "StellarStandalone", ...account })
  const priced: StellarSubmission.StellarSubmission = fee === undefined ? made : {
    ...made,
    prepare: (payload) => Effect.map(made.prepare(payload), ({ fees }) => ({ fees: { ...fees, fee } }))
  }
  const events: Array<SubmissionEvent> = []
  const transactions = TransactionWorkflow.make({
    name: "StellarQuickstart",
    submission: submission(priced),
    policy: yield* Submission.makePolicy(policy),
    pollInterval: "200 millis",
    retry: Schedule.spaced("200 millis"),
    isFinal: StellarSubmission.isFinal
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
    lane: StellarSubmission.laneKey("StellarStandalone", (account.channel ?? account.signer).address),
    // `workflow.execute` alone polls a suspended execution up to 30 seconds apart on the memory engine (effect 4.2.0,
    // `workflow/WorkflowEngine.ts`, `defaultRetrySchedule`): the final event tells when the outcome is there
    execute: Effect.fnUntraced(
      function*(key: string, ...operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>) {
        const payload = { key, payload: { operations } }
        yield* transactions.workflow.execute(payload, { discard: true })
        yield* Effect.sleep("50 millis").pipe(
          Effect.repeat({ until: () => events.some((event) => event.key === key && TransactionHooks.isFinal(event)) })
        )
        return yield* transactions.workflow.execute(payload)
      }
    ),
    layer: transactions.layer.pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory),
      Layer.provideMerge(Sequencer.layerMemory),
      Layer.provide(hooks),
      Layer.provideMerge(layer)
    )
  }
})

// keeps the first broadcast from the node: the attempt is signed and stored, and no validator ever holds it
const withoutFirstBroadcast = (instead: (attempt: StellarSubmission.StellarSubmissionAttempt) => Effect.Effect<
  void,
  StellarSubmission.StellarSubmissionError,
  StellarRelayer.StellarRelayer | StellarRpc.StellarRpc
> = () => Effect.void) =>
(submission: StellarSubmission.StellarSubmission): StellarSubmission.StellarSubmission => {
  let kept = false
  return {
    ...submission,
    broadcast: (attempt) =>
      Effect.suspend(() => {
        if (kept) return submission.broadcast(attempt)
        kept = true
        return instead(attempt)
      })
  }
}

// Each scenario has its own accounts, engine and sequencer. They run one at a time: friendbot serves two requests at
// a time. The replacement of a transaction a validator queues, and the fee cap, are stories of
// `StellarSubmission.stories.test.ts`
describe.skipIf(url === "")("StellarSubmission on quickstart", { concurrent: false, timeout: 90_000 }, () => {
  it.live("confirms a payment, and ends with Failed for a classic operation that fails in its ledger", () =>
    Effect.gen(function*() {
      const [signer, to] = yield* Effect.all([funded, funded], { concurrency: 2 })
      const h = yield* workflowOver({ signer, fee: BigInt(100) })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        const before = yield* relayer.fetchSequence({ address: signer.address })
        const outcome = yield* h.execute("payment-1", payment(to.address, "1"))
        if (outcome._tag !== "Confirmed") return expect(outcome).toMatchObject({ _tag: "Confirmed" })
        const [attempt] = outcome.attempts
        expect(outcome.attempts).toHaveLength(1)
        expect(attempt).toMatchObject({
          hash: outcome.hash,
          sequence: (before.sequence ?? BigInt(0)) + BigInt(1),
          fee: BigInt(100)
        })
        expect(attempt?.maxLedger).toBeGreaterThanOrEqual(before.ledger + BigInt(60))
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(yield* relayer.fetchTransactionStatus({ hash: outcome.hash })).toStrictEqual({
          _tag: "Confirmed",
          block: outcome.block
        })
        expect(yield* relayer.fetchSequence({ address: signer.address })).toMatchObject({ sequence: attempt?.sequence })
        expect(yield* (yield* Sequencer.Sequencer).allocations(h.lane)).toStrictEqual([])
        // classic operations are not simulated: the payment to an account that does not exist fails in its ledger
        const failed = yield* h.execute(
          "payment-2",
          payment(to.address, "1"),
          payment(Keypair.random().publicKey(), "1")
        )
        expect(failed).toMatchObject({
          _tag: "Failed",
          reason: { code: "txFailed", operations: ["paymentSuccess", "paymentNoDestination"] },
          attempts: [{ sequence: (attempt?.sequence ?? BigInt(0)) + BigInt(1), fee: BigInt(200) }]
        })
        expect(h.tags("payment-2")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Failed"])
      }).pipe(Effect.provide(h.layer))
    }))

  it.live("confirms a Soroban invocation through a channel, authorized by a cosigner's entry", () =>
    Effect.gen(function*() {
      const [signer, channel, owner, to] = yield* Effect.all([funded, funded, funded, funded], { concurrency: 2 })
      const h = yield* workflowOver({ signer, channel, cosigners: [owner] })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        yield* nativeContract
        const before = yield* relayer.fetchSequence({ address: channel.address })
        const untouched = yield* relayer.fetchSequence({ address: signer.address })
        const outcome = yield* h.execute("transfer-1", transfer("transfer", owner.address, to.address))
        if (outcome._tag !== "Confirmed") return expect(outcome).toMatchObject({ _tag: "Confirmed" })
        const [attempt] = outcome.attempts
        expect(h.lane).toBe(`stellar:StellarStandalone:${channel.address}`)
        expect(attempt?.sequence).toBe((before.sequence ?? BigInt(0)) + BigInt(1))
        const transaction = TransactionBuilder.fromXdr(attempt?.signed ?? "", Networks.STANDALONE)
        const operation = "operations" in transaction ? transaction.operations[0] : undefined
        const auth = operation?.type === "invokeHostFunction" ? operation.auth ?? [] : []
        expect("source" in transaction ? transaction.source : undefined).toBe(channel.address)
        expect(auth.map((entry) => entry.credentials.type)).toStrictEqual(["sorobanCredentialsAddress"])
        // the inclusion fee and the resource fee of the simulation
        expect(attempt?.fee).toBeGreaterThan(BigInt(100))
        expect(h.tags("transfer-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(yield* relayer.fetchSequence({ address: channel.address })).toMatchObject({
          sequence: attempt?.sequence
        })
        expect((yield* relayer.fetchSequence({ address: signer.address })).sequence).toBe(untouched.sequence)
      }).pipe(Effect.provide(h.layer))
    }))

  // The transaction a fee bump wraps offers its resource fee alone, which is no inclusion fee: a validator takes a fee
  // bump whose transaction bids nothing for its inclusion
  // (https://github.com/stellar/stellar-core/blob/v30.0.0/src/transactions/FeeBumpTransactionFrame.cpp#L409-L437)
  it.live("confirms a Soroban invocation through a channel in a fee bump that a fee payer pays", () =>
    Effect.gen(function*() {
      const [signer, channel, owner, to] = yield* Effect.all([funded, funded, funded, funded], { concurrency: 2 })
      const feePayer = yield* funded
      const h = yield* workflowOver({ signer, channel, cosigners: [owner], feePayer, fee: BigInt(100) })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        yield* nativeContract
        const before = yield* Effect.all({
          channel: relayer.fetchSequence({ address: channel.address }),
          signer: relayer.fetchSequence({ address: signer.address }),
          feePayer: relayer.fetchSequence({ address: feePayer.address })
        })
        const outcome = yield* h.execute("transfer-1", transfer("transfer", owner.address, to.address))
        if (outcome._tag !== "Confirmed") return expect(outcome).toMatchObject({ _tag: "Confirmed" })
        const [attempt] = outcome.attempts
        expect(outcome.attempts).toHaveLength(1)
        expect(h.lane).toBe(`stellar:StellarStandalone:${channel.address}`)
        expect(attempt?.sequence).toBe((before.channel.sequence ?? BigInt(0)) + BigInt(1))
        const envelope = TransactionBuilder.fromXdr(attempt?.signed ?? "", Networks.STANDALONE)
        if (!(envelope instanceof FeeBumpTransaction)) return expect(envelope).toBeInstanceOf(FeeBumpTransaction)
        expect(envelope.feeSource).toBe(feePayer.address)
        expect(envelope.innerTransaction.source).toBe(channel.address)
        expect(BigInt(envelope.fee)).toBe(attempt?.fee)
        // the fee bump offers 100 stroops for the invocation and for itself, and the resource fee of the simulation
        const resourceFee = BigInt(envelope.innerTransaction.fee)
        expect(resourceFee).toBeGreaterThan(BigInt(0))
        expect(attempt?.fee).toBe(BigInt(200) + resourceFee)
        expect(h.tags("transfer-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        // the node stores one transaction, under the hash of the fee bump and under the one of the invocation
        expect(attempt?.hash).toBe(outcome.hash)
        expect(attempt?.inner).not.toBe(outcome.hash)
        expect(
          yield* Effect.forEach(
            [outcome.hash, attempt?.inner ?? outcome.hash],
            (hash) => relayer.fetchTransactionStatus({ hash })
          )
        ).toStrictEqual([
          { _tag: "Confirmed", block: outcome.block },
          { _tag: "Confirmed", block: outcome.block }
        ])
        expect(yield* relayer.fetchSequence({ address: channel.address })).toMatchObject({
          sequence: attempt?.sequence
        })
        expect((yield* relayer.fetchSequence({ address: signer.address })).sequence).toBe(before.signer.sequence)
        expect((yield* relayer.fetchSequence({ address: feePayer.address })).sequence).toBe(before.feePayer.sequence)
      }).pipe(Effect.provide(h.layer))
    }))

  it.live("rejects an invocation that fails its simulation at prepare, and uses no sequence number", () =>
    Effect.gen(function*() {
      const [signer, to] = yield* Effect.all([funded, funded], { concurrency: 2 })
      const h = yield* workflowOver({ signer })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        yield* nativeContract
        const before = yield* relayer.fetchSequence({ address: signer.address })
        const outcome = yield* h.execute("transfer-1", transfer("missing", signer.address, to.address))
        expect(outcome).toMatchObject({
          _tag: "Rejected",
          error: { _tag: "StellarSimulationError", reason: { _tag: "SimulationFailed" } }
        })
        expect(h.tags("transfer-1")).toStrictEqual(["Rejected"])
        expect(yield* (yield* Sequencer.Sequencer).allocations(h.lane)).toStrictEqual([])
        expect((yield* relayer.fetchSequence({ address: signer.address })).sequence).toBe(before.sequence)
        // the next submission of the account takes the sequence number the rejected one never took
        const next = yield* h.execute("transfer-2", transfer("transfer", signer.address, to.address))
        expect(next).toMatchObject({
          _tag: "Confirmed",
          attempts: [{ sequence: (before.sequence ?? BigInt(0)) + BigInt(1) }]
        })
      }).pipe(Effect.provide(h.layer))
    }))

  it.live("runs two executions of one account one after the other through the lease", () =>
    Effect.gen(function*() {
      const [signer, to] = yield* Effect.all([funded, funded], { concurrency: 2 })
      const h = yield* workflowOver({ signer })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        const before = (yield* relayer.fetchSequence({ address: signer.address })).sequence ?? BigInt(0)
        const outcomes = yield* Effect.all(
          [h.execute("payment-1", payment(to.address, "1")), h.execute("payment-2", payment(to.address, "2"))],
          { concurrency: 2 }
        )
        expect(outcomes).toMatchObject([{ _tag: "Confirmed" }, { _tag: "Confirmed" }])
        const sequences = outcomes.map((outcome) => "attempts" in outcome ? outcome.attempts[0]?.sequence : undefined)
        expect([...sequences].sort()).toStrictEqual([before + BigInt(1), before + BigInt(2)])
        // the second execution signed only after the first one was final and gave the account back
        const [first, second] = sequences[0] === before + BigInt(1)
          ? ["payment-1", "payment-2"]
          : ["payment-2", "payment-1"]
        const index = (key: string, tag: string) =>
          h.events.findIndex((event) => event.key === key && event._tag === tag)
        expect(index(second, "Signed")).toBeGreaterThan(index(first, "Confirmed"))
        expect(index(second, "Prepared")).toBeLessThan(index(first, "Confirmed"))
        expect((yield* relayer.fetchSequence({ address: signer.address })).sequence).toBe(before + BigInt(2))
      }).pipe(Effect.provide(h.layer))
    }))

  it.live("signs an invocation again at the same sequence number once its attempt expired", () =>
    Effect.gen(function*() {
      const [signer, owner, to] = yield* Effect.all([funded, funded, funded], { concurrency: 2 })
      // the first attempt never reaches a validator, and can enter 3 ledgers
      const h = yield* workflowOver({ signer, cosigners: [owner], validity: 3, submission: withoutFirstBroadcast() })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        yield* nativeContract
        const outcome = yield* h.execute("transfer-1", transfer("transfer", owner.address, to.address))
        if (outcome._tag !== "Confirmed") return expect(outcome).toMatchObject({ _tag: "Confirmed" })
        const [expired, again] = outcome.attempts
        expect(outcome.attempts).toHaveLength(2)
        expect(outcome.hash).toBe(again?.hash)
        expect(again?.sequence).toBe(expired?.sequence)
        expect(again?.maxLedger).toBeGreaterThan(expired?.maxLedger ?? BigInt(0))
        expect(again?.inner).toBeUndefined()
        expect(h.tags("transfer-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Expired",
          "Signed",
          "Broadcast",
          "Confirmed"
        ])
        if (expired !== undefined) {
          expect(yield* relayer.fetchTransactionStatus(expired)).toStrictEqual({ _tag: "Expired" })
        }
        // the owner's entry was signed again: its signature covers the `maxLedger` of each attempt
        const expirations = outcome.attempts.map((attempt) => {
          const transaction = TransactionBuilder.fromXdr(attempt.signed, Networks.STANDALONE)
          const operation = "operations" in transaction ? transaction.operations[0] : undefined
          const [entry] = operation?.type === "invokeHostFunction" ? operation.auth ?? [] : []
          return entry?.credentials.type === "sorobanCredentialsAddress"
            ? BigInt(entry.credentials.address.signatureExpirationLedger)
            : undefined
        })
        expect(expirations).toStrictEqual([expired?.maxLedger, again?.maxLedger])
      }).pipe(Effect.provide(h.layer))
    }))

  it.live("replaces an attempt that stays out of the ledgers with a fee bump of 10 times its fee", () =>
    Effect.gen(function*() {
      const [signer, to] = yield* Effect.all([funded, funded], { concurrency: 2 })
      const h = yield* workflowOver({
        signer,
        fee: BigInt(100),
        policy: { replaceAfter: "2 seconds", feeMultiplier: 1.25 },
        submission: withoutFirstBroadcast()
      })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        const rpc = yield* StellarRpc.StellarRpc
        const outcome = yield* h.execute("payment-1", payment(to.address, "1"))
        if (outcome._tag !== "Confirmed") return expect(outcome).toMatchObject({ _tag: "Confirmed" })
        const [first, bump] = outcome.attempts
        expect(outcome.attempts).toHaveLength(2)
        expect(outcome.hash).toBe(bump?.hash)
        expect(first).toMatchObject({ fee: BigInt(100) })
        expect(bump).toMatchObject({
          inner: first?.hash,
          sequence: first?.sequence,
          maxLedger: first?.maxLedger,
          fee: BigInt(2_000)
        })
        expect(h.tags("payment-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Signed",
          "Replaced",
          "Confirmed"
        ])
        expect(yield* rpc.getTransaction({ hash: outcome.hash })).toMatchObject({ status: "SUCCESS", feeBump: true })
        // the node also finds the fee bump under the hash of the transaction it carried
        if (first !== undefined) {
          expect(yield* relayer.fetchTransactionStatus(first)).toStrictEqual({
            _tag: "Confirmed",
            block: outcome.block
          })
        }
        expect(yield* relayer.fetchSequence({ address: signer.address })).toMatchObject({ sequence: first?.sequence })
      }).pipe(Effect.provide(h.layer))
    }))

  it.live("ends with SequenceTaken when another transaction of the account uses the sequence number", () =>
    Effect.gen(function*() {
      const [signer, to] = yield* Effect.all([funded, funded], { concurrency: 2 })
      let refusal: StellarSubmission.StellarSubmissionError | undefined
      let foreign: StellarRelayer.StellarSignedTransaction | undefined
      const h = yield* workflowOver({
        signer,
        // instead of the attempt, another transaction of the account is sent at its sequence number
        submission: (submission) =>
          withoutFirstBroadcast((attempt) =>
            Effect.gen(function*() {
              const relayer = yield* StellarRelayer.StellarRelayer
              foreign = yield* relayer.sign({
                signer,
                operations: [payment(to.address, "2")],
                sequence: attempt.sequence
              })
              yield* relayer.broadcast(foreign)
              yield* relayer.awaitConfirmation({ ...foreign, poll })
              // the node now refuses the attempt, with an error that is not final
              refusal = yield* Effect.flip(submission.broadcast(attempt))
            }).pipe(Effect.orDie)
          )(submission)
      })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        const outcome = yield* h.execute("payment-1", payment(to.address, "1"))
        if (outcome._tag !== "SequenceTaken") return expect(outcome).toMatchObject({ _tag: "SequenceTaken" })
        const [attempt] = outcome.attempts
        expect(outcome.attempts).toHaveLength(1)
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "SequenceTaken"])
        // decided long before the attempt expires
        expect(outcome.block).toBeLessThan((attempt?.maxLedger ?? BigInt(0)) - BigInt(30))
        expect(foreign?.sequence).toBe(attempt?.sequence)
        expect(refusal).toMatchObject({ _tag: "StellarBroadcastError", reason: { _tag: "InvalidNonce" } })
        expect(refusal === undefined ? undefined : StellarSubmission.isFinal(refusal, "broadcast")).toBe(false)
        if (attempt !== undefined) {
          expect(yield* relayer.fetchTransactionStatus(attempt)).toStrictEqual({ _tag: "NotFound" })
        }
        expect(yield* (yield* Sequencer.Sequencer).allocations(h.lane)).toStrictEqual([])
      }).pipe(Effect.provide(h.layer))
    }))

  it.live("ends a cancelled submission with Cancelled once its attempt expired, without a filler", () =>
    Effect.gen(function*() {
      const [signer, to] = yield* Effect.all([funded, funded], { concurrency: 2 })
      const h = yield* workflowOver({ signer, validity: 3, submission: withoutFirstBroadcast() })
      yield* Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        const before = yield* relayer.fetchSequence({ address: signer.address })
        const fiber = yield* Effect.forkChild(h.execute("payment-1", payment(to.address, "1")))
        yield* Effect.sleep("100 millis").pipe(
          Effect.repeat({ until: () => h.tags("payment-1").includes("Broadcast") })
        )
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        const outcome = yield* Fiber.join(fiber)
        // a `Lease` lane leaves no gap: the sequence number is given back unused
        expect(outcome).toMatchObject({ _tag: "Cancelled", sequence: "Released", filler: undefined })
        expect("attempts" in outcome ? outcome.attempts : []).toHaveLength(1)
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Expired", "Cancelled"])
        expect((yield* relayer.fetchSequence({ address: signer.address })).sequence).toBe(before.sequence)
        expect(yield* (yield* Sequencer.Sequencer).allocations(h.lane)).toStrictEqual([])
      }).pipe(Effect.provide(h.layer))
    }))
})
