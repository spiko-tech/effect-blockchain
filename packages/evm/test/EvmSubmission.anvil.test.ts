import * as Submission from "@effect-blockchain/core/Submission"
import { createdAddress, NULL_ADDRESS } from "@effect-blockchain/evm/EvmAddress"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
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
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { generatePrivateKey } from "viem/accounts"
import { anvil, poll, REVERTING, TO, url } from "./utils/anvil.ts"
import * as Contracts from "./utils/contracts.ts"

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
    start: (key: string, payload: EvmSubmission.EvmPayload = { to: TO, value: BigInt(1) }) =>
      Effect.forkChild(transactions.workflow.execute({ key, payload })),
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

// Each scenario sends from its own new account, so its lane and its nonces start at 0. They share Anvil's mining mode.
// The behaviours every chain shares are the stories of `EvmSubmission.stories.test.ts`: these scenarios keep what is
// specific to EVM, the values signed and the transaction a node stores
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

  scenario(
    "creates a contract with the bytes the signer produced, at the address its attempt names",
    {},
    (h) =>
      Effect.gen(function*() {
        const rpc = yield* EvmRpc.EvmRpc
        const outcome = yield* h.finish(yield* h.start("deploy-1", { data: Contracts.LOGGER, value: BigInt(5) }))
        const [attempt] = h.signed("deploy-1")
        const address = createdAddress({ sender: h.signer.address, nonce: BigInt(0) })
        expect(attempt).toMatchObject({ nonce: BigInt(0), contractAddress: address })
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: attempt?.hash, attempts: [attempt] })
        // the node decoded the transaction of the signer: an EIP-1559 creation, whose `to` is empty
        expect(yield* rpc.getRawTransaction({ hash: attempt!.hash })).toBe(attempt?.signed)
        expect(yield* rpc.getTransactionByHash({ hash: attempt!.hash })).toMatchObject({
          from: h.signer.address,
          to: null,
          input: Contracts.LOGGER,
          value: BigInt(5),
          nonce: BigInt(0)
        })
        const receipt = yield* rpc.getTransactionReceipt({ hash: attempt!.hash })
        expect(receipt).toMatchObject({ status: 1, to: null, contractAddress: address })
        expect(yield* rpc.getCode({ address, blockNumber: receipt!.blockNumber })).toBe(Contracts.LOGGER_CODE)
        expect(yield* rpc.getBalance({ address, blockNumber: receipt!.blockNumber })).toBe(BigInt(5))
        // The estimate of the node covers the intrinsic gas of a creation, the 2 gas per word of EIP-3860 included: 53230
        // for this init code. Anvil takes a creation signed with 1 gas less, and drops it at its next block
        expect(Contracts.intrinsicGas(Contracts.LOGGER)).toBe(BigInt(53230))
        expect(attempt!.gas).toBeGreaterThan(Contracts.intrinsicGas(Contracts.LOGGER))
        expect(receipt!.gasUsed).toBeGreaterThan(Contracts.intrinsicGas(Contracts.LOGGER))
        expect(h.tags("deploy-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
      })
  )

  scenario(
    "rejects at prepare a creation the chain does not allow, and one without init code, and uses no nonce",
    {},
    (h) =>
      Effect.gen(function*() {
        const relayer = yield* EvmRelayer.EvmRelayer
        const rejected = Effect.fnUntraced(function*(key: string, payload: EvmSubmission.EvmPayload) {
          const outcome = yield* h.finish(yield* h.start(key, payload))
          expect(h.tags(key)).toStrictEqual(["Rejected"])
          return outcome._tag === "Rejected" && outcome.error._tag === "EvmSimulationError"
            ? outcome.error.reason
            : outcome
        })
        // EIP-3860: 49153 bytes of init code
        expect(yield* rejected("deploy-1", { data: Contracts.INIT_CODE_OVER_EIP_3860 })).toMatchObject({
          _tag: "SimulationFailed",
          error: "max initcode size exceeded"
        })
        // EIP-170: 24577 bytes of code
        expect(yield* rejected("deploy-2", { data: Contracts.CODE_OVER_EIP_170 })).toMatchObject({
          _tag: "SimulationFailed",
          error: "EVM error CreateContractSizeLimit"
        })
        expect(yield* rejected("deploy-3", { data: Contracts.REVERTS })).toMatchObject({ _tag: "SimulationFailed" })
        // a constructor that returns nothing, and one that destroys its contract, which returns nothing either
        expect(yield* rejected("deploy-4", { data: Contracts.DEPLOYS_NOTHING })).toMatchObject({
          _tag: "NoCodeDeployed"
        })
        expect(yield* rejected("deploy-5", { data: Contracts.DESTROYER_CODE })).toMatchObject({
          _tag: "NoCodeDeployed"
        })
        // Anvil would take this one, create an account without code and leave the value there
        expect(yield* rejected("deploy-6", { value: BigInt(5) })).toMatchObject({ _tag: "MissingInitCode" })
        expect(yield* (yield* Sequencer.Sequencer).allocations(`evm:31337:${h.signer.address}`)).toStrictEqual([])
        expect(yield* relayer.fetchNonce({ address: h.signer.address })).toBe(BigInt(0))
        // init code of 49152 bytes is at the limit: the node estimates it
        const estimated = yield* relayer.estimateFees({
          address: h.signer.address,
          data: Contracts.INIT_CODE_OVER_EIP_3860.slice(0, -2) as typeof Contracts.INIT_CODE_OVER_EIP_3860
        })
        expect(estimated.gas).toBeGreaterThan(BigInt(0))
      })
  )

  // What `Confirmed` does not tell. The library is run by a delegate call of the constructor, which then returns code:
  // `eth_call` answers that code at `prepare`, and the contract is destroyed at the end of its transaction
  scenario(
    "confirms a creation whose constructor destroyed its contract: its receipt succeeds, and no code is left",
    {},
    (h) =>
      Effect.gen(function*() {
        const rpc = yield* EvmRpc.EvmRpc
        expect(yield* h.finish(yield* h.start("library", { data: Contracts.DESTROYER }))).toMatchObject({
          _tag: "Confirmed"
        })
        const [library] = h.signed("library")
        const outcome = yield* h.finish(
          yield* h.start("deploy-1", { data: Contracts.destroysItselfAndReturnsCode(library!.contractAddress!) })
        )
        const [attempt] = h.signed("deploy-1")
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: attempt?.hash })
        const receipt = yield* rpc.getTransactionReceipt({ hash: attempt!.hash })
        expect(receipt).toMatchObject({ status: 1, contractAddress: attempt?.contractAddress })
        expect(yield* rpc.getCode({ address: attempt!.contractAddress!, blockNumber: receipt!.blockNumber })).toBe("0x")
        // the library is still there
        expect(yield* rpc.getCode({ address: library!.contractAddress!, blockNumber: receipt!.blockNumber })).toBe(
          Contracts.DESTROYER_CODE
        )
      })
  )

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

  scenario("rejects a payload that reverts at prepare, and uses no nonce", {}, (h) =>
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
    "cancels a pending attempt with a filler that uses its nonce",
    { policy: { feeMultiplier: 1 } },
    (h) =>
      Effect.gen(function*() {
        const rpc = yield* EvmRpc.EvmRpc
        yield* anvil("evm_setAutomine", [false])
        const fiber = yield* h.start("payment-1")
        yield* h.untilEvent("payment-1", "Broadcast")
        const [attempt] = h.signed("payment-1")
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        const filler = () => h.signed("payment-1", true)[0]
        yield* h.untilStatus(filler, "Pending")
        // the policy asks for no raise: the filler pays the 10% a node asks for, and the attempt leaves the pool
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
      })
  )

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
          // the transaction that used the nonce, read in its block
          usedBy: foreign.hash,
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
})
