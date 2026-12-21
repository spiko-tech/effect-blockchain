import * as Submission from "@effect-blockchain/core/Submission"
import { EvmAddress, NULL_ADDRESS } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
import { totalFee } from "@effect-blockchain/evm/EvmTransaction"
import type { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { generatePrivateKey } from "viem/accounts"

// runs against a local Anvil (`anvil`, then `ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run`), skipped otherwise
const url = process.env.ANVIL_RPC_URL ?? ""

// Anvil's first well-known key and second account: https://getfoundry.sh/anvil/overview
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
const TO = Schema.decodeSync(EvmAddress)("0x70997970c51812dc3a010c7d01b50e0d17dc79c8")
const REVERTING = Schema.decodeSync(EvmAddress)("0x" + "5e".repeat(20))

// Anvil's own methods, outside the standard `EvmRpc`
const anvil = (method: string, params: ReadonlyArray<Schema.Json>) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  )

const layer = EvmRelayer.layer().pipe(
  Layer.provideMerge(EvmRpc.layer({ network: "Anvil", endpoints: [{ name: "anvil", url: Redacted.make(url) }] })),
  Layer.provide(FetchHttpClient.layer)
)

const poll = Schedule.spaced("50 millis")

// one sender: the tests share its nonce and Anvil's mining mode
describe.skipIf(url === "")("EvmRelayer on Anvil", { concurrent: false }, () => {
  it.live("signs, broadcasts and confirms a value transfer", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const rpc = yield* EvmRpc.EvmRpc
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      const count = yield* rpc.getTransactionCount({ address: signer.address, blockTag: "latest" })
      const { hash, nonce, signed } = yield* relayer.sign({ signer, to: TO, value: BigInt(1) })
      expect(nonce).toBe(count)
      expect(yield* relayer.fetchTransactionStatus({ hash })).toStrictEqual({ _tag: "NotFound" })
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
      const status = yield* relayer.awaitConfirmation({ hash, poll })
      const receipt = yield* rpc.getTransactionReceipt({ hash })
      expect(receipt).not.toBeNull()
      expect(status).toStrictEqual({ _tag: "Confirmed", block: receipt?.blockNumber })
      if (receipt !== null) {
        // the standard reads around the transfer
        const { blockHash, blockNumber, transactionIndex } = receipt
        expect(yield* rpc.getBlockByHash({ blockHash })).toMatchObject({ number: blockNumber, hash: blockHash })
        const count = yield* rpc.getBlockTransactionCountByNumber({ blockNumber })
        expect(yield* rpc.getBlockTransactionCountByHash({ blockHash })).toBe(count)
        expect(yield* rpc.getTransactionByBlockHashAndIndex({ blockHash, index: transactionIndex })).toMatchObject({
          hash
        })
        expect(yield* rpc.getTransactionByBlockNumberAndIndex({ blockNumber, index: transactionIndex })).toMatchObject(
          { hash }
        )
        expect(yield* rpc.getStorageAt({ address: TO, slot: BigInt(0), blockHash })).toBe("0x" + "00".repeat(32))
        const proof = yield* rpc.getProof({ address: TO, storageKeys: [BigInt(0)], blockNumber })
        expect(proof.balance).toBe(yield* rpc.getBalance({ address: TO, blockNumber }))
        expect((yield* rpc.gasPrice) > BigInt(0)).toBe(true)
        expect(yield* rpc.maxPriorityFeePerGas).toBeTypeOf("bigint")
        expect(yield* rpc.blobBaseFee).toBeTypeOf("bigint")
        const access = yield* rpc.createAccessList({ call: { from: signer.address, to: TO }, blockTag: "latest" })
        expect(access.gasUsed > BigInt(0)).toBe(true)
        const [simulated] = yield* rpc.simulateV1({
          blockStateCalls: [{ calls: [{ from: signer.address, to: TO, value: BigInt(1) }] }],
          blockTag: "latest"
        })
        expect(simulated?.calls).toMatchObject([{ status: 1 }])
        expect(yield* rpc.syncing).toBe(false)
        expect(yield* rpc.version).toBe("31337")
        expect(yield* rpc.clientVersion).toMatch(/anvil/i)
        expect(yield* rpc.sha3({ data: EvmHexData.make("0x") })).toBe(
          "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
        )
      }
      // the transaction is in a block: Anvil answers `nonce too low` to its second copy
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
    }).pipe(Effect.provide(layer)))

  it.live("signs with the values of estimateFees and replaces with both fees 10% higher", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      const { address } = signer
      yield* anvil("anvil_setCode", [REVERTING, "0x60006000fd"])
      const reverted = yield* Effect.flip(relayer.estimateFees({ address, to: REVERTING }))
      expect(reverted).toMatchObject({ _tag: "EvmSimulationError", reason: { _tag: "SimulationFailed" } })

      const call = { to: TO, value: BigInt(1) }
      const { fees, gas } = yield* relayer.estimateFees({ address, ...call })
      // a value transfer costs 21000 gas, times the default multiplier of 1.2
      expect(gas).toBe(BigInt(25200))
      yield* anvil("evm_setAutomine", [false])
      const nonce = yield* relayer.fetchNonce({ address })
      const before = yield* relayer.fetchConfirmedNonce({ address })
      expect(before.nonce).toBe(nonce)
      const first = yield* relayer.sign({ signer, ...call, nonce, gas, fees })
      yield* relayer.broadcast({ signed: first.signed })
      // the pool counts for the pending nonce only
      expect(yield* relayer.fetchNonce({ address })).toBe(nonce + BigInt(1))
      expect(yield* relayer.fetchConfirmedNonce({ address })).toStrictEqual(before)

      const bump = (fee: bigint) => (fee * BigInt(110) + BigInt(99)) / BigInt(100)
      const replacement = yield* relayer.sign({
        signer,
        ...call,
        nonce,
        gas,
        fees: { maxFeePerGas: bump(fees.maxFeePerGas), maxPriorityFeePerGas: bump(fees.maxPriorityFeePerGas) }
      })
      yield* relayer.broadcast({ signed: replacement.signed })
      yield* anvil("evm_mine", [])
      const status = yield* relayer.awaitConfirmation({ hash: replacement.hash, poll })
      expect(yield* relayer.fetchTransactionStatus({ hash: first.hash })).toStrictEqual({ _tag: "NotFound" })
      // Anvil confirms at the head: the nonce is used at the block of the replacement
      const after = yield* relayer.fetchConfirmedNonce({ address })
      expect(after.nonce).toBe(nonce + BigInt(1))
      expect(status).toStrictEqual({ _tag: "Confirmed", block: after.block })
    }).pipe(Effect.ensuring(anvil("evm_setAutomine", [true])), Effect.provide(layer)))

  it.live("reports a reverted call as Failed", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      // PUSH1 0 PUSH1 0 REVERT
      yield* anvil("anvil_setCode", [REVERTING, "0x60006000fd"])
      const estimated = yield* Effect.flip(relayer.sign({ signer, to: REVERTING }))
      expect(estimated).toMatchObject({ _tag: "EvmSimulationError", reason: { _tag: "SimulationFailed" } })
      const { hash, signed } = yield* relayer.sign({ signer, to: REVERTING, gas: BigInt(100_000) })
      yield* relayer.broadcast({ signed })
      expect(yield* relayer.awaitConfirmation({ hash, poll })).toMatchObject({ _tag: "Failed" })
    }).pipe(Effect.provide(layer)))

  it.live("replaces a pending transaction at the same nonce with bumped fees", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      yield* anvil("evm_setAutomine", [false])
      const fees = { maxFeePerGas: BigInt(10_000_000_000), maxPriorityFeePerGas: BigInt(1_000_000_000) }
      const stuck = yield* relayer.sign({ signer, to: TO, value: BigInt(1), fees })
      yield* relayer.broadcast({ signed: stuck.signed })
      expect(yield* relayer.fetchTransactionStatus({ hash: stuck.hash })).toStrictEqual({ _tag: "Pending" })
      expect(yield* relayer.broadcast({ signed: stuck.signed })).toBe(stuck.hash)

      const same = yield* relayer.sign({ signer, to: TO, value: BigInt(2), nonce: stuck.nonce, fees })
      const refused = yield* Effect.flip(relayer.broadcast({ signed: same.signed }))
      expect(refused).toMatchObject({ _tag: "EvmBroadcastError", reason: { _tag: "ReplacementUnderpriced" } })

      const bumped = yield* relayer.sign({
        signer,
        to: TO,
        value: BigInt(2),
        nonce: stuck.nonce,
        fees: {
          maxFeePerGas: fees.maxFeePerGas * BigInt(2),
          maxPriorityFeePerGas: fees.maxPriorityFeePerGas * BigInt(2)
        }
      })
      yield* relayer.broadcast({ signed: bumped.signed })
      yield* anvil("evm_mine", [])
      expect(yield* relayer.awaitConfirmation({ hash: bumped.hash, poll })).toMatchObject({ _tag: "Confirmed" })
      expect(yield* relayer.fetchTransactionStatus({ hash: stuck.hash })).toStrictEqual({ _tag: "NotFound" })

      const poor = yield* relayer.sign({
        signer,
        to: TO,
        value: BigInt(10) ** BigInt(24),
        gas: BigInt(21000),
        fees
      })
      const unfunded = yield* Effect.flip(relayer.broadcast({ signed: poor.signed }))
      expect(unfunded).toMatchObject({ _tag: "EvmBroadcastError", reason: { _tag: "InsufficientFunds" } })
    }).pipe(Effect.ensuring(anvil("evm_setAutomine", [true])), Effect.provide(layer)))
})

