import * as Submission from "@effect-blockchain/core/Submission"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import { STRK_TOKEN_ADDRESS } from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import type * as Arr from "effect/Array"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { ec, hash, stark } from "starknet"

// runs against a local devnet (`starknet-devnet --seed 0`, then
// `STARKNET_DEVNET_RPC_URL=http://127.0.0.1:5050 pnpm vitest run`), skipped otherwise
const url = process.env.STARKNET_DEVNET_RPC_URL ?? ""

// the first two accounts `starknet-devnet --seed 0` predeploys and prints, and the OpenZeppelin account class it
// declares for them: https://0xspaceshard.github.io/starknet-devnet/docs/predeployed
const KEY = "0x71d7bb07b9a64f6f78ac4c816aff4da9"
const ADDRESS = StarknetAddress.make("0x064b48806902a367c8598f4f95c305e8c1a1acba5f082d294a43793113115691")
const OTHER_KEY = "0xa20a02f0ac53692d144b20cb371a60d7"
const TO = StarknetAddress.make("0x049dfb8ce986e21d354ac93ea65e6a11f639c1934ea253e5ff14ca62eca0f38e")
const ACCOUNT_CLASS_HASH = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564"

const STRK = BigInt("1000000000000000000")

// `transfer(recipient, amount)` of the STRK token, the amount being a u256 as two felts
const transfer = (to: StarknetAddress, amount: bigint): StarknetRelayer.StarknetCall => ({
  contractAddress: STRK_TOKEN_ADDRESS,
  entrypoint: "transfer",
  calldata: [to, `0x${amount.toString(16)}`, "0x0"]
})

const layer = StarknetRelayer.layer().pipe(
  // devnet's default chain ID is the one of Sepolia
  Layer.provideMerge(
    StarknetRpc.layer({ network: "StarknetSepolia", endpoints: [{ name: "devnet", url: Redacted.make(url) }] })
  ),
  Layer.provide(FetchHttpClient.layer)
)

const poll = Schedule.spaced("50 millis")

