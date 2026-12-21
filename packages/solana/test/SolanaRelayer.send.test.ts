import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Metrics from "@effect-blockchain/core/test/utils/metrics"
import { SolanaAddress, SYSTEM_PROGRAM_ADDRESS } from "@effect-blockchain/solana/SolanaAddress"
import * as SolanaNetwork from "@effect-blockchain/solana/SolanaNetwork"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
import { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import { SolanaWireTransaction } from "@effect-blockchain/solana/SolanaWireTransaction"
import { describe, expect, it } from "@effect/vitest"
import {
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase58Encoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  signBytes
} from "@solana/kit"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

const WIRE = SolanaWireTransaction.make("AQ==")

// the `SolanaRpc` members these tests never call
const unused = {
  request: () => Effect.die("unused"),
  getFirstAvailableBlock: Effect.die("unused"),
  getRetainedSignatureStatus: () => Effect.die("unused"),
  minimumLedgerSlot: Effect.die("unused"),
  getHighestSnapshotSlot: Effect.die("unused"),
  getMaxRetransmitSlot: Effect.die("unused"),
  getMaxShredInsertSlot: Effect.die("unused"),
  getHealth: Effect.die("unused"),
  getVersion: Effect.die("unused"),
  getIdentity: Effect.die("unused"),
  getClusterNodes: Effect.die("unused"),
  getEpochSchedule: Effect.die("unused"),
  getInflationRate: Effect.die("unused"),
  getBlock: () => Effect.die("unused"),
  getBlockCommitment: () => Effect.die("unused"),
  getBlockProduction: () => Effect.die("unused"),
  getBlocks: () => Effect.die("unused"),
  getSlotLeader: () => Effect.die("unused"),
  getSlotLeaders: () => Effect.die("unused"),
  getLeaderSchedule: () => Effect.die("unused"),
  getRecentPerformanceSamples: () => Effect.die("unused"),
  getMultipleAccounts: () => Effect.die("unused"),
  getProgramAccounts: () => Effect.die("unused"),
  getLargestAccounts: () => Effect.die("unused"),
  getMinimumBalanceForRentExemption: () => Effect.die("unused"),
  getTokenAccountBalance: () => Effect.die("unused"),
  getTokenAccountsByDelegate: () => Effect.die("unused"),
  getTokenLargestAccounts: () => Effect.die("unused"),
  getTokenSupply: () => Effect.die("unused"),
  getFeeForMessage: () => Effect.die("unused"),
  getTransactionCount: () => Effect.die("unused"),
  isBlockhashValid: () => Effect.die("unused"),
  requestAirdrop: () => Effect.die("unused"),
  getSupply: () => Effect.die("unused"),
  getVoteAccounts: () => Effect.die("unused"),
  getStakeMinimumDelegation: () => Effect.die("unused"),
  getInflationGovernor: () => Effect.die("unused"),
  getInflationReward: () => Effect.die("unused")
}

const BLOCKHASH = "fg5jAcb27Hok8kTbs8bzgACf8SyfWF51NGoPabTJAPm"
const TO = SolanaAddress.make("6rS8E5CQHLHmLenNNevUdJ9APzKNairr1kfWAM3EhDX3")
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111"
const HASH = SolanaTransactionHash.make(
  "2ijR446DGZ3zFMDdp5JrbonSpRwrvN4bGK7oGiLpn5DpR9eCFHZjMPh89feRiuygcVhhY6HxP64y5xtnVfKJutz1"
)

// a signer made from `seed`, with the key pair `@solana/kit` checks its signatures against
const signerOf = (seed: number) =>
  Effect.gen(function*() {
    const privateKey = new Uint8Array(32).fill(seed)
    const keyPair = yield* Effect.promise(() => createKeyPairFromPrivateKeyBytes(privateKey))
    const publicKey = getBase58Encoder().encode(yield* Effect.promise(() => getAddressFromPublicKey(keyPair.publicKey)))
    const secret = getBase58Decoder().decode(Uint8Array.from([...privateKey, ...publicKey]))
    return { keyPair, signer: yield* SolanaSigner.fromPrivateKey({ key: Redacted.make(secret) }) }
  })

const transfer = (from: SolanaAddress, to: SolanaAddress): SolanaRelayer.SolanaInstruction => ({
  programAddress: SYSTEM_PROGRAM_ADDRESS,
  accounts: [{ address: from, signer: true, writable: true }, { address: to, writable: true }, { address: TO }],
  data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0])
})