describe.skipIf(url === "")("EvmRpc on Anvil", () => {
  it.live("returns a call's data and rejects a revert", () =>
    Effect.gen(function*() {
      const rpc = yield* EvmRpc.EvmRpc
      const returning = Schema.decodeSync(EvmAddress)("0x" + "2a".repeat(20))
      // PUSH1 42 PUSH1 0 MSTORE PUSH1 32 PUSH1 0 RETURN
      yield* anvil("anvil_setCode", [returning, "0x602a60005260206000f3"])
      yield* anvil("anvil_setCode", [REVERTING, "0x60006000fd"])
      const data = Schema.decodeSync(EvmHexData)("0x")
      expect(yield* rpc.call({ to: returning, data, blockTag: "latest" })).toBe(`0x${"2a".padStart(64, "0")}`)
      const reverted = yield* Effect.flip(rpc.call({ from: TO, to: REVERTING, data, blockTag: "pending" }))
      expect(reverted).toMatchObject({ reason: { _tag: "Rejected" }, code: 3 })
    }).pipe(Effect.provide(layer)))

  it.live("reads a block with its transactions, receipts and traces, an internal value transfer included", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const rpc = yield* EvmRpc.EvmRpc
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      const forwarder = Schema.decodeSync(EvmAddress)("0x" + "f0".repeat(20))
      // sends its call value to TO: PUSH1 0 (4 times) CALLVALUE PUSH20 TO GAS CALL STOP
      yield* anvil("anvil_setCode", [forwarder, `0x600060006000600034${"73" + TO.slice(2)}5af100`])
      const value = BigInt(1000)
      const { hash, signed } = yield* relayer.sign({ signer, to: forwarder, value })
      yield* relayer.broadcast({ signed })
      yield* relayer.awaitConfirmation({ hash, poll })
      const blockNumber = yield* rpc.blockNumber
      const before = { address: signer.address, blockNumber: blockNumber - BigInt(1) }
      const after = { address: signer.address, blockNumber }

      const block = yield* rpc.getBlockByNumber({ blockNumber, fullTransactions: true })
      expect(block.transactions).toMatchObject([{ hash, from: signer.address, to: forwarder, value }])
      const receipts = yield* rpc.getBlockReceipts({ blockNumber })
      expect(receipts).toMatchObject([{ transactionHash: hash, status: 1 }])
      expect((yield* rpc.getTransactionCount(after)) - (yield* rpc.getTransactionCount(before))).toBe(BigInt(1))
      expect((yield* rpc.getBalance(before)) - (yield* rpc.getBalance(after))).toBe(value + totalFee(receipts[0]))

      const frame = {
        type: "CALL",
        from: signer.address,
        to: forwarder,
        value,
        calls: [{ type: "CALL", from: forwarder, to: TO, value }]
      }
      expect(yield* rpc.traceTransaction({ hash })).toMatchObject(frame)
      expect(yield* rpc.traceBlockByNumber({ blockNumber })).toMatchObject([{ txHash: hash, result: frame }])
    }).pipe(Effect.provide(layer)))
})

