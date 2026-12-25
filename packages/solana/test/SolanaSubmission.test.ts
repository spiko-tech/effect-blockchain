import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import { SolanaAddress, SYSTEM_PROGRAM_ADDRESS } from "@effect-blockchain/solana/SolanaAddress"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import { type SolanaSigner, SolanaSignerError } from "@effect-blockchain/solana/SolanaSigner"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import { SolanaWireTransaction } from "@effect-blockchain/solana/SolanaWireTransaction"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

const PAYER = SolanaAddress.make("4fYNw3dojWmQ4dXtSGE9epjRGy9pFSx62YypT7avPYvA")
const COSIGNER = SolanaAddress.make("7XSY3MrYnK8vq693Rju17bbPkCN3Z7KvvfvJx4kdrsSY")
const HASH_1 = SolanaTransactionHash.make(
  "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW"
)
const HASH_2 = SolanaTransactionHash.make(
  "4UfDuX7WXYZdgnWkLhKnga5PsaFdMNQdi5SBPYB4RY5UBbQDN3kQz3VEABDaGbNkYPhGMaFKaLwUMcnMnEHG77v"
)
const HASH_3 = SolanaTransactionHash.make(
  "2nBhEBYYvfaAe16UMNqRHre4YNSskvuYgx3M6E4JP1oDYvZEJHvoPzyUidNgNX5r9sTyN1J9UxtbCXy2rqYcuyuv"
)
const WIRE = SolanaWireTransaction.make("AQID")
const ERR: SolanaRpc.SolanaTransactionError = { InstructionError: [2, { Custom: 1 }] }

// the relayer is mocked: no signer is ever asked for a signature
const signerOf = (address: SolanaAddress): SolanaSigner => ({
  address,
  signTransactionMessage: () => Effect.die("unused")
})
const signer = signerOf(PAYER)
const cosigner = signerOf(COSIGNER)

const payload: SolanaSubmission.SolanaPayload = {
  instructions: [
    {
      programAddress: SYSTEM_PROGRAM_ADDRESS,
      accounts: [{ address: PAYER, signer: true, writable: true }, { address: COSIGNER, writable: true }],
      data: Uint8Array.from([2, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0])
    },
    { programAddress: SYSTEM_PROGRAM_ADDRESS }
  ]
}

const prepared: SolanaSubmission.SolanaPrepared = { fees: { computeUnitPrice: BigInt(100) }, computeUnitLimit: 450 }

const attempt = (
  hash: SolanaTransactionHash,
  lastValidBlockHeight: number,
  blockhashSlot: number,
  computeUnitPrice: number = 100
): SolanaSubmission.SolanaAttempt => ({
  hash,
  signed: WIRE,
  lastValidBlockHeight: BigInt(lastValidBlockHeight),
  blockhashSlot: BigInt(blockhashSlot),
  computeUnitPrice: BigInt(computeUnitPrice)
})

const first = attempt(HASH_1, 250, 80)
const second = attempt(HASH_2, 420, 260, 125)

const expired = { _tag: "Expired" } as const
const notFound = { _tag: "NotFound" } as const
const included = { _tag: "Included", block: BigInt(300) } as const
const confirmed = { _tag: "Confirmed", block: BigInt(300) } as const
const failed = { _tag: "Failed", block: BigInt(300), reason: ERR } as const

const rpcError = new SolanaRpc.SolanaRpcError({
  reason: new JsonRpc.Unavailable({ status: 503 }),
  method: "getSignatureStatuses",
  endpoint: "main",
  code: 503,
  cause: new Error("unavailable")
})
const simulationError = new SolanaRelayer.SolanaSimulationError({
  reason: new SolanaRelayer.SimulationFailed({ error: ERR, logs: ["Program log: no"] }),
  cause: new Error("simulateTransaction answered an error")
})
const signerError = new SolanaSignerError({ cause: new Error("no signer for an account") })
const broadcastError = (reason: SolanaRelayer.SolanaBroadcastReason) =>
  new SolanaRelayer.SolanaBroadcastError({ reason, cause: new Error("preflight failed") })
const notExpired = (status: SolanaSubmission.SolanaAttemptNotExpired["status"]) =>
  new SolanaSubmission.SolanaAttemptNotExpired({ hash: HASH_1, status })