// one sender: the tests share its nonce
describe.skipIf(url === "")("StarknetRelayer on starknet-devnet", { concurrent: false }, () => {
  it.live("signs, broadcasts and confirms an STRK transfer", () =>
    Effect.gen(function*() {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const rpc = yield* StarknetRpc.StarknetRpc
      const signer = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: Redacted.make(KEY) })
      const next = yield* rpc.getNonce({ address: ADDRESS, blockTag: "latest" })
      const fees = yield* relayer.estimateFees({ address: ADDRESS, calls: [transfer(TO, BigInt(1))] })
      const { hash, nonce, signed } = yield* relayer.sign({ signer, calls: [transfer(TO, BigInt(1))] })
      expect({ resourceBounds: signed.resourceBounds, tip: signed.tip, overallFee: fees.overallFee }).toStrictEqual(
        fees
      )
      expect(fees.overallFee > BigInt(0)).toBe(true)
      expect(nonce).toBe(next)
      expect(yield* relayer.fetchTransactionStatus({ hash })).toStrictEqual({ _tag: "NotFound" })
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
      const status = yield* relayer.awaitConfirmation({ hash, poll })
      const receipt = yield* rpc.getTransactionReceipt({ transactionHash: hash })
      expect(status).toStrictEqual({ _tag: "Confirmed", block: receipt.blockNumber })
      expect(receipt.events.some((event) => event.fromAddress === STRK_TOKEN_ADDRESS)).toBe(true)
      expect(yield* rpc.getNonce({ address: ADDRESS, blockTag: "latest" })).toBe(next + BigInt(1))
      // the standard reads around the transfer
      const block = { blockNumber: receipt.blockNumber }
      expect(yield* rpc.specVersion).toMatch(/^0\.\d+\.\d+/)
      expect((yield* rpc.blockHashAndNumber).blockNumber >= receipt.blockNumber).toBe(true)
      const withTxs = yield* rpc.getBlockWithTxs(block)
      const index = withTxs.transactions.findIndex((transaction) => transaction.transactionHash === hash)
      expect(withTxs.transactions[index]).toMatchObject({ transactionHash: hash, type: "INVOKE" })
      expect((yield* rpc.getBlockWithReceipts(block)).transactions).toHaveLength(withTxs.transactions.length)
      expect(yield* rpc.getBlockTransactionCount(block)).toBe(withTxs.transactions.length)
      expect(yield* rpc.getTransactionByHash({ transactionHash: hash })).toMatchObject({ type: "INVOKE" })
      expect(yield* rpc.getTransactionByBlockIdAndIndex({ ...block, index })).toMatchObject({ transactionHash: hash })
      const update = yield* rpc.getStateUpdate(block)
      expect(update.blockHash).toBe(receipt.blockHash)
      expect(update.stateDiff.nonces).toContainEqual({ contractAddress: ADDRESS, nonce: next + BigInt(1) })
      expect(yield* rpc.getClassAt({ address: ADDRESS, ...block })).toHaveProperty("sierra_program")
      expect(yield* rpc.getClass({ classHash: ACCOUNT_CLASS_HASH, ...block })).toHaveProperty("sierra_program")
      expect(yield* rpc.traceTransaction({ transactionHash: hash })).toMatchObject({ type: "INVOKE" })
      expect(yield* rpc.traceBlockTransactions(block)).toContainEqual(
        expect.objectContaining({ transactionHash: hash })
      )
      // the transaction is in a block: its second copy is a success
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
      // the nonce at each block around the transfer
      expect(yield* rpc.getNonce({ address: ADDRESS, ...block })).toBe(next + BigInt(1))
      expect(yield* rpc.getNonce({ address: ADDRESS, blockHash: receipt.blockHash })).toBe(next + BigInt(1))
      expect(yield* rpc.getNonce({ address: ADDRESS, blockNumber: receipt.blockNumber - BigInt(1) })).toBe(next)
      expect(yield* relayer.fetchNonce({ address: ADDRESS })).toBe(next + BigInt(1))
      const confirmed = yield* relayer.fetchConfirmedNonce({ address: ADDRESS })
      expect(confirmed.nonce).toBe(next + BigInt(1))
      expect(confirmed.block >= receipt.blockNumber).toBe(true)
    }).pipe(Effect.provide(layer)))

  it.live("signs the prepared fees at a given nonce, and refuses a second transaction at that nonce", () =>
    Effect.gen(function*() {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const signer = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: Redacted.make(KEY) })
      const calls = [transfer(TO, BigInt(1))] as const
      // prepare, take the nonce, then sign: the workflow's order
      const fees = yield* relayer.estimateFees({ address: ADDRESS, calls })
      const nonce = yield* relayer.fetchNonce({ address: ADDRESS })
      const first = yield* relayer.sign({ signer, calls, nonce, fees })
      expect(first.signed).toMatchObject({ nonce, resourceBounds: fees.resourceBounds, tip: fees.tip })
      // twice the tip and the L2 gas price: enough for the sequencer's mempool to replace the first one
      const { l2Gas } = fees.resourceBounds
      const raised = {
        resourceBounds: {
          ...fees.resourceBounds,
          l2Gas: { ...l2Gas, maxPricePerUnit: l2Gas.maxPricePerUnit * BigInt(2) }
        },
        tip: fees.tip * BigInt(2) + BigInt(1)
      }
      const replacement = yield* relayer.sign({ signer, calls, nonce, fees: raised })
      expect(replacement.hash).not.toBe(first.hash)
      expect(yield* relayer.broadcast(first)).toBe(first.hash)
      // devnet has no mempool: the first one is executed at once, and its nonce is used
      expect(yield* Effect.flip(relayer.broadcast(replacement))).toMatchObject({
        _tag: "StarknetBroadcastError",
        reason: { _tag: "InvalidNonce" },
        cause: { code: 52 }
      })
      expect(yield* relayer.broadcast(first)).toBe(first.hash)
      expect(yield* relayer.awaitConfirmation({ hash: first.hash, poll })).toMatchObject({ _tag: "Confirmed" })
      expect(yield* relayer.fetchTransactionStatus({ hash: replacement.hash })).toStrictEqual({ _tag: "NotFound" })
      expect(yield* relayer.fetchConfirmedNonce({ address: ADDRESS })).toMatchObject({ nonce: nonce + BigInt(1) })
    }).pipe(Effect.provide(layer)))

  it.live("reports a reverted call as Failed", () =>
    Effect.gen(function*() {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const signer = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: Redacted.make(KEY) })
      // more STRK than the account holds
      const calls = [transfer(TO, STRK * STRK)] as const
      // the estimate runs the calls: it refuses the ones that revert
      expect(yield* Effect.flip(relayer.sign({ signer, calls }))).toMatchObject({
        _tag: "StarknetSimulationError",
        reason: { _tag: "SimulationFailed", error: expect.any(String) },
        cause: { reason: { _tag: "Rejected" }, code: 41 }
      })
      const { signed: fees } = yield* relayer.sign({ signer, calls: [transfer(TO, BigInt(1))] })
      const { hash, signed } = yield* relayer.sign({ signer, calls, fees })
      yield* relayer.broadcast({ signed })
      const status = yield* relayer.awaitConfirmation({ hash, poll })
      expect(status).toMatchObject({ _tag: "Failed", reason: expect.any(String) })
    }).pipe(Effect.provide(layer)))

  it.live("maps a refusal to its reason", () =>
    Effect.gen(function*() {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const signer = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: Redacted.make(KEY) })
      const calls = [transfer(TO, BigInt(1))] as const
      const refusal = (signed: StarknetRelayer.StarknetSignedTransaction) =>
        Effect.map(Effect.flip(relayer.broadcast(signed)), (error) => "reason" in error ? error.reason._tag : error)

      // explicit bounds: the estimate refuses a nonce that is not the next one
      const { signed: fees } = yield* relayer.sign({ signer, calls })
      const { resourceBounds } = fees
      const used = yield* relayer.sign({ signer, calls: [transfer(TO, BigInt(2))], fees, nonce: BigInt(0) })
      expect(yield* refusal(used)).toBe("InvalidNonce")

      const unaffordable = yield* relayer.sign({
        signer,
        calls,
        fees: {
          resourceBounds: { ...resourceBounds, l2Gas: { ...resourceBounds.l2Gas, maxPricePerUnit: STRK } },
          tip: BigInt(0)
        }
      })
      expect(yield* refusal(unaffordable)).toBe("InsufficientFunds")

      const stranger = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: Redacted.make(OTHER_KEY) })
      const forged = yield* relayer.sign({ signer: stranger, calls })
      expect(yield* refusal(forged)).toBe("ValidationFailure")
    }).pipe(Effect.provide(layer)))

  it.live("deploys a fresh OpenZeppelin account, which then sends", () =>
    Effect.gen(function*() {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const rpc = yield* StarknetRpc.StarknetRpc
      const funder = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: Redacted.make(KEY) })
      const key = stark.randomAddress()
      const publicKey = ec.starkCurve.getStarkKey(key)
      const account = { classHash: ACCOUNT_CLASS_HASH, salt: publicKey, constructorCalldata: [publicKey] }
      const address = Schema.decodeSync(StarknetAddress)(
        hash.calculateContractAddressFromHash(account.salt, account.classHash, account.constructorCalldata, 0)
      )
      const signer = yield* StarknetSigner.fromPrivateKey({ address, key: Redacted.make(key) })

      // the address pays for its own deployment
      const funding = yield* relayer.sign({ signer: funder, calls: [transfer(address, STRK)] })
      yield* relayer.broadcast(funding)
      expect(yield* relayer.awaitConfirmation({ hash: funding.hash, poll })).toMatchObject({ _tag: "Confirmed" })

      expect(yield* Effect.flip(relayer.signDeployAccount({ signer, ...account, salt: "0x1" }))).toBeInstanceOf(
        StarknetSigner.StarknetSignerError
      )
      expect(yield* Effect.flip(rpc.getClassHashAt({ address, blockTag: "latest" }))).toMatchObject({
        reason: { _tag: "Rejected" },
        code: 20
      })
      // an address without a contract has sent nothing
      expect(yield* relayer.fetchNonce({ address })).toBe(BigInt(0))
      expect((yield* relayer.fetchConfirmedNonce({ address })).nonce).toBe(BigInt(0))
      const fees = yield* relayer.estimateDeployAccountFees({ signer, ...account })
      const deployment = yield* relayer.signDeployAccount({ signer, ...account })
      expect(deployment.nonce).toBe(BigInt(0))
      expect({ ...fees, resourceBounds: deployment.signed.resourceBounds, tip: deployment.signed.tip }).toStrictEqual(
        fees
      )
      expect(yield* relayer.broadcast(deployment)).toBe(deployment.hash)
      expect(yield* relayer.awaitConfirmation({ hash: deployment.hash, poll })).toMatchObject({ _tag: "Confirmed" })
      expect(yield* rpc.getNonce({ address, blockTag: "latest" })).toBe(BigInt(1))
      expect(yield* rpc.getClassHashAt({ address, blockTag: "latest" })).toBe(ACCOUNT_CLASS_HASH)
      expect(yield* relayer.broadcast(deployment)).toBe(deployment.hash)

      const sent = yield* relayer.sign({ signer, calls: [transfer(TO, BigInt(1))] })
      expect(sent.nonce).toBe(BigInt(1))
      yield* relayer.broadcast(sent)
      expect(yield* relayer.awaitConfirmation({ hash: sent.hash, poll })).toMatchObject({ _tag: "Confirmed" })
    }).pipe(Effect.provide(layer)))
})