const gwei = (value: number) => BigInt(value) * BigInt(1_000_000_000)

type Event = TransactionHooks.TransactionEvent<
  EvmSubmission.EvmAttempt,
  EvmTransactionHash,
  EvmSubmission.EvmFailureReason,
  EvmSubmission.EvmSubmissionError
>

interface ScenarioOptions {
  readonly policy?: Submission.PolicyOptions | undefined
  // blocks under the head before a block is confirmed: 0 on Anvil by default
  readonly confirmations?: number | undefined
  // runs in the hook of each event, before the step the event guards
  readonly onEvent?: ((event: Event, signer: EvmSigner.EvmSigner) => Effect.Effect<void, unknown, Chain>) | undefined
}

type Chain = EvmRelayer.EvmRelayer | EvmRpc.EvmRpc

// The real `TransactionWorkflow` over `EvmSubmission`, for a new funded account, on the memory engine and sequencer.
// `market` is what the relayer's fee strategy answers: a scenario moves it to price its next estimate
const harness = Effect.fnUntraced(function*(options: ScenarioOptions) {
  const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(generatePrivateKey()) })
  // 100 ether
  yield* anvil("anvil_setBalance", [signer.address, "0x56bc75e2d63100000"])
  const market = { current: { maxFeePerGas: gwei(10), maxPriorityFeePerGas: gwei(1) } }
  const events: Array<Event> = []
  const transactions = TransactionWorkflow.make({
    name: "EvmTransfers",
    submission: EvmSubmission.make({ signer, network: "Anvil" }),
    policy: yield* Submission.makePolicy({ rebroadcastAfter: "1 minute", replaceAfter: "1 minute", ...options.policy }),
    pollInterval: "50 millis",
    retry: Schedule.spaced("50 millis"),
    isFinal: EvmSubmission.isFinal
  })
  const hooks = TransactionHooks.layer((event) => {
    if (!transactions.isEvent(event)) return Effect.die("an event of another workflow")
    return Effect.andThen(
      options.onEvent?.(event, signer) ?? Effect.void,
      Effect.sync(() => void events.push(event))
    )
  })
  const chain = EvmRelayer.layer({ confirmations: options.confirmations, fees: () => market.current }).pipe(
    Layer.provideMerge(EvmRpc.layer({ network: "Anvil", endpoints: [{ name: "anvil", url: Redacted.make(url) }] })),
    Layer.provide(FetchHttpClient.layer)
  )
  const layer = transactions.layer.pipe(
    Layer.provideMerge(WorkflowEngine.layerMemory),
    Layer.provideMerge(Layer.mergeAll(Sequencer.layerMemory, hooks)),
    Layer.provideMerge(chain)
  )
  // waits, in real time, for what the workflow or the node does in the background
  const until = (what: string, condition: Effect.Effect<boolean, unknown, Chain>) =>
    condition.pipe(
      Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("20 millis") }),
      Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.die(`timed out waiting for ${what}`) })
    )
  const statusOf = (attempt: EvmSubmission.EvmAttempt | undefined) =>
    Effect.flatMap(EvmRelayer.EvmRelayer, (relayer) =>
      attempt === undefined
        ? Effect.succeed("Unsigned")
        : Effect.map(relayer.fetchTransactionStatus({ hash: attempt.hash }), (status) => status._tag))
  const tags = (key: string) => events.filter((event) => event.key === key).map((event) => event._tag)
  const signed = (key: string, filler = false) =>
    events.flatMap((event) =>
      event.key === key && event._tag === "Signed" && event.filler === filler ? [event.signed] : []
    )
  return {
    signer,
    market,
    transactions,
    events,
    layer,
    tags,
    signed,
    statusOf,
    until,
    untilEvent: (key: string, tag: Event["_tag"]) =>
      until(`${tag} of ${key}`, Effect.sync(() => tags(key).includes(tag))),
    untilStatus: (attempt: () => EvmSubmission.EvmAttempt | undefined, status: string) =>
      until(status, Effect.map(Effect.suspend(() => statusOf(attempt())), (tag) => tag === status)),
    start: (key: string, intent: EvmSubmission.EvmIntent = { to: TO, value: BigInt(1) }) =>
      Effect.forkChild(transactions.workflow.execute({ key, intent })),
    finish: <A, E>(fiber: Fiber.Fiber<A, E>) =>
      Fiber.join(fiber).pipe(
        Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.die("the execution did not end") })
      )
  }
})

