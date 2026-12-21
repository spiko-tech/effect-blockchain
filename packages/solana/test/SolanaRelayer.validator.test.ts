import { SolanaAddress, SYSTEM_PROGRAM_ADDRESS } from "@effect-blockchain/solana/SolanaAddress"
import { SolanaGenesisHash } from "@effect-blockchain/solana/SolanaNetwork"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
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
    }).pipe(Effect.provide(layer)))
})