type Relayer = SolanaRelayer.SolanaRelayer["Service"]

interface Script {
  // the status the relayer answers per hash, `NotFound` for a hash left out
  readonly statuses?: { readonly [hash: string]: SolanaRelayer.SolanaTransactionStatus } | undefined
  readonly estimateFees?: Relayer["estimateFees"] | undefined
  readonly sign?: Relayer["sign"] | undefined
  readonly broadcast?: Relayer["broadcast"] | undefined
  readonly fetchTransactionStatus?: Relayer["fetchTransactionStatus"] | undefined
}

// a fake relayer that records each call with its options
const setup = (script: Script = {}, options: { readonly cosigners?: ReadonlyArray<SolanaSigner> } = {}) => {
  const calls: Array<readonly [method: string, options: unknown]> = []
  const record = <Options, A, E>(method: string, f: (options: Options) => Effect.Effect<A, E>) => (options: Options) =>
    Effect.suspend(() => {
      calls.push([method, options])
      return f(options)
    })
  const relayer = Layer.succeed(
    SolanaRelayer.SolanaRelayer,
    SolanaRelayer.SolanaRelayer.of({
      estimateFees: record("estimateFees", script.estimateFees ?? (() => Effect.succeed(prepared))),
      sign: record(
        "sign",
        script.sign ?? (() =>
          Effect.succeed({
            hash: HASH_3,
            signed: WIRE,
            lastValidBlockHeight: BigInt(900),
            blockhashSlot: BigInt(700)
          }))
      ),
      broadcast: record("broadcast", script.broadcast ?? (() => Effect.succeed(HASH_1))),
      fetchTransactionStatus: record(
        "fetchTransactionStatus",
        script.fetchTransactionStatus ?? (({ hash }) => Effect.succeed(script.statuses?.[hash] ?? notFound))
      ),
      awaitConfirmation: () => Effect.die("unused")
    })
  )
  const submission = SolanaSubmission.make({ signer, ...options })
  const run = <A, E>(effect: Effect.Effect<A, E, SolanaRelayer.SolanaRelayer>) => Effect.provide(effect, relayer)
  return { calls, submission, run, methods: () => calls.map(([method]) => method) }
}

const statusReads = (attempts: ReadonlyArray<SolanaSubmission.SolanaAttempt>) =>
  attempts.map(({ blockhashSlot, hash, lastValidBlockHeight }) => [
    "fetchTransactionStatus",
    { hash, lastValidBlockHeight, blockhashSlot }
  ])

const observe = (
  statuses: NonNullable<Script["statuses"]>,
  attempts: readonly [SolanaSubmission.SolanaAttempt, ...Array<SolanaSubmission.SolanaAttempt>] = [first, second]
) => {
  const { run, submission } = setup({ statuses })
  return run(submission.observe({ payload, attempts, sequence: undefined }))
}

const policy = (options: Submission.PolicyOptions = {}) => Submission.makePolicy(options)

const roundTrip = <A>(schema: Schema.Codec<A, unknown>, value: A): A => {
  const codec = Schema.toCodecJson(schema)
  return Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(value))))
}