type Harness = Effect.Success<ReturnType<typeof harness>>

const scenario = <A, E>(
  name: string,
  options: ScenarioOptions,
  body: (h: Harness) => Effect.Effect<A, E, Chain | Layer.Success<Harness["layer"]>>
) =>
  it.live(name, () =>
    Effect.gen(function*() {
      // each scenario starts from the same node: a block per transaction, at a base fee of 1 gwei
      yield* anvil("evm_setAutomine", [true])
      yield* anvil("anvil_setNextBlockBaseFeePerGas", ["0x3b9aca00"])
      const h = yield* harness(options)
      yield* body(h).pipe(Effect.provide(h.layer))
    }).pipe(
      Effect.ensuring(
        Effect.andThen(
          anvil("evm_setAutomine", [true]),
          anvil("anvil_setNextBlockBaseFeePerGas", ["0x3b9aca00"])
        )
      )
    ), 60_000)

// Each scenario sends from its own new account, so its lane and its nonces start at 0. They share Anvil's mining mode
describe.skipIf(url === "")("EvmSubmission on Anvil, in a TransactionWorkflow", { concurrent: false }, () => {
  scenario("confirms a transaction and tells each step to the hooks", {}, (h) =>
    Effect.gen(function*() {
      const rpc = yield* EvmRpc.EvmRpc
      const outcome = yield* h.finish(yield* h.start("payment-1", { to: TO, value: BigInt(5) }))
      const [attempt] = h.signed("payment-1")
      const receipt = yield* rpc.getTransactionReceipt({ hash: attempt!.hash })
      expect(outcome).toStrictEqual({
        _tag: "Confirmed",
        hash: attempt?.hash,
        block: receipt?.blockNumber,
        attempts: [attempt]
      })
      expect(receipt?.status).toBe(1)
      // signed with the values of `prepare`, at the nonce the sequencer allocated
      expect(attempt).toMatchObject({ nonce: BigInt(0), gas: BigInt(25200), fees: h.market.current })
      expect(yield* rpc.getTransactionByHash({ hash: attempt!.hash })).toMatchObject({
        from: h.signer.address,
        to: TO,
        value: BigInt(5),
        nonce: BigInt(0)
      })
      expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
      expect(yield* (yield* Sequencer.Sequencer).allocations(`evm:31337:${h.signer.address}`)).toStrictEqual([])
    }))

  scenario("keeps two executions of one account in flight at consecutive nonces", {}, (h) =>
    Effect.gen(function*() {
      yield* anvil("evm_setAutomine", [false])
      const first = yield* h.start("payment-1")
      yield* h.untilEvent("payment-1", "Broadcast")
      const second = yield* h.start("payment-2")
      yield* h.untilEvent("payment-2", "Broadcast")
      const [a] = h.signed("payment-1")
      const [b] = h.signed("payment-2")
      expect([a?.nonce, b?.nonce]).toStrictEqual([BigInt(0), BigInt(1)])
      expect([yield* h.statusOf(a), yield* h.statusOf(b)]).toStrictEqual(["Pending", "Pending"])
      const sequencer = yield* Sequencer.Sequencer
      expect((yield* sequencer.allocations(`evm:31337:${h.signer.address}`)).map(({ sequence }) => sequence))
        .toStrictEqual([BigInt(0), BigInt(1)])
      yield* anvil("evm_mine", [])
      const outcomes = [yield* h.finish(first), yield* h.finish(second)]
      expect(outcomes.map((outcome) => outcome._tag)).toStrictEqual(["Confirmed", "Confirmed"])
      expect(outcomes.map((outcome) => "hash" in outcome ? outcome.hash : undefined)).toStrictEqual([a?.hash, b?.hash])
    }))

  scenario("rejects an intent that reverts at prepare, and uses no nonce", {}, (h) =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      // PUSH1 0 PUSH1 0 REVERT
      yield* anvil("anvil_setCode", [REVERTING, "0x60006000fd"])
      const outcome = yield* h.finish(yield* h.start("payment-1", { to: REVERTING }))
      expect(outcome).toMatchObject({
        _tag: "Rejected",
        error: { _tag: "EvmSimulationError", reason: { _tag: "SimulationFailed" } }
      })
      expect(h.tags("payment-1")).toStrictEqual(["Rejected"])
      expect(yield* (yield* Sequencer.Sequencer).allocations(`evm:31337:${h.signer.address}`)).toStrictEqual([])
      expect(yield* relayer.fetchNonce({ address: h.signer.address })).toBe(BigInt(0))
      // the next submission of the account takes the first nonce
      expect(yield* h.finish(yield* h.start("payment-2"))).toMatchObject({ _tag: "Confirmed" })
      expect(h.signed("payment-2").map((attempt) => attempt.nonce)).toStrictEqual([BigInt(0)])
    }))

  scenario(
    "replaces an attempt priced under the base fee with the fees of a new estimate",
    {},
    (h) =>
      Effect.gen(function*() {
        const relayer = yield* EvmRelayer.EvmRelayer
        yield* anvil("evm_setAutomine", [false])
        h.market.current = { maxFeePerGas: gwei(2), maxPriorityFeePerGas: gwei(1) }
        const fiber = yield* h.start("payment-1")
        yield* h.untilEvent("payment-1", "Broadcast")
        const [stuck] = h.signed("payment-1")
        expect(yield* h.statusOf(stuck)).toBe("Pending")
        // The base fee rises above the max fee of the attempt. Anvil 1.9.0 then evicts it from its pool at the next
        // block, where geth would keep it pending, and refuses it for its fee
        yield* anvil("anvil_setNextBlockBaseFeePerGas", [`0x${gwei(50).toString(16)}`])
        yield* anvil("evm_mine", [])
        expect(yield* h.statusOf(stuck)).toBe("NotFound")
        const refused = yield* Effect.flip(relayer.broadcast({ signed: stuck!.signed }))
        expect(refused).toMatchObject({ _tag: "EvmBroadcastError", reason: { _tag: "FeeTooLow" } })

        h.market.current = { maxFeePerGas: gwei(120), maxPriorityFeePerGas: gwei(2) }
        yield* TransactionWorkflow.bump(h.transactions, { key: "payment-1", attempt: 1 })
        yield* h.untilEvent("payment-1", "Replaced")
        const [, replacement] = h.signed("payment-1")
        // 125% of the fees of the attempt is 2.5 and 1.25 gwei: the new estimate is higher
        expect(replacement).toMatchObject({ nonce: stuck?.nonce, gas: stuck?.gas, fees: h.market.current })
        expect(h.events.find((event) => event._tag === "Replaced")).toMatchObject({
          hash: replacement?.hash,
          replaced: stuck?.hash,
          attempt: 2
        })
        yield* anvil("evm_mine", [])
        expect(yield* h.finish(fiber)).toMatchObject({
          _tag: "Confirmed",
          hash: replacement?.hash,
          attempts: [stuck, replacement]
        })
      })
  )

  scenario(
    "replaces an attempt that stays pending, and names it when it is mined after its replacement",
    { policy: { replaceAfter: "400 millis", maxAttempts: 2 } },
    (h) =>
      Effect.gen(function*() {
        const rpc = yield* EvmRpc.EvmRpc
        yield* anvil("evm_setAutomine", [false])
        const fiber = yield* h.start("payment-1")
        yield* h.untilEvent("payment-1", "Replaced")
        const [older, replacement] = h.signed("payment-1")
        // 10 and 1 gwei times the policy's 1.25
        expect(replacement?.fees).toStrictEqual({
          maxFeePerGas: gwei(12) + gwei(1) / BigInt(2),
          maxPriorityFeePerGas: gwei(1) + gwei(1) / BigInt(4)
        })
        // Anvil's pool only holds the replacement: a block producer that still has the older attempt mines it
        expect([yield* h.statusOf(older), yield* h.statusOf(replacement)]).toStrictEqual(["NotFound", "Pending"])
        yield* anvil("anvil_dropTransaction", [replacement!.hash])
        yield* rpc.sendRawTransaction({ signed: older!.signed })
        yield* anvil("evm_mine", [])
        const outcome = yield* h.finish(fiber)
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: older?.hash, attempts: [older, replacement] })
        expect(yield* h.statusOf(replacement)).toBe("NotFound")
      })
  )

  scenario(
    "broadcasts again an attempt the node dropped",
    { policy: { rebroadcastAfter: "400 millis" } },
    (h) =>
      Effect.gen(function*() {
        yield* anvil("evm_setAutomine", [false])
        const fiber = yield* h.start("payment-1")
        yield* h.untilEvent("payment-1", "Broadcast")
        const attempt = () => h.signed("payment-1")[0]
        yield* anvil("anvil_dropTransaction", [attempt()!.hash])
        expect(yield* h.statusOf(attempt())).toBe("NotFound")
        yield* h.untilStatus(attempt, "Pending")
        yield* anvil("evm_mine", [])
        expect(yield* h.finish(fiber)).toMatchObject({
          _tag: "Confirmed",
          hash: attempt()?.hash,
          attempts: [attempt()]
        })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
      })
  )

  scenario("cancels a pending attempt with a filler that uses its nonce", {}, (h) =>
    Effect.gen(function*() {
      const rpc = yield* EvmRpc.EvmRpc
      yield* anvil("evm_setAutomine", [false])
      const fiber = yield* h.start("payment-1")
      yield* h.untilEvent("payment-1", "Broadcast")
      const [attempt] = h.signed("payment-1")
      yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
      const filler = () => h.signed("payment-1", true)[0]
      yield* h.untilStatus(filler, "Pending")
      // the filler pays 10% more than the attempt, which leaves the pool
      expect(filler()).toMatchObject({
        nonce: attempt?.nonce,
        fees: { maxFeePerGas: gwei(11), maxPriorityFeePerGas: gwei(1) + gwei(1) / BigInt(10) }
      })
      expect(yield* h.statusOf(attempt)).toBe("NotFound")
      yield* anvil("evm_mine", [])
      expect(yield* h.finish(fiber)).toStrictEqual({
        _tag: "Cancelled",
        attempts: [attempt],
        sequence: "Filled",
        filler: filler()
      })
      expect(yield* rpc.getTransactionByHash({ hash: filler()!.hash })).toMatchObject({
        from: h.signer.address,
        to: NULL_ADDRESS,
        value: BigInt(0),
        nonce: attempt?.nonce,
        input: "0x"
      })
      expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Signed", "Cancelled"])
      expect(yield* (yield* Sequencer.Sequencer).allocations(`evm:31337:${h.signer.address}`)).toStrictEqual([])
    }))

  scenario(
    "ends with SequenceTaken when a foreign transaction is mined at the nonce of a pending attempt",
    {},
    (h) =>
      Effect.gen(function*() {
        const relayer = yield* EvmRelayer.EvmRelayer
        yield* anvil("evm_setAutomine", [false])
        const fiber = yield* h.start("payment-1")
        yield* h.untilEvent("payment-1", "Broadcast")
        const [attempt] = h.signed("payment-1")
        // another process signs with the same key at the same nonce, and its transaction is the one mined
        yield* anvil("anvil_dropTransaction", [attempt!.hash])
        const foreign = yield* relayer.sign({ signer: h.signer, to: TO, value: BigInt(2), nonce: attempt?.nonce })
        yield* relayer.broadcast({ signed: foreign.signed })
        yield* anvil("evm_mine", [])
        const mined = yield* relayer.awaitConfirmation({ hash: foreign.hash, poll })
        expect(yield* h.finish(fiber)).toStrictEqual({
          _tag: "SequenceTaken",
          block: "block" in mined ? mined.block : undefined,
          attempts: [attempt]
        })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "SequenceTaken"])
      })
  )

  scenario(
    "ends with SequenceTaken when the nonce is used before the first broadcast, which the node refuses",
    {
      // the foreign transaction is mined between the signature and the broadcast of the attempt
      onEvent: (event, signer) =>
        event._tag !== "Signed" ? Effect.void : Effect.gen(function*() {
          const relayer = yield* EvmRelayer.EvmRelayer
          const foreign = yield* relayer.sign({ signer, to: TO, value: BigInt(2), nonce: event.signed.nonce })
          yield* relayer.broadcast({ signed: foreign.signed })
          yield* relayer.awaitConfirmation({ hash: foreign.hash, poll })
        })
    },
    (h) =>
      Effect.gen(function*() {
        const relayer = yield* EvmRelayer.EvmRelayer
        const [attempt] = [yield* h.finish(yield* h.start("payment-1"))].flatMap((outcome) =>
          outcome._tag === "SequenceTaken" ? outcome.attempts : []
        )
        expect(attempt?.nonce).toBe(BigInt(0))
        // `nonce too low` is no final error: the attempt was observed, and never announced as broadcast
        const refused = yield* Effect.flip(relayer.broadcast({ signed: attempt!.signed }))
        expect(refused).toMatchObject({ _tag: "EvmBroadcastError", reason: { _tag: "InvalidNonce" } })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "SequenceTaken"])
      })
  )

  scenario(
    "follows an attempt through a reorganisation that drops its block",
    { confirmations: 2, policy: { rebroadcastAfter: "400 millis" } },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.untilEvent("payment-1", "Included")
        const [attempt] = h.signed("payment-1")
        const included = h.events.find((event) => event._tag === "Included")
        // the block of the attempt is replaced by an empty one
        yield* anvil("anvil_reorg", [1, []])
        yield* h.untilEvent("payment-1", "Reorganized")
        // the attempt is broadcast again and mined in a later block, then confirmed 2 blocks under the head
        yield* h.until(
          "a second inclusion",
          Effect.sync(() => h.tags("payment-1").filter((tag) => tag === "Included").length === 2)
        )
        yield* anvil("evm_mine", [])
        yield* anvil("evm_mine", [])
        const outcome = yield* h.finish(fiber)
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: attempt?.hash, attempts: [attempt] })
        expect("block" in outcome && included !== undefined && "block" in included && outcome.block > included.block)
          .toBe(true)
        expect(h.tags("payment-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Included",
          "Reorganized",
          "Included",
          "Confirmed"
        ])
      })
  )
})