// the sixth and seventh accounts of `--seed 0`: no other test sends from them
const SENDER_KEY = "0x836203aceb0e9b0066138c321dda5ae6"
const SENDER = StarknetAddress.make("0x01e8c6c17efa3a047506c0b1610bd188aa3e3dd6c5d9227549b65428de24de78")
const HOLDER_KEY = "0x15b5e3013d752c909988204714f1ff35"
const HOLDER = StarknetAddress.make("0x0557ba9ef60b52dad611d79b60563901458f2476a5c1002a8b4869fcb6654c7e")

const felt = (value: bigint) => `0x${value.toString(16)}`

const intentOf = (...calls: Arr.NonEmptyArray<StarknetRelayer.StarknetCall>) => ({ calls })

type Event = TransactionHooks.TransactionEvent<
  StarknetSubmission.StarknetSubmissionAttempt,
  StarknetSubmission.StarknetSubmissionAttempt["hash"],
  StarknetSubmission.StarknetSubmissionFailure,
  StarknetSubmission.StarknetSubmissionError
>

// The real `TransactionWorkflow` over `StarknetSubmission`, on the memory engine and the memory sequencer, with hooks
// that record every event after `onEvent` handled it. Each test gets its own engine and its own sequencer
const workflowOf = Effect.fnUntraced(function*(
  onEvent: (event: Event) => Effect.Effect<TransactionHooks.HookDecision | void, unknown> = () => Effect.void
) {
  const relayer = yield* StarknetRelayer.StarknetRelayer
  const signer = yield* StarknetSigner.fromPrivateKey({ address: SENDER, key: Redacted.make(SENDER_KEY) })
  const submission = StarknetSubmission.make({ network: "StarknetSepolia", signer })
  const transactions = TransactionWorkflow.make({
    name: "StarknetDevnet",
    submission,
    // devnet refuses a nonce that is not the next one: it is sent again soon
    policy: yield* Submission.makePolicy({ rebroadcastAfter: "500 millis" }),
    pollInterval: "50 millis",
    retry: Schedule.spaced("50 millis"),
    isFinal: StarknetSubmission.isFinal
  })
  const events: Array<Event> = []
  const hooks = TransactionHooks.layer((event) => {
    if (!transactions.isEvent(event)) return Effect.die("an event of another workflow")
    return Effect.tap(onEvent(event), () => Effect.sync(() => void events.push(event)))
  })
  const dependencies = yield* Layer.build(
    transactions.layer.pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory),
      Layer.provideMerge(Layer.merge(Sequencer.layerMemory, hooks))
    )
  )
  const lane = submission.lane(intentOf(transfer(TO, BigInt(1))))
  return {
    relayer,
    execute: (key: string, intent: StarknetSubmission.StarknetSubmissionIntent) =>
      transactions.workflow.execute({ key, intent }).pipe(Effect.provide(dependencies)),
    tags: (key: string) => events.filter((event) => event.key === key).map((event) => event._tag),
    nonce: relayer.fetchNonce({ address: SENDER }),
    allocations: Effect.flatMap(
      Sequencer.Sequencer,
      (sequencer) => sequencer.allocations(lane._tag === "None" ? "" : lane.key)
    ).pipe(Effect.provide(dependencies))
  }
})