describe("SolanaSubmission", () => {
  describe("prepare", () => {
    it.effect("estimates the fees from the address of the signer", () =>
      Effect.gen(function*() {
        const { calls, run, submission } = setup()
        expect(yield* run(submission.prepare(payload))).toStrictEqual(prepared)
        expect(calls).toStrictEqual([["estimateFees", { address: PAYER, instructions: payload.instructions }]])
      }))

    it.effect("fails before the simulation when an instruction needs a signer that was not given", () =>
      Effect.gen(function*() {
        const needsCosigner: SolanaSubmission.SolanaPayload = {
          instructions: [{ programAddress: SYSTEM_PROGRAM_ADDRESS, accounts: [{ address: COSIGNER, signer: true }] }]
        }
        const without = setup()
        const error = yield* Effect.flip(without.run(without.submission.prepare(needsCosigner)))
        expect(error._tag).toBe("SolanaSignerError")
        expect(SolanaSubmission.isFinal(error, "prepare")).toBe(true)
        expect(without.calls).toStrictEqual([])
        const withCosigner = setup({}, { cosigners: [cosigner] })
        expect(yield* withCosigner.run(withCosigner.submission.prepare(needsCosigner))).toStrictEqual(prepared)
      }))

    it.effect("fails with the simulation error of instructions that would fail", () =>
      Effect.gen(function*() {
        const { run, submission } = setup({ estimateFees: () => Effect.fail(simulationError) })
        expect(yield* Effect.flip(run(submission.prepare(payload)))).toBe(simulationError)
      }))
  })

  it("has a None lane and no fill", () => {
    const { submission } = setup()
    expect(submission.lane(payload)).toStrictEqual({ _tag: "None" })
    expect(submission.fill).toBeUndefined()
  })

  describe("sign", () => {
    it.effect("signs the first attempt with the prepared values, and reads no status", () =>
      Effect.gen(function*() {
        const { calls, run, submission } = setup({}, { cosigners: [cosigner] })
        const signed = yield* run(submission.sign({ payload, prepared, sequence: undefined, previous: [] }))
        expect(signed).toStrictEqual({
          hash: HASH_3,
          signed: WIRE,
          lastValidBlockHeight: BigInt(900),
          blockhashSlot: BigInt(700),
          computeUnitPrice: BigInt(100)
        })
        // no `blockhash`: the relayer reads the latest one, its only request
        expect(calls).toStrictEqual([["sign", {
          signer,
          cosigners: [cosigner],
          instructions: payload.instructions,
          computeUnitLimit: 450,
          fees: { computeUnitPrice: BigInt(100) }
        }]])
      }))

    it.effect("signs again once every previous attempt is Expired, at the highest price offered so far", () =>
      Effect.gen(function*() {
        const { calls, run, submission } = setup({ statuses: { [HASH_1]: expired, [HASH_2]: expired } })
        const signed = yield* run(
          submission.sign({ payload, prepared, sequence: undefined, previous: [first, second] })
        )
        expect(signed.computeUnitPrice).toBe(BigInt(125))
        // each attempt is read with its own expiry and blockhash slot
        expect(calls.slice(0, 2)).toStrictEqual(statusReads([first, second]))
        expect(calls[2]).toMatchObject(["sign", { computeUnitLimit: 450, fees: { computeUnitPrice: BigInt(125) } }])
      }))

    it.effect("never signs under the prepared price", () =>
      Effect.gen(function*() {
        const { run, submission } = setup({ statuses: { [HASH_1]: expired } })
        const cheap = attempt(HASH_1, 250, 80, 10)
        const signed = yield* run(submission.sign({ payload, prepared, sequence: undefined, previous: [cheap] }))
        expect(signed.computeUnitPrice).toBe(BigInt(100))
      }))

    it.effect.each(
      [
        ["NotFound", notFound],
        ["Included", included],
        ["Confirmed", confirmed],
        ["Failed", failed],
        ["Pending", { _tag: "Pending" }]
      ] as const
    )("signs nothing while a previous attempt is %s", ([tag, status]) =>
      Effect.gen(function*() {
        const { methods, run, submission } = setup({ statuses: { [HASH_1]: expired, [HASH_2]: status } })
        const error = yield* Effect.flip(
          run(submission.sign({ payload, prepared, sequence: undefined, previous: [first, second] }))
        )
        expect(error).toStrictEqual(new SolanaSubmission.SolanaAttemptNotExpired({ hash: HASH_2, status: tag }))
        expect(methods()).not.toContain("sign")
      }))

    it.effect("signs nothing when the status of a previous attempt cannot be read", () =>
      Effect.gen(function*() {
        const { methods, run, submission } = setup({ fetchTransactionStatus: () => Effect.fail(rpcError) })
        const error = yield* Effect.flip(
          run(submission.sign({ payload, prepared, sequence: undefined, previous: [first] }))
        )
        expect(error).toBe(rpcError)
        expect(methods()).not.toContain("sign")
      }))

    it.effect.each([[420], [300]] as const)(
      "signs nothing with a blockhash expiring at %s, no later than a previous attempt",
      ([lastValidBlockHeight]) =>
        Effect.gen(function*() {
          const { run, submission } = setup({
            statuses: { [HASH_1]: expired, [HASH_2]: expired },
            sign: () =>
              Effect.succeed({
                hash: HASH_3,
                signed: WIRE,
                lastValidBlockHeight: BigInt(lastValidBlockHeight),
                blockhashSlot: BigInt(700)
              })
          })
          const error = yield* Effect.flip(
            run(submission.sign({ payload, prepared, sequence: undefined, previous: [first, second] }))
          )
          expect(error).toStrictEqual(
            new SolanaSubmission.SolanaStaleBlockhash({
              lastValidBlockHeight: BigInt(lastValidBlockHeight),
              previous: BigInt(420)
            })
          )
          expect(SolanaSubmission.isFinal(error, "sign")).toBe(false)
        })
    )

    it.effect("fails with the error of the relayer", () =>
      Effect.gen(function*() {
        const { run, submission } = setup({ sign: () => Effect.fail(signerError) })
        expect(
          yield* Effect.flip(run(submission.sign({ payload, prepared, sequence: undefined, previous: [] })))
        ).toBe(signerError)
      }))

    it.effect("dies when the relayer answers no blockhash slot, which the expiry proof needs", () =>
      Effect.gen(function*() {
        const { run, submission } = setup({
          sign: () => Effect.succeed({ hash: HASH_3, signed: WIRE, lastValidBlockHeight: BigInt(900) })
        })
        const exit = yield* Effect.exit(
          run(submission.sign({ payload, prepared, sequence: undefined, previous: [] }))
        )
        expect(Exit.hasDies(exit)).toBe(true)
      }))
  })

  describe("broadcast", () => {
    it.effect("sends the signed bytes and answers nothing", () =>
      Effect.gen(function*() {
        const { calls, run, submission } = setup()
        expect(yield* run(submission.broadcast(first))).toBeUndefined()
        expect(calls).toStrictEqual([["broadcast", { signed: WIRE }]])
      }))

    it.effect("fails with the refusal of the node", () =>
      Effect.gen(function*() {
        const refusal = broadcastError(new SolanaRelayer.InsufficientFunds())
        const { run, submission } = setup({ broadcast: () => Effect.fail(refusal) })
        expect(yield* Effect.flip(run(submission.broadcast(first)))).toBe(refusal)
      }))
  })

  describe("observe", () => {
    it.effect("reads every attempt with its own expiry and blockhash slot", () =>
      Effect.gen(function*() {
        const { calls, run, submission } = setup()
        expect(
          yield* run(submission.observe({ payload, attempts: [first, second], sequence: undefined }))
        ).toStrictEqual(notFound)
        expect(calls).toStrictEqual(statusReads([first, second]))
      }))

    it.effect("is NotFound while the node knows no attempt and one can still land", () =>
      Effect.gen(function*() {
        expect(yield* observe({})).toStrictEqual(notFound)
        expect(yield* observe({ [HASH_1]: expired })).toStrictEqual(notFound)
        expect(yield* observe({ [HASH_2]: expired })).toStrictEqual(notFound)
      }))

    it.effect("is Expired only when every attempt is", () =>
      Effect.gen(function*() {
        expect(yield* observe({ [HASH_1]: expired, [HASH_2]: expired })).toStrictEqual(expired)
        expect(yield* observe({ [HASH_1]: expired }, [first])).toStrictEqual(expired)
      }))

    it.effect("names the attempt that is in a block, an older one included", () =>
      Effect.gen(function*() {
        expect(yield* observe({ [HASH_2]: included })).toStrictEqual({ ...included, hash: HASH_2 })
        expect(yield* observe({ [HASH_1]: expired, [HASH_2]: confirmed })).toStrictEqual({
          ...confirmed,
          hash: HASH_2
        })
        // the first attempt landed after the second was signed
        expect(yield* observe({ [HASH_1]: confirmed, [HASH_2]: expired })).toStrictEqual({
          ...confirmed,
          hash: HASH_1
        })
        expect(yield* observe({ [HASH_1]: failed })).toStrictEqual({ ...failed, hash: HASH_1 })
        // a finalized attempt comes before one a fork can still drop
        expect(yield* observe({ [HASH_1]: included, [HASH_2]: confirmed })).toStrictEqual({
          ...confirmed,
          hash: HASH_2
        })
      }))

    it.effect("reads the attempt last seen in a block with the slot of that block", () =>
      Effect.gen(function*() {
        const { calls, run, submission } = setup()
        const last = { ...included, hash: HASH_2 }
        yield* run(submission.observe({ payload, attempts: [first, second], sequence: undefined, last }))
        const [firstRead] = statusReads([first])
        expect(calls).toStrictEqual([firstRead, ["fetchTransactionStatus", {
          hash: HASH_2,
          lastValidBlockHeight: second.lastValidBlockHeight,
          blockhashSlot: second.blockhashSlot,
          includedAt: included.block
        }]])
        // an observation that names no block gives no slot
        calls.length = 0
        yield* run(submission.observe({ payload, attempts: [first, second], sequence: undefined, last: notFound }))
        expect(calls).toStrictEqual(statusReads([first, second]))
      }))

    it.effect("fails when a status cannot be read", () =>
      Effect.gen(function*() {
        const { run, submission } = setup({ fetchTransactionStatus: () => Effect.fail(rpcError) })
        expect(
          yield* Effect.flip(run(submission.observe({ payload, attempts: [first], sequence: undefined })))
        ).toBe(rpcError)
      }))
  })

  describe("replace", () => {
    const replace = (
      statuses: NonNullable<Script["statuses"]>,
      options: Submission.PolicyOptions = {},
      attempts: readonly [SolanaSubmission.SolanaAttempt, ...Array<SolanaSubmission.SolanaAttempt>] = [first, second]
    ) =>
      Effect.gen(function*() {
        const test = setup({ statuses })
        const result = yield* Effect.result(
          test.run(test.submission.replace({ payload, prepared, attempts, policy: yield* policy(options) }))
        )
        return { result, ...test }
      })
    const everyExpired = { [HASH_1]: expired, [HASH_2]: expired }

    it.effect.each(
      [
        ["NotFound", notFound],
        ["Included", included],
        ["Confirmed", confirmed],
        ["Failed", failed]
      ] as const
    )("fails with NotReplaceableYet while an attempt is %s", ([_, status]) =>
      Effect.gen(function*() {
        const { calls, methods, result } = yield* replace({ [HASH_1]: status, [HASH_2]: expired })
        expect(result).toStrictEqual(
          Effect.runSync(
            Effect.result(Effect.fail(new Submission.Unreplaceable({ reason: new Submission.NotReplaceableYet() })))
          )
        )
        expect(calls).toStrictEqual(statusReads([first, second]))
        expect(methods()).not.toContain("sign")
      }))

    it.effect("is not replaceable yet even when the fee cap is reached", () =>
      Effect.gen(function*() {
        const { result } = yield* replace({ [HASH_1]: expired }, { feeCap: BigInt(1) })
        expect(result).toMatchObject({ failure: { reason: { _tag: "NotReplaceableYet" } } })
      }))

    it.effect("signs with a new blockhash and the price of the last attempt times the multiplier", () =>
      Effect.gen(function*() {
        const { calls, result } = yield* replace(everyExpired)
        expect(result).toMatchObject({
          success: {
            hash: HASH_3,
            lastValidBlockHeight: BigInt(900),
            blockhashSlot: BigInt(700),
            // 125 * 1.25, rounded up
            computeUnitPrice: BigInt(157)
          }
        })
        expect(calls[2]).toStrictEqual(["sign", {
          signer,
          cosigners: undefined,
          instructions: payload.instructions,
          computeUnitLimit: 450,
          fees: { computeUnitPrice: BigInt(157) }
        }])
      }))

    it.effect("raises the price by at least 1 micro-lamport", () =>
      Effect.gen(function*() {
        const { result } = yield* replace(everyExpired, { feeMultiplier: 1 })
        expect(result).toMatchObject({ success: { computeUnitPrice: BigInt(126) } })
        const free = yield* replace({ [HASH_1]: expired }, {}, [attempt(HASH_1, 250, 80, 0)])
        expect(free.result).toMatchObject({ success: { computeUnitPrice: BigInt(1) } })
      }))

    it.effect("compares the price per compute unit with the fee cap", () =>
      Effect.gen(function*() {
        const at = yield* replace(everyExpired, { feeCap: BigInt(157) })
        expect(at.result).toMatchObject({ success: { computeUnitPrice: BigInt(157) } })
        const above = yield* replace(everyExpired, { feeCap: BigInt(156) })
        expect(above.result).toMatchObject({ failure: { reason: { _tag: "FeeCapReached" } } })
        expect(above.methods()).not.toContain("sign")
      }))
  })

  it.effect("replace signs nothing with a blockhash expiring no later than a previous attempt", () =>
    Effect.gen(function*() {
      const { run, submission } = setup({
        statuses: { [HASH_1]: expired, [HASH_2]: expired },
        sign: () =>
          Effect.succeed({ hash: HASH_3, signed: WIRE, lastValidBlockHeight: BigInt(420), blockhashSlot: BigInt(700) })
      })
      const error = yield* Effect.flip(
        run(submission.replace({ payload, prepared, attempts: [first, second], policy: yield* policy() }))
      )
      expect(error).toStrictEqual(
        new SolanaSubmission.SolanaStaleBlockhash({ lastValidBlockHeight: BigInt(420), previous: BigInt(420) })
      )
    }))

  it.effect("replace reaches the fee cap at the highest price a transaction can carry", () =>
    Effect.gen(function*() {
      const max = (BigInt(1) << BigInt(64)) - BigInt(1)
      const priced = (price: bigint) => ({ ...first, computeUnitPrice: price })
      const statuses = { [HASH_1]: expired }
      const above = setup({ statuses })
      const error = yield* Effect.flip(
        above.run(above.submission.replace({ payload, prepared, attempts: [priced(max)], policy: yield* policy() }))
      )
      expect(error).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "FeeCapReached" } })
      expect(above.methods()).not.toContain("sign")
      const at = setup({ statuses })
      const signed = yield* at.run(
        at.submission.replace({
          payload,
          prepared,
          attempts: [priced(max - BigInt(1))],
          policy: yield* policy({ feeMultiplier: 1 })
        })
      )
      expect(signed.computeUnitPrice).toBe(max)
    }))

  it("isFinal accepts only the errors that prove a step can never succeed", () => {
    const steps = ["prepare", "sequence", "sign", "broadcast", "observe"] as const
    const finalSteps = (error: SolanaSubmission.SolanaSubmissionError) =>
      steps.filter((step) => SolanaSubmission.isFinal(error, step))
    expect(finalSteps(simulationError)).toStrictEqual(["prepare"])
    expect(finalSteps(signerError)).toStrictEqual(["prepare"])
    expect(finalSteps(rpcError)).toStrictEqual([])
    expect(finalSteps(broadcastError(new SolanaRelayer.BlockhashNotFound()))).toStrictEqual([])
    expect(finalSteps(broadcastError(new SolanaRelayer.InsufficientFunds()))).toStrictEqual([])
    expect(finalSteps(broadcastError(new SolanaRelayer.SimulationFailed({ error: ERR, logs: [] })))).toStrictEqual([])
    expect(finalSteps(notExpired("Confirmed"))).toStrictEqual(["sign"])
    expect(finalSteps(notExpired("Failed"))).toStrictEqual(["sign"])
    // a fork can still drop the attempt, and an unknown one can still land or expire
    expect(finalSteps(notExpired("Included"))).toStrictEqual([])
    expect(finalSteps(notExpired("NotFound"))).toStrictEqual([])
    expect(finalSteps(notExpired("Pending"))).toStrictEqual([])
    expect(
      finalSteps(new SolanaSubmission.SolanaStaleBlockhash({ lastValidBlockHeight: BigInt(1), previous: BigInt(2) }))
    ).toStrictEqual([])
  })

  describe("schemas", () => {
    const { schemas } = setup().submission

    it("the payload, the prepared values, the attempt and the hash survive a JSON round trip", () => {
      expect(roundTrip(schemas.payload, payload)).toStrictEqual(payload)
      expect(roundTrip(schemas.prepared, prepared)).toStrictEqual(prepared)
      expect(roundTrip(schemas.attempt, second)).toStrictEqual(second)
      expect(roundTrip(schemas.hash, HASH_1)).toBe(HASH_1)
      // a price above 2^53 micro-lamports stays exact
      const high = { ...second, computeUnitPrice: BigInt("18446744073709551615") }
      expect(roundTrip(schemas.attempt, high)).toStrictEqual(high)
    })

    it("the payload schema refuses what is not an instruction", () => {
      const decode = Schema.decodeUnknownExit(Schema.toCodecJson(schemas.payload))
      expect(Exit.isFailure(decode({ instructions: [] }))).toBe(true)
      expect(Exit.isFailure(decode({ instructions: [{ programAddress: "not an address" }] }))).toBe(true)
      expect(
        Exit.isFailure(decode({ instructions: [{ programAddress: SYSTEM_PROGRAM_ADDRESS, data: "not base64!" }] }))
      ).toBe(true)
    })

    it("every failure reason and observation survives a JSON round trip", () => {
      const reasons: ReadonlyArray<SolanaRpc.SolanaTransactionError> = [
        "AccountInUse",
        ERR,
        { InstructionError: [0, "InvalidArgument"] },
        { InstructionError: [1, { BorshIoError: "unexpected length" }] },
        { InsufficientFundsForRent: { account_index: 2 } }
      ]
      for (const reason of reasons) {
        expect(roundTrip(schemas.reason, reason)).toStrictEqual(reason)
        const observation = { _tag: "Failed", hash: HASH_1, block: BigInt(300), reason } as const
        expect(roundTrip(schemas.observation, observation)).toStrictEqual(observation)
      }
      const observations: ReadonlyArray<SolanaSubmission.SolanaObservation> = [
        notFound,
        expired,
        { ...included, hash: HASH_1 },
        { ...confirmed, hash: HASH_2 }
      ]
      for (const observation of observations) {
        expect(roundTrip(schemas.observation, observation)).toStrictEqual(observation)
      }
    })

    it("every error survives a JSON round trip", () => {
      const errors: ReadonlyArray<SolanaSubmission.SolanaSubmissionError> = [
        rpcError,
        simulationError,
        signerError,
        broadcastError(new SolanaRelayer.BlockhashNotFound()),
        broadcastError(new SolanaRelayer.InsufficientFunds()),
        broadcastError(new SolanaRelayer.SimulationFailed({ error: ERR, logs: ["Program log: no"] })),
        notExpired("Included")
      ]
      for (const error of errors) {
        const decoded = roundTrip(schemas.error, error)
        expect(decoded).toBeInstanceOf(error.constructor)
        // the cause comes back as an error with the same message
        const { cause, ...fields } = { cause: undefined, ...error }
        expect(decoded).toMatchObject(fields)
        if (cause !== undefined) expect(decoded).toMatchObject({ cause: { message: (cause as Error).message } })
        expect(SolanaSubmission.isFinal(decoded, "prepare")).toBe(SolanaSubmission.isFinal(error, "prepare"))
        expect(SolanaSubmission.isFinal(decoded, "sign")).toBe(SolanaSubmission.isFinal(error, "sign"))
      }
    })

    it("every outcome of a workflow survives a JSON round trip", () => {
      const outcome = TransactionWorkflow.Outcome(schemas)
      const attempts = [first, second]
      const outcomes: ReadonlyArray<typeof outcome.Type> = [
        { _tag: "Confirmed", hash: HASH_2, block: BigInt(300), attempts },
        { _tag: "Failed", hash: HASH_1, block: BigInt(300), reason: ERR, attempts },
        { _tag: "Cancelled", attempts, sequence: "None", filler: undefined },
        { _tag: "Abandoned", cause: { _tag: "Expired" }, attempts, sequence: "None", filler: undefined },
        {
          _tag: "Abandoned",
          cause: { _tag: "StepFailed", step: "sign", error: notExpired("Confirmed") },
          attempts,
          sequence: "None",
          filler: undefined
        }
      ]
      for (const value of outcomes) expect(roundTrip(outcome, value)).toStrictEqual(value)
      const rejected = roundTrip(outcome, { _tag: "Rejected", error: simulationError })
      expect(rejected).toMatchObject({
        _tag: "Rejected",
        error: { _tag: "SolanaSimulationError", reason: { _tag: "SimulationFailed", error: ERR } }
      })
    })
  })
})
