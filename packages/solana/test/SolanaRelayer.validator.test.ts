import * as Submission from "@effect-blockchain/core/Submission"
import { SolanaAddress, SYSTEM_PROGRAM_ADDRESS } from "@effect-blockchain/solana/SolanaAddress"
import { SolanaGenesisHash } from "@effect-blockchain/solana/SolanaNetwork"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import type { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import {
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase58Encoder
} from "@solana/kit"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"

// runs against a local validator (`solana-test-validator --reset`, then
// `SOLANA_TEST_VALIDATOR_RPC_URL=http://127.0.0.1:8899 pnpm vitest run`), skipped otherwise
const url = process.env.SOLANA_TEST_VALIDATOR_RPC_URL ?? ""

const SOL = BigInt(1_000_000_000)
const Reply = Schema.Struct({ result: Schema.String })

// the genesis hash, read before the layer exists
const call = (method: string, params: ReadonlyArray<Schema.Json>) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    }).then((response) => response.json())
  ).pipe(Effect.map((reply) => Schema.decodeUnknownSync(Reply)(reply).result))

// a ledger made by `solana-test-validator` has its own genesis hash
const layer = Layer.unwrap(Effect.map(call("getGenesisHash", []), (genesisHash) =>
  SolanaRelayer.layer().pipe(
    Layer.provideMerge(SolanaRpc.layer({
      network: {
        name: "SolanaTestValidator",
        genesisHash: Schema.decodeSync(SolanaGenesisHash)(genesisHash),
        confirmations: 0
      },
      endpoints: [{ name: "validator", url: Redacted.make(url) }]
    })),
    Layer.provide(FetchHttpClient.layer)
  )))

const poll = Schedule.spaced("200 millis")

// a key made for the test, known to this validator only
const generate = Effect.promise(async () => {
  const privateKey = crypto.getRandomValues(new Uint8Array(32))
  const keyPair = await createKeyPairFromPrivateKeyBytes(privateKey)
  const publicKey = getBase58Encoder().encode(await getAddressFromPublicKey(keyPair.publicKey))
  return getBase58Decoder().decode(Uint8Array.from([...privateKey, ...publicKey]))
}).pipe(Effect.flatMap((secret) => SolanaSigner.fromPrivateKey({ key: Redacted.make(secret) })))

// the blockhash, the fees and the preflight are read at `confirmed`: the airdrop is waited for at that commitment
const funded = Effect.gen(function*() {
  const rpc = yield* SolanaRpc.SolanaRpc
  const signer = yield* generate
  const airdrop = yield* rpc.requestAirdrop({ address: signer.address, lamports: SOL, commitment: "confirmed" })
  // Agave refuses a config without `searchTransactionHistory`: left out here, it is sent as `false`
  yield* rpc.getSignatureStatuses({ signatures: [airdrop] }).pipe(
    Effect.repeat({
      schedule: poll,
      until: ({ value }) => value[0] !== null && value[0]?.confirmationStatus !== "processed"
    })
  )
  return signer
})

const transfer = (from: SolanaAddress, to: SolanaAddress, lamports: bigint): SolanaRelayer.SolanaInstruction => {
  // the System program's `Transfer`: discriminator 2 (u32), then the lamports (u64), little-endian
  const data = new DataView(new ArrayBuffer(12))
  data.setUint32(0, 2, true)
  data.setBigUint64(4, lamports, true)
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [{ address: from, signer: true, writable: true }, { address: to, writable: true }],
    data: new Uint8Array(data.buffer)
  }
}