// Orders two executions: `payment-2` starts once `payment-1` is signed, so `payment-1` holds the lower nonce, and the
// `Signed` hook of `payment-1` returns once `payment-2` is signed
const holdFirst = Effect.gen(function*() {
  const first = yield* Deferred.make<void>()
  const second = yield* Deferred.make<void>()
  return {
    firstSigned: Deferred.await(first),
    onSigned: (key: string) =>
      key === "payment-1"
        ? Effect.andThen(Deferred.succeed(first, undefined), Deferred.await(second))
        : Effect.asVoid(Deferred.succeed(second, undefined))
  }
})

// one sender: the tests share its nonce
describe.skipIf(url === "")("StarknetSubmission under TransactionWorkflow on starknet-devnet", {
  concurrent: false
}, () => {
  it.live("confirms a transaction", () =>
    Effect.gen(function*() {
      const h = yield* workflowOf()
      const nonce = yield* h.nonce
      const outcome = yield* h.execute("payment-1", intentOf(transfer(TO, BigInt(1))))
      expect(outcome).toMatchObject({ _tag: "Confirmed", attempts: [{ nonce }] })
      const [attempt] = outcome._tag === "Confirmed" ? outcome.attempts : []
      expect(outcome).toMatchObject({ hash: attempt?.hash })
      expect(h.tags("payment-1").filter((tag) => tag !== "Included")).toStrictEqual([
        "Prepared",
        "Signed",
        "Broadcast",
        "Confirmed"
      ])
      expect(yield* h.relayer.fetchTransactionStatus({ hash: attempt!.hash })).toMatchObject({ _tag: "Confirmed" })
      expect(yield* h.nonce).toBe(nonce + BigInt(1))
      expect(yield* h.allocations).toStrictEqual([])
      // the same key again joins the execution that ended
      expect(yield* h.execute("payment-1", intentOf(transfer(TO, BigInt(2))))).toStrictEqual(outcome)
      expect(yield* h.nonce).toBe(nonce + BigInt(1))
    }).pipe(Effect.scoped, Effect.provide(layer)), 30_000)

  it.live("rejects an intent that reverts at prepare, without using a nonce", () =>
    Effect.gen(function*() {
      const h = yield* workflowOf()
      const nonce = yield* h.nonce
      // more STRK than the account holds
      const outcome = yield* h.execute("payment-1", intentOf(transfer(TO, STRK * STRK)))
      expect(outcome).toMatchObject({
        _tag: "Rejected",
        error: { _tag: "StarknetSimulationError", reason: { _tag: "SimulationFailed", error: expect.any(String) } }
      })
      expect(h.tags("payment-1")).toStrictEqual(["Rejected"])
      expect(yield* h.nonce).toBe(nonce)
      expect(yield* h.allocations).toStrictEqual([])
      // the next submission of the account takes that nonce
      expect(yield* h.execute("payment-2", intentOf(transfer(TO, BigInt(1))))).toMatchObject({
        _tag: "Confirmed",
        attempts: [{ nonce }]
      })
    }).pipe(Effect.scoped, Effect.provide(layer)), 30_000)

  it.live("confirms two executions in flight on the same account, at two nonces", () =>
    Effect.gen(function*() {
      // the first one is held until the second one is signed: both hold a nonce before either is sent
      const held = yield* holdFirst
      const h = yield* workflowOf((event) => event._tag === "Signed" ? held.onSigned(event.key) : Effect.void)
      const nonce = yield* h.nonce
      const [first, second] = yield* Effect.all([
        h.execute("payment-1", intentOf(transfer(TO, BigInt(1)))),
        Effect.andThen(held.firstSigned, h.execute("payment-2", intentOf(transfer(TO, BigInt(2)))))
      ], { concurrency: "unbounded" })
      expect(first).toMatchObject({ _tag: "Confirmed", attempts: [{ nonce }] })
      expect(second).toMatchObject({ _tag: "Confirmed", attempts: [{ nonce: nonce + BigInt(1) }] })
      expect(yield* h.nonce).toBe(nonce + BigInt(2))
      expect(yield* h.allocations).toStrictEqual([])
    }).pipe(Effect.scoped, Effect.provide(layer)), 30_000)

  it.live("ends with SequenceTaken when a transaction that is no attempt uses the nonce", () =>
    Effect.gen(function*() {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const signer = yield* StarknetSigner.fromPrivateKey({ address: SENDER, key: Redacted.make(SENDER_KEY) })
      let foreign: StarknetRelayer.StarknetSignedTransaction | undefined
      // between the signature and the broadcast, another process sends from the account at the same nonce
      const h = yield* workflowOf(Effect.fnUntraced(function*(event) {
        if (event._tag !== "Signed") return
        foreign = yield* relayer.sign({ signer, calls: [transfer(TO, BigInt(7))], nonce: event.signed.nonce })
        yield* relayer.broadcast(foreign)
        yield* relayer.awaitConfirmation({ hash: foreign.hash, poll })
      }))
      const nonce = yield* h.nonce
      const outcome = yield* h.execute("payment-1", intentOf(transfer(TO, BigInt(1))))
      expect(outcome).toMatchObject({ _tag: "SequenceTaken", attempts: [{ nonce }] })
      // the broadcast was refused with `InvalidNonce`, which is not final: the attempt was observed
      expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "SequenceTaken"])
      const [attempt] = outcome._tag === "SequenceTaken" ? outcome.attempts : []
      expect(attempt?.hash).not.toBe(foreign?.hash)
      expect(yield* relayer.fetchTransactionStatus({ hash: attempt!.hash })).toStrictEqual({ _tag: "NotFound" })
      const receipt = yield* (yield* StarknetRpc.StarknetRpc).getTransactionReceipt({ transactionHash: foreign!.hash })
      expect(outcome._tag === "SequenceTaken" && outcome.block >= receipt.blockNumber).toBe(true)
      expect(yield* h.nonce).toBe(nonce + BigInt(1))
      expect(yield* h.allocations).toStrictEqual([])
    }).pipe(Effect.scoped, Effect.provide(layer)), 30_000)

  it.live("reports an attempt that reverts in its block as Failed, its nonce used", () =>
    Effect.gen(function*() {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const holder = yield* StarknetSigner.fromPrivateKey({ address: HOLDER, key: Redacted.make(HOLDER_KEY) })
      const approve = Effect.fnUntraced(function*(amount: bigint) {
        const approval = yield* relayer.sign({
          signer: holder,
          calls: [{
            contractAddress: STRK_TOKEN_ADDRESS,
            entrypoint: "approve",
            calldata: [SENDER, felt(amount), "0x0"]
          }]
        })
        yield* relayer.broadcast(approval)
        expect(yield* relayer.awaitConfirmation({ hash: approval.hash, poll })).toMatchObject({ _tag: "Confirmed" })
      })
      // the intent spends an allowance, which its holder withdraws between the signature and the broadcast
      yield* approve(BigInt(5))
      const h = yield* workflowOf((event) => event._tag === "Signed" ? approve(BigInt(0)) : Effect.void)
      const nonce = yield* h.nonce
      const outcome = yield* h.execute(
        "payment-1",
        intentOf({
          contractAddress: STRK_TOKEN_ADDRESS,
          entrypoint: "transfer_from",
          calldata: [HOLDER, TO, felt(BigInt(5)), "0x0"]
        })
      )
      expect(outcome).toMatchObject({ _tag: "Failed", reason: expect.any(String), attempts: [{ nonce }] })
      expect(h.tags("payment-1").filter((tag) => tag !== "Included")).toStrictEqual([
        "Prepared",
        "Signed",
        "Broadcast",
        "Failed"
      ])
      expect(yield* h.nonce).toBe(nonce + BigInt(1))
      expect(yield* h.allocations).toStrictEqual([])
    }).pipe(Effect.scoped, Effect.provide(layer)), 30_000)

  it.live(
    "fills the nonce of a submission cancelled before its broadcast, so that the next nonce lands",
    () =>
      Effect.gen(function*() {
        // the first submission is refused once the second one holds the next nonce: its nonce cannot be given back
        const held = yield* holdFirst
        const h = yield* workflowOf((event) =>
          event._tag !== "Signed" || event.filler
            ? Effect.void
            : Effect.as(held.onSigned(event.key), event.key === "payment-1" ? "Refuse" as const : "Proceed" as const)
        )
        const nonce = yield* h.nonce
        const [first, second] = yield* Effect.all([
          h.execute("payment-1", intentOf(transfer(TO, BigInt(1)))),
          Effect.andThen(held.firstSigned, h.execute("payment-2", intentOf(transfer(TO, BigInt(2)))))
        ], { concurrency: "unbounded" })
        expect(first).toMatchObject({
          _tag: "Cancelled",
          sequence: "Filled",
          attempts: [{ nonce }],
          filler: { nonce, signed: { calldata: ["0x0"] } }
        })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Signed", "Cancelled"])
        const filler = first._tag === "Cancelled" ? first.filler : undefined
        // the filler replaces the attempt that was never sent: it offers more for the same bounds
        const [attempt] = first._tag === "Cancelled" ? first.attempts : []
        expect(filler!.signed.resourceBounds.l2Gas.maxPricePerUnit).toBeGreaterThan(
          attempt!.signed.resourceBounds.l2Gas.maxPricePerUnit
        )
        expect(yield* h.relayer.fetchTransactionStatus({ hash: filler!.hash })).toMatchObject({ _tag: "Confirmed" })
        expect(yield* h.relayer.fetchTransactionStatus({ hash: attempt!.hash })).toStrictEqual({ _tag: "NotFound" })
        // devnet refused the next nonce until the filler landed
        expect(second).toMatchObject({ _tag: "Confirmed", attempts: [{ nonce: nonce + BigInt(1) }] })
        expect(yield* h.nonce).toBe(nonce + BigInt(2))
        expect(yield* h.allocations).toStrictEqual([])
      }).pipe(Effect.scoped, Effect.provide(layer)),
    30_000
  )

  it.live("fills a nonce when nothing was signed, pricing the empty INVOKE itself", () =>
    Effect.gen(function*() {
      const h = yield* workflowOf()
      const signer = yield* StarknetSigner.fromPrivateKey({ address: SENDER, key: Redacted.make(SENDER_KEY) })
      const submission = StarknetSubmission.make({ network: "StarknetSepolia", signer })
      // oxlint's `no-array-fill-with-reference-type` reads `submission.fill(...)` as `Array.prototype.fill`
      const { fill } = submission
      const nonce = yield* h.nonce
      const filler = yield* fill({ intent: intentOf(transfer(TO, BigInt(1))), sequence: nonce, attempts: [] })
      yield* submission.broadcast(filler)
      expect(yield* h.relayer.awaitConfirmation({ hash: filler.hash, poll })).toMatchObject({ _tag: "Confirmed" })
      expect(yield* h.nonce).toBe(nonce + BigInt(1))
    }).pipe(Effect.scoped, Effect.provide(layer)), 30_000)
})