const decode = (signed: string) => {
  const { messageBytes, signatures } = getTransactionDecoder().decode(getBase64Encoder().encode(signed))
  const message = getCompiledTransactionMessageDecoder().decode(messageBytes)
  if (message.version !== 0) throw new Error("expected a v0 message")
  return {
    messageBytes,
    signatures: Object.entries(signatures),
    blockhash: message.lifetimeToken,
    instructions: message.instructions.map((instruction) => ({
      program: message.staticAccounts[instruction.programAddressIndex],
      data: [...(instruction.data ?? [])]
    }))
  }
}

const u32 = (value: number) => [...new Uint8Array(Uint32Array.of(value).buffer)]
const u64 = (value: bigint) => [...new Uint8Array(BigUint64Array.of(value).buffer)]

const refusal = (code: number) =>
  new SolanaRpc.SolanaRpcError({
    reason: new JsonRpc.Rejected(),
    method: "sendTransaction",
    endpoint: "a",
    code,
    cause: new Error("Transaction simulation failed")
  })
const preflight = refusal(-32002)

interface Node {
  readonly fees?: ReadonlyArray<number>
  readonly simulation?: Partial<SolanaRpc.SolanaSimulation>
  readonly send?: Effect.Effect<SolanaTransactionHash, SolanaRpc.SolanaRpcError>
  // whether the node knows the status of the transaction
  readonly known?: boolean
}

// a fake service recording the options of each call
const setup = (node: Node = {}, options?: Parameters<typeof SolanaRelayer.layer>[0]) => {
  const state: { calls: ReadonlyArray<readonly [string, object]> } = { calls: [] }
  const call = <A, E>(name: string, params: object, answer: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      state.calls = [...state.calls, [name, params]]
      return answer
    })
  const rpc = Layer.succeed(
    SolanaRpc.SolanaRpc,
    SolanaRpc.SolanaRpc.of({
      network: SolanaNetwork.make("Solana"),
      ...unused,
      getGenesisHash: Effect.die("unused"),
      getSlot: () => Effect.die("unused"),
      getBlockHeight: () => Effect.die("unused"),
      getEpochInfo: () => Effect.die("unused"),
      getBlockTime: () => Effect.die("unused"),
      getBlocksWithLimit: () => Effect.die("unused"),
      getTokenAccountsByOwner: () => Effect.die("unused"),
      getAccountInfo: () => Effect.die("unused"),
      getSignatureStatuses: (params) =>
        call(
          "getSignatureStatuses",
          params,
          Effect.succeed({
            slot: BigInt(7),
            value: [
              node.known === true
                ? { slot: BigInt(5), confirmations: null, err: null, confirmationStatus: "finalized" as const }
                : null
            ]
          })
        ),
      getBalance: () => Effect.die("unused"),
      getSignaturesForAddress: () => Effect.die("unused"),
      getTransaction: () => Effect.die("unused"),
      getLatestBlockhash: (params) =>
        call(
          "getLatestBlockhash",
          params,
          Effect.succeed({ slot: BigInt(7), blockhash: BLOCKHASH, lastValidBlockHeight: BigInt(900) })
        ),
      getRecentPrioritizationFees: (params) =>
        call(
          "getRecentPrioritizationFees",
          params,
          Effect.succeed((node.fees ?? []).map((fee, slot) => ({
            slot: BigInt(slot),
            prioritizationFee: BigInt(fee)
          })))
        ),
      simulateTransaction: (params) =>
        call(
          "simulateTransaction",
          params,
          Effect.succeed({ slot: BigInt(7), err: null, logs: null, unitsConsumed: BigInt(1000), ...node.simulation })
        ),
      sendTransaction: (params) => call("sendTransaction", params, node.send ?? Effect.succeed(HASH))
    })
  )
  const run = <A, E>(f: (relayer: SolanaRelayer.SolanaRelayer["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function*() {
      return yield* f(yield* SolanaRelayer.SolanaRelayer)
    }).pipe(Effect.provide(SolanaRelayer.layer(options).pipe(Layer.provide(rpc))))
  return { state, run, rpc }
}