describe.skipIf(url === "")("SolanaRelayer on solana-test-validator", { timeout: 120_000 }, () => {
  it.live("reads the standard methods around a confirmed transfer", () =>
    Effect.gen(function*() {
      const relayer = yield* SolanaRelayer.SolanaRelayer
      const rpc = yield* SolanaRpc.SolanaRpc
      const payer = yield* funded
      const other = yield* generate
      const sent = yield* relayer.sign({
        signer: payer,
        instructions: [transfer(payer.address, other.address, SOL / BigInt(10))]
      })
      // the compiled message follows the signature count (one byte below 128) and the signatures
      const wire = Buffer.from(sent.signed, "base64")
      const message = wire.subarray(1 + 64 * wire[0]!).toString("base64")
      const fee = yield* rpc.getFeeForMessage({ message, commitment: "confirmed" })
      // the base fee of one signature, plus the priority fee the relayer sets
      expect((fee.value ?? BigInt(0)) >= BigInt(5000)).toBe(true)
      yield* relayer.broadcast(sent)
      yield* relayer.awaitConfirmation({ ...sent, poll })
      const { slot } = yield* rpc.getTransaction({ signature: sent.hash, commitment: "finalized" })

      const block = yield* rpc.getBlock({ slot, commitment: "finalized" })
      expect(block.parentSlot < slot).toBe(true)
      expect(block.transactions?.some(({ transaction }) => transaction === sent.signed)).toBe(true)
      const signatures = yield* rpc.getBlock({ slot, commitment: "finalized", transactionDetails: "signatures" })
      expect(signatures.signatures).toContain(sent.hash)
      expect(signatures.transactions).toBeUndefined()
      expect(yield* rpc.getBlocks({ startSlot: slot, endSlot: slot, commitment: "finalized" })).toStrictEqual([slot])
      expect((yield* rpc.getBlockCommitment({ slot })).totalStake > BigInt(0)).toBe(true)
      const production = yield* rpc.getBlockProduction({ commitment: "finalized" })
      expect(Object.keys(production.value.byIdentity)).toStrictEqual([yield* rpc.getIdentity])
      expect((yield* rpc.getFirstAvailableBlock) <= slot).toBe(true)
      expect((yield* rpc.minimumLedgerSlot) <= slot).toBe(true)
      expect((yield* rpc.getMaxRetransmitSlot) >= BigInt(0)).toBe(true)
      expect((yield* rpc.getMaxShredInsertSlot) >= BigInt(0)).toBe(true)
      const leaders = yield* rpc.getSlotLeaders({ startSlot: slot, limit: 2 })
      expect(leaders).toStrictEqual([yield* rpc.getIdentity, yield* rpc.getIdentity])
      expect(yield* rpc.getSlotLeader({ commitment: "finalized" })).toBe(leaders[0])
      const schedule = yield* rpc.getLeaderSchedule({ commitment: "finalized" })
      expect(Object.keys(schedule ?? {})).toStrictEqual([leaders[0]])
      // the node records a sample a minute: a validator started less than a minute ago has none
      expect((yield* rpc.getRecentPerformanceSamples({ limit: 1 })).length <= 1).toBe(true)

      const accounts = yield* rpc.getMultipleAccounts({
        addresses: [other.address, (yield* generate).address],
        encoding: "base64",
        commitment: "finalized"
      })
      expect(accounts.value).toMatchObject([{ owner: SYSTEM_PROGRAM_ADDRESS, lamports: SOL / BigInt(10) }, null])
      const minimum = yield* rpc.getMinimumBalanceForRentExemption({ dataLength: 0, commitment: "finalized" })
      expect(minimum > BigInt(0)).toBe(true)
      const largest = yield* rpc.getLargestAccounts({ commitment: "finalized" })
      expect(largest.value.length > 0).toBe(true)
      const delegated = yield* rpc.getTokenAccountsByDelegate({
        delegate: payer.address,
        filter: { programId: SolanaAddress.make("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") },
        commitment: "finalized"
      })
      expect(delegated.value).toStrictEqual([])
      expect((yield* rpc.getTransactionCount({ commitment: "finalized" })) > BigInt(0)).toBe(true)
      const latest = yield* rpc.getLatestBlockhash({ commitment: "finalized" })
      expect((yield* rpc.isBlockhashValid({ ...latest, commitment: "finalized" })).value).toBe(true)

      yield* rpc.getHealth
      expect((yield* rpc.getVersion).solanaCore).toMatch(/^\d+\.\d+\.\d+/)
      expect((yield* rpc.getClusterNodes).map(({ pubkey }) => pubkey)).toStrictEqual([leaders[0]])
      expect((yield* rpc.getEpochSchedule).slotsPerEpoch > BigInt(0)).toBe(true)
      const supply = yield* rpc.getSupply({ commitment: "finalized", excludeNonCirculatingAccountsList: true })
      expect(supply.value.total >= supply.value.circulating).toBe(true)
      const votes = yield* rpc.getVoteAccounts({ commitment: "finalized" })
      expect(votes.current.map(({ nodePubkey }) => nodePubkey)).toStrictEqual([leaders[0]])
      expect((yield* rpc.getStakeMinimumDelegation({ commitment: "finalized" })).value >= BigInt(0)).toBe(true)
      expect((yield* rpc.getInflationGovernor({ commitment: "finalized" })).initial > 0).toBe(true)
      expect((yield* rpc.getInflationRate).total >= 0).toBe(true)
    }).pipe(Effect.provide(layer)))

  it.live("signs, broadcasts and confirms a transfer, then one with a second signer", () =>
    Effect.gen(function*() {
      const relayer = yield* SolanaRelayer.SolanaRelayer
      const rpc = yield* SolanaRpc.SolanaRpc
      const payer = yield* funded
      const other = yield* generate
      const sent = yield* relayer.sign({
        signer: payer,
        instructions: [transfer(payer.address, other.address, SOL / BigInt(10))]
      })
      expect(yield* relayer.fetchTransactionStatus(sent)).toStrictEqual({ _tag: "NotFound" })
      expect(yield* relayer.broadcast(sent)).toBe(sent.hash)
      const status = yield* relayer.awaitConfirmation({ ...sent, poll })
      const { slot } = yield* rpc.getTransaction({ signature: sent.hash, commitment: "finalized" })
      expect(status).toStrictEqual({ _tag: "Confirmed", block: slot })
      // the transaction is in a block: the validator answers `AlreadyProcessed` to its second copy
      expect(yield* relayer.broadcast(sent)).toBe(sent.hash)

      const back = yield* relayer.sign({
        signer: payer,
        cosigners: [other],
        instructions: [transfer(other.address, payer.address, SOL / BigInt(20))]
      })
      yield* relayer.broadcast(back)
      expect(yield* relayer.awaitConfirmation({ ...back, poll })).toMatchObject({ _tag: "Confirmed" })
      expect((yield* rpc.getBalance({ address: other.address })).value).toBe(SOL / BigInt(20))
    }).pipe(Effect.provide(layer)))

  it.live("estimates the fees from an address, signs with them and a blockhash, and broadcasts twice", () =>
    Effect.gen(function*() {
      const relayer = yield* SolanaRelayer.SolanaRelayer
      const rpc = yield* SolanaRpc.SolanaRpc
      const payer = yield* funded
      const instructions = [transfer(payer.address, (yield* generate).address, SOL / BigInt(10))] as const
      // no signature and no blockhash: the validator simulates with its own
      const budget = yield* relayer.estimateFees({ address: payer.address, instructions })
      expect(budget.computeUnitLimit > 0 && budget.computeUnitLimit < 10_000).toBe(true)
      expect(budget.fees.computeUnitPrice >= BigInt(1)).toBe(true)
      expect(budget).toStrictEqual(yield* relayer.estimateFees({ signer: payer, instructions }))
      const blockhash = yield* rpc.getLatestBlockhash({ commitment: "confirmed" })
      const sent = yield* relayer.sign({ signer: payer, instructions, ...budget, blockhash })
      expect(sent.lastValidBlockHeight).toBe(blockhash.lastValidBlockHeight)
      // the second copy reaches a validator that has the first in its queue or in a block
      expect(yield* relayer.broadcast(sent)).toBe(sent.hash)
      expect(yield* relayer.broadcast(sent)).toBe(sent.hash)
      // the estimated limit was enough: a transaction out of compute units would be `Failed`
      expect(yield* relayer.awaitConfirmation({ ...sent, poll })).toMatchObject({ _tag: "Confirmed" })
    }).pipe(Effect.provide(layer)))

  it.live("reads the status of a transaction the validator knows, with and without its history", () =>
    Effect.gen(function*() {
      const relayer = yield* SolanaRelayer.SolanaRelayer
      const rpc = yield* SolanaRpc.SolanaRpc
      const payer = yield* funded
      const sent = yield* relayer.sign({
        signer: payer,
        instructions: [transfer(payer.address, (yield* generate).address, SOL / BigInt(10))]
      })
      yield* relayer.broadcast(sent)
      const { block } = yield* relayer.awaitConfirmation({ ...sent, poll }).pipe(
        Effect.filterOrFail((status) => status._tag === "Confirmed")
      )
      for (const searchTransactionHistory of [undefined, false, true]) {
        const { slot, value } = yield* rpc.getSignatureStatuses({ signatures: [sent.hash], searchTransactionHistory })
        expect(value).toMatchObject([{ slot: block, err: null, confirmationStatus: "finalized" }])
        expect(slot >= block).toBe(true)
      }
      const finalized = yield* rpc.getEpochInfo({ commitment: "finalized" })
      expect(finalized.absoluteSlot >= block).toBe(true)
      expect(finalized.blockHeight <= finalized.absoluteSlot).toBe(true)
      // a status read after a finalized block is answered at that block's slot or later: what `Expired` relies on
      const { slot } = yield* rpc.getSignatureStatuses({ signatures: [sent.hash] })
      expect(slot >= finalized.absoluteSlot).toBe(true)
    }).pipe(Effect.provide(layer)))

  it.live("reports a failing instruction as Failed", () =>
    Effect.gen(function*() {
      const relayer = yield* SolanaRelayer.SolanaRelayer
      const rpc = yield* SolanaRpc.SolanaRpc
      const payer = yield* funded
      // more than the payer holds: the System program fails with its `ResultWithNegativeLamports` (1)
      const instructions = [transfer(payer.address, (yield* generate).address, SOL * BigInt(10))] as const
      const error = { InstructionError: [2, { Custom: 1 }] }
      const estimated = yield* Effect.flip(relayer.sign({ signer: payer, instructions }))
      expect(estimated).toMatchObject({ _tag: "SolanaSimulationError", reason: { _tag: "SimulationFailed", error } })
      expect(yield* Effect.flip(relayer.estimateFees({ address: payer.address, instructions }))).toMatchObject({
        _tag: "SolanaSimulationError",
        reason: { _tag: "SimulationFailed", error }
      })
      const sent = yield* relayer.sign({
        signer: payer,
        instructions,
        computeUnitLimit: 10_000,
        fees: { computeUnitPrice: BigInt(1) }
      })
      const refused = yield* Effect.flip(relayer.broadcast(sent))
      expect(refused).toMatchObject({ _tag: "SolanaBroadcastError", reason: { _tag: "SimulationFailed", error } })
      // without the preflight, the transaction lands and pays its fee
      yield* rpc.sendTransaction({ transaction: sent.signed, skipPreflight: true })
      const status = yield* relayer.awaitConfirmation({ ...sent, poll })
      expect(status).toMatchObject({ _tag: "Failed", reason: error })
    }).pipe(Effect.provide(layer)))

  it.live("refuses an unfunded fee payer and an unknown blockhash, which ends Expired", () =>
    Effect.gen(function*() {
      const relayer = yield* SolanaRelayer.SolanaRelayer
      const payer = yield* funded
      const poor = yield* generate
      const budget = { computeUnitLimit: 10_000, fees: { computeUnitPrice: BigInt(1) } }
      const unfunded = yield* relayer.sign({
        signer: poor,
        instructions: [transfer(poor.address, payer.address, BigInt(1))],
        ...budget
      })
      expect(yield* Effect.flip(relayer.broadcast(unfunded))).toMatchObject({
        _tag: "SolanaBroadcastError",
        reason: { _tag: "InsufficientFunds" }
      })

      const stale = yield* relayer.sign({
        signer: payer,
        instructions: [transfer(payer.address, poor.address, SOL / BigInt(10))],
        // a hash no block ever had, so that the test does not wait 150 blocks for a real one to expire
        blockhash: { blockhash: SYSTEM_PROGRAM_ADDRESS, lastValidBlockHeight: BigInt(0) },
        ...budget
      })
      expect(yield* Effect.flip(relayer.broadcast(stale))).toMatchObject({
        _tag: "SolanaBroadcastError",
        reason: { _tag: "BlockhashNotFound" }
      })
      expect(yield* relayer.awaitConfirmation({ ...stale, poll })).toStrictEqual({ _tag: "Expired" })

      // With `blockhashSlot`, the expiry is proven only when the validator's ledger starts at or below that slot. A
      // test validator keeps about 10,000 shreds: once it has purged older slots, a blockhash read below the start
      // of its ledger is `NotFound`. A validator that purged nothing yet only runs the first assertion
      const rpc = yield* SolanaRpc.SolanaRpc
      const finalized = yield* rpc.getSlot({ commitment: "finalized" })
      expect(yield* relayer.fetchTransactionStatus({ ...stale, blockhashSlot: finalized })).toStrictEqual({
        _tag: "Expired"
      })
      const { lowestSlot } = yield* rpc.getRetainedSignatureStatus({ signature: stale.hash })
      if (lowestSlot !== undefined && lowestSlot > BigInt(0)) {
        expect(
          yield* relayer.fetchTransactionStatus({ ...stale, blockhashSlot: lowestSlot - BigInt(1) })
        ).toStrictEqual({ _tag: "NotFound" })
      }
    }).pipe(Effect.provide(layer)))
})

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