const explicit = {
  blockhash: { blockhash: BLOCKHASH, lastValidBlockHeight: BigInt(42) },
  computeUnitLimit: 5000,
  fees: { computeUnitPrice: BigInt(7) }
}

describe("SolanaRelayer sign and broadcast", () => {
  it("defaultFees takes the 75th percentile, at least 1 micro-lamport", () => {
    const fees = (values: ReadonlyArray<number>) =>
      SolanaRelayer.defaultFees({
        prioritizationFees: values.map((fee, slot) => ({ slot: BigInt(slot), prioritizationFee: BigInt(fee) }))
      }).computeUnitPrice
    expect(fees([40, 0, 30, 0, 20, 0, 10, 5])).toBe(BigInt(30))
    expect(fees([0, 0, 0, 500])).toBe(BigInt(500))
    expect(fees([0, 0, 0, 0])).toBe(BigInt(1))
    expect(fees([])).toBe(BigInt(1))
  })

  it.effect("signs with the node's blockhash, the fee strategy and the simulated units", () => {
    const { run, state } = setup({ fees: [0, 100, 200, 300] })
    return run((relayer) =>
      Effect.gen(function*() {
        const { keyPair, signer } = yield* signerOf(1)
        const sent = yield* relayer.sign({ signer, instructions: [transfer(signer.address, TO)] })
        const { blockhash, instructions, messageBytes, signatures } = decode(sent.signed)
        expect(sent.lastValidBlockHeight).toBe(BigInt(900))
        // the slot the blockhash was read at
        expect(sent.blockhashSlot).toBe(BigInt(7))
        expect(blockhash).toBe(BLOCKHASH)
        expect(instructions).toStrictEqual([
          { program: COMPUTE_BUDGET, data: [2, ...u32(1200)] },
          { program: COMPUTE_BUDGET, data: [3, ...u64(BigInt(300))] },
          { program: SYSTEM_PROGRAM_ADDRESS, data: [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] }
        ])
        const signature = yield* Effect.promise(() => signBytes(keyPair.privateKey, messageBytes))
        expect(signatures).toStrictEqual([[signer.address, signature]])
        expect(sent.hash).toBe(getBase58Decoder().decode(signature))

        expect(state.calls.map(([name]) => name).sort()).toStrictEqual([
          "getLatestBlockhash",
          "getRecentPrioritizationFees",
          "simulateTransaction"
        ])
        const params = Object.fromEntries(state.calls)
        expect(params.getLatestBlockhash).toStrictEqual({ commitment: "confirmed" })
        // the accounts the transaction writes to, once each
        expect(params.getRecentPrioritizationFees).toStrictEqual({ addresses: [signer.address, TO] })
        expect(params.simulateTransaction).toMatchObject({
          commitment: "confirmed",
          sigVerify: false,
          replaceRecentBlockhash: true
        })
        // simulated unsigned, with the highest compute unit limit
        const simulated = decode(Object(params.simulateTransaction).transaction)
        expect(simulated.signatures).toStrictEqual([[signer.address, null]])
        expect(simulated.instructions[0]?.data).toStrictEqual([2, ...u32(1_400_000)])
      })
    )
  })

  it.effect("signs with the given blockhash and compute budget without asking the node", () => {
    const { run, state } = setup()
    return run((relayer) =>
      Effect.gen(function*() {
        const { signer } = yield* signerOf(1)
        const sent = yield* relayer.sign({
          signer,
          instructions: [transfer(signer.address, TO)],
          ...explicit
        })
        const { instructions } = decode(sent.signed)
        expect(sent.lastValidBlockHeight).toBe(BigInt(42))
        // a blockhash given without its slot
        expect(sent.blockhashSlot).toBeUndefined()
        expect(instructions[0]?.data).toStrictEqual([2, ...u32(5000)])
        expect(instructions[1]?.data).toStrictEqual([3, ...u64(BigInt(7))])
        expect(state.calls).toStrictEqual([])
      })
    )
  })

  it.effect("estimates the fees of an address without a signer or a blockhash", () =>
    Effect.gen(function*() {
      const { signer } = yield* signerOf(1)
      const instructions = [transfer(signer.address, TO)] as const
      for (const payer of [{ address: signer.address }, { signer }]) {
        const { run, state } = setup({ fees: [0, 100, 200, 300] })
        const budget = yield* run((relayer) => relayer.estimateFees({ ...payer, instructions }))
        expect(budget).toStrictEqual({ fees: { computeUnitPrice: BigInt(300) }, computeUnitLimit: 1200 })
        expect(state.calls.map(([name]) => name)).toStrictEqual(["getRecentPrioritizationFees", "simulateTransaction"])
        const params = Object.fromEntries(state.calls)
        expect(params.getRecentPrioritizationFees).toStrictEqual({ addresses: [signer.address, TO] })
        expect(params.simulateTransaction).toMatchObject({
          commitment: "confirmed",
          sigVerify: false,
          replaceRecentBlockhash: true
        })
        // simulated unsigned, with the estimated price, the highest compute unit limit and a blockhash of zero bytes
        const simulated = decode(Object(params.simulateTransaction).transaction)
        expect(simulated.signatures).toStrictEqual([[signer.address, null]])
        expect(simulated.blockhash).toBe(SYSTEM_PROGRAM_ADDRESS)
        expect(simulated.instructions).toStrictEqual([
          { program: COMPUTE_BUDGET, data: [2, ...u32(1_400_000)] },
          { program: COMPUTE_BUDGET, data: [3, ...u64(BigInt(300))] },
          { program: SYSTEM_PROGRAM_ADDRESS, data: [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0] }
        ])
      }
    }))

  it.effect("signs with the estimated fees after reading only the blockhash, or nothing with a blockhash", () =>
    Effect.gen(function*() {
      const { signer } = yield* signerOf(1)
      const instructions = [transfer(signer.address, TO)] as const
      const { run, state } = setup({ fees: [0, 100, 200, 300] })
      yield* run((relayer) =>
        Effect.gen(function*() {
          const budget = yield* relayer.estimateFees({ address: signer.address, instructions })
          const estimated = state.calls.length
          const sent = yield* relayer.sign({ signer, instructions, ...budget })
          expect(state.calls.slice(estimated)).toStrictEqual([["getLatestBlockhash", { commitment: "confirmed" }]])
          const decoded = decode(sent.signed)
          expect(decoded.blockhash).toBe(BLOCKHASH)
          expect(decoded.instructions[0]?.data).toStrictEqual([2, ...u32(1200)])
          expect(decoded.instructions[1]?.data).toStrictEqual([3, ...u64(BigInt(300))])
          // the same values with a given blockhash, as for the transaction signed after an expiry
          const again = yield* relayer.sign({ signer, instructions, ...budget, blockhash: explicit.blockhash })
          expect(state.calls.length).toBe(estimated + 1)
          expect(again.lastValidBlockHeight).toBe(BigInt(42))
          expect(decode(again.signed).instructions).toStrictEqual(decoded.instructions)
        })
      )
    }))

  it.effect("estimateFees uses the layer's fee strategy and multiplier, and fails as sign does", () =>
    Effect.gen(function*() {
      const { signer } = yield* signerOf(1)
      const options = { address: signer.address, instructions: [transfer(signer.address, TO)] as const }
      const custom = setup({ fees: [5, 6] }, {
        fees: ({ prioritizationFees }) => ({ computeUnitPrice: BigInt(prioritizationFees.length * 1000) }),
        computeUnitMultiplier: 2
      })
      expect(yield* custom.run((relayer) => relayer.estimateFees(options))).toStrictEqual({
        fees: { computeUnitPrice: BigInt(2000) },
        computeUnitLimit: 2000
      })
      for (const unitsConsumed of [BigInt(1_300_000), null]) {
        const capped = setup({ simulation: { unitsConsumed } })
        expect((yield* capped.run((relayer) => relayer.estimateFees(options))).computeUnitLimit).toBe(1_400_000)
      }

      const error = { InstructionError: [2, { Custom: 1 }] } as const
      const failing = setup({ simulation: { err: error, logs: ["log"] } })
      const failed = yield* Effect.flip(failing.run((relayer) => relayer.estimateFees(options)))
      expect(failed).toMatchObject({
        _tag: "SolanaSimulationError",
        reason: { _tag: "SimulationFailed", error, logs: ["log"] }
      })
      expect(failed).toStrictEqual(
        yield* Effect.flip(failing.run((relayer) => relayer.sign({ signer, instructions: options.instructions })))
      )
      // a fee strategy giving a price that is not a u64 fails before the simulation
      const strategy = setup({}, { fees: () => ({ computeUnitPrice: BigInt(-1) }) })
      expect(yield* Effect.flip(strategy.run((relayer) => relayer.estimateFees(options)))).toMatchObject({
        _tag: "SolanaSignerError",
        cause: new Error("computeUnitPrice -1 is not a u64")
      })
      expect(strategy.state.calls.map(([name]) => name)).toStrictEqual(["getRecentPrioritizationFees"])
    }))

  it.effect("uses the layer's fee strategy and multiplier, and caps the compute unit limit", () =>
    Effect.gen(function*() {
      const { signer } = yield* signerOf(1)
      const options = { signer, instructions: [transfer(signer.address, TO)] as const }
      const custom = setup({ fees: [5, 6] }, {
        fees: ({ prioritizationFees }) => ({ computeUnitPrice: BigInt(prioritizationFees.length * 1000) }),
        computeUnitMultiplier: 2
      })
      const { instructions } = decode((yield* custom.run((relayer) => relayer.sign(options))).signed)
      expect(instructions[0]?.data).toStrictEqual([2, ...u32(2000)])
      expect(instructions[1]?.data).toStrictEqual([3, ...u64(BigInt(2000))])

      for (const unitsConsumed of [BigInt(1_300_000), null]) {
        const capped = setup({ simulation: { unitsConsumed } })
        const sent = yield* capped.run((relayer) => relayer.sign(options))
        expect(decode(sent.signed).instructions[0]?.data).toStrictEqual([2, ...u32(1_400_000)])
      }
    }))

  it.effect("fails with a SimulationFailed reason when the simulation fails", () => {
    const error = { InstructionError: [2, { Custom: 1 }] } as const
    const { run } = setup({ simulation: { err: error, logs: ["log"] } })
    return Effect.gen(function*() {
      const { signer } = yield* signerOf(1)
      const options = { signer, instructions: [transfer(signer.address, TO)] as const }
      const failed = yield* Effect.flip(run((relayer) => relayer.sign(options)))
      expect(failed).toMatchObject({
        _tag: "SolanaSimulationError",
        reason: { _tag: "SimulationFailed", error, logs: ["log"] }
      })
      expect(failed.cause).toStrictEqual(
        new Error(`simulateTransaction answered {"InstructionError":[2,{"Custom":1}]}`)
      )
      const silent = setup({ simulation: { err: "AccountNotFound" } })
      expect(yield* Effect.flip(silent.run((relayer) => relayer.sign(options)))).toMatchObject({
        _tag: "SolanaSimulationError",
        reason: { _tag: "SimulationFailed", error: "AccountNotFound", logs: [] }
      })
    })
  })

  it.effect("refuses a compute unit limit or price the Compute Budget instructions cannot hold", () =>
    Effect.gen(function*() {
      const { signer } = yield* signerOf(1)
      const options = { signer, instructions: [transfer(signer.address, TO)] as const, ...explicit }
      const { run, state } = setup()
      for (const computeUnitLimit of [-1, 1.5, 1_400_001, 2 ** 32, Number.NaN]) {
        const error = yield* Effect.flip(run((relayer) => relayer.sign({ ...options, computeUnitLimit })))
        expect(error).toMatchObject({
          _tag: "SolanaSignerError",
          cause: new Error(`computeUnitLimit ${computeUnitLimit} is not an integer from 0 to 1400000`)
        })
      }
      for (const computeUnitPrice of [BigInt(-1), BigInt(2) ** BigInt(64)]) {
        const error = yield* Effect.flip(run((relayer) => relayer.sign({ ...options, fees: { computeUnitPrice } })))
        expect(error).toMatchObject({
          _tag: "SolanaSignerError",
          cause: new Error(`computeUnitPrice ${computeUnitPrice} is not a u64`)
        })
      }
      expect(state.calls).toStrictEqual([])
      // the bounds themselves are valid
      const bounds = { computeUnitLimit: 1_400_000, fees: { computeUnitPrice: BigInt(2) ** BigInt(64) - BigInt(1) } }
      const { instructions } = decode((yield* run((relayer) => relayer.sign({ ...options, ...bounds }))).signed)
      expect(instructions[0]?.data).toStrictEqual([2, ...u32(1_400_000)])
      expect(instructions[1]?.data).toStrictEqual([3, ...u64(bounds.fees.computeUnitPrice)])
      expect(
        decode((yield* run((relayer) => relayer.sign({ ...options, computeUnitLimit: 0 }))).signed).instructions[0]
          ?.data
      )
        .toStrictEqual([2, ...u32(0)])
      // a fee strategy giving an invalid value fails the same way, and a multiplier below 1 fails the layer
      const strategy = setup({}, { fees: () => ({ computeUnitPrice: BigInt(-1) }) })
      const { fees: _, ...withoutFees } = options
      expect(yield* Effect.flip(strategy.run((relayer) => relayer.sign(withoutFees)))).toMatchObject({
        _tag: "SolanaSignerError"
      })
      const multiplier = setup({}, { computeUnitMultiplier: Number.NaN })
      const { computeUnitLimit: __, ...withoutLimit } = options
      expect(yield* Effect.flip(multiplier.run((relayer) => relayer.sign(withoutLimit)))).toMatchObject({
        _tag: "ConfigError"
      })
    }))

  it.effect("layerConfig reads the confirmations and the multiplier from Config", () =>
    Effect.gen(function*() {
      const { signer } = yield* signerOf(1)
      const sent = yield* Effect.gen(function*() {
        const relayer = yield* SolanaRelayer.SolanaRelayer
        return yield* relayer.sign({ signer, instructions: [transfer(signer.address, TO)] })
      }).pipe(
        Effect.provide(
          SolanaRelayer.layerConfig({ computeUnitMultiplier: Config.succeed(3) }).pipe(Layer.provide(setup().rpc))
        )
      )
      expect(decode(sent.signed).instructions[0]?.data).toStrictEqual([2, ...u32(3000)])
    }))

  it.effect("collects one signature per signer account, the signer's first", () => {
    const { run } = setup()
    return run((relayer) =>
      Effect.gen(function*() {
        const payer = yield* signerOf(1)
        const owner = yield* signerOf(2)
        const instructions = [transfer(owner.signer.address, TO)] as const
        const sent = yield* relayer.sign({ signer: payer.signer, cosigners: [owner.signer], instructions, ...explicit })
        const { messageBytes, signatures } = decode(sent.signed)
        expect(signatures).toStrictEqual([
          [payer.signer.address, yield* Effect.promise(() => signBytes(payer.keyPair.privateKey, messageBytes))],
          [owner.signer.address, yield* Effect.promise(() => signBytes(owner.keyPair.privateKey, messageBytes))]
        ])
        expect(sent.hash).toBe(getBase58Decoder().decode(signatures[0]?.[1] ?? new Uint8Array()))

        const missing = yield* Effect.flip(relayer.sign({ signer: payer.signer, instructions, ...explicit }))
        expect(missing).toMatchObject({
          _tag: "SolanaSignerError",
          cause: new Error(`no signer for ${owner.signer.address}`)
        })
        const short = { ...owner.signer, signTransactionMessage: () => Effect.succeed(new Uint8Array(63)) }
        const malformed = yield* Effect.flip(
          relayer.sign({ signer: payer.signer, cosigners: [short], instructions, ...explicit })
        )
        expect(malformed._tag).toBe("SolanaSignerError")
        const invalid = yield* Effect.flip(relayer.sign({
          signer: payer.signer,
          cosigners: [owner.signer],
          instructions,
          ...explicit,
          blockhash: { blockhash: "not a blockhash", lastValidBlockHeight: BigInt(1) }
        }))
        expect(invalid._tag).toBe("SolanaSignerError")
      })
    )
  })

  it.effect("broadcasts with a preflight at confirmed and returns the node's hash", () => {
    const { run, state } = setup()
    return run((relayer) => relayer.broadcast({ signed: WIRE })).pipe(Effect.map((hash) => {
      expect(hash).toBe(HASH)
      expect(state.calls).toStrictEqual([["sendTransaction", {
        transaction: WIRE,
        preflightCommitment: "confirmed"
      }]])
    }))
  })

  it.effect("counts broadcasts by network and outcome", () =>
    Effect.gen(function*() {
      const lines = yield* Metrics.recorded(Effect.gen(function*() {
        yield* setup().run((relayer) => relayer.broadcast({ signed: WIRE }))
        yield* Effect.flip(
          setup({ send: Effect.fail(refusal(-32003)) }).run((relayer) => relayer.broadcast({ signed: WIRE }))
        )
      }))
      expect(lines).toStrictEqual([
        "relayer_broadcasts_total network=Solana outcome=Rejected 1",
        "relayer_broadcasts_total network=Solana outcome=success 1"
      ])
    }))

  it.effect("leaves a refusal that is not a preflight failure as it is", () => {
    const refused = refusal(-32003)
    const { run, state } = setup({ send: Effect.fail(refused) })
    return Effect.flip(run((relayer) => relayer.broadcast({ signed: WIRE }))).pipe(Effect.map((error) => {
      expect(error).toBe(refused)
      expect(state.calls.map(([name]) => name)).toStrictEqual(["sendTransaction"])
    }))
  })

  it.effect("maps a preflight failure to its reason by simulating the transaction again", () =>
    Effect.gen(function*() {
      const { signer } = yield* signerOf(1)
      const sign = (relayer: SolanaRelayer.SolanaRelayer["Service"]) =>
        relayer.sign({ signer, instructions: [transfer(signer.address, TO)], ...explicit })
      const refuse = (simulation: Partial<SolanaRpc.SolanaSimulation>, known = false) => {
        const { run, state } = setup({ send: Effect.fail(preflight), simulation, known })
        return run((relayer) =>
          Effect.gen(function*() {
            const sent = yield* sign(relayer)
            const result = yield* Effect.result(relayer.broadcast(sent))
            expect(state.calls.slice(0, 2)).toStrictEqual([
              ["sendTransaction", { transaction: sent.signed, preflightCommitment: "confirmed" }],
              ["simulateTransaction", { transaction: sent.signed, commitment: "confirmed", sigVerify: true }]
            ])
            return { sent, result, extra: state.calls.slice(2) }
          })
        )
      }
      // the node has already processed these bytes
      const known = yield* refuse({ err: "AlreadyProcessed" })
      expect(known.result).toMatchObject({ _tag: "Success", success: known.sent.hash })
      const reasons = [
        ["BlockhashNotFound", { _tag: "BlockhashNotFound" }],
        ["InsufficientFundsForFee", { _tag: "InsufficientFunds" }],
        ["AccountNotFound", { _tag: "InsufficientFunds" }],
        ["AccountInUse", { _tag: "SimulationFailed", error: "AccountInUse", logs: [] }]
      ] as const
      for (const [err, reason] of reasons) {
        const { extra, result, sent } = yield* refuse({ err })
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "SolanaBroadcastError", reason, cause: preflight }
        })
        // only an unknown blockhash leaves a doubt, which the status of the transaction settles
        expect(extra).toStrictEqual(
          err === "BlockhashNotFound"
            ? [["getSignatureStatuses", { signatures: [sent.hash], searchTransactionHistory: true }]]
            : []
        )
      }
      // the transaction landed, then its blockhash expired: the node checks the blockhash first
      const landed = yield* refuse({ err: "BlockhashNotFound" }, true)
      expect(landed.result).toMatchObject({ _tag: "Success", success: landed.sent.hash })
      const failed = yield* refuse({ err: { InstructionError: [2, { Custom: 1 }] }, logs: ["log"] })
      expect(failed.result).toMatchObject({
        _tag: "Failure",
        failure: {
          reason: { _tag: "SimulationFailed", error: { InstructionError: [2, { Custom: 1 }] }, logs: ["log"] }
        }
      })
      // the second simulation passes: the refusal is all that is known
      const passing = yield* refuse({ err: null })
      expect(passing.result).toMatchObject({ _tag: "Failure", failure: preflight })
    }))
})
