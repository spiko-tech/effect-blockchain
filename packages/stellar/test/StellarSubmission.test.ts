import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
import * as StellarNetwork from "@effect-blockchain/stellar/StellarNetwork"
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import * as StellarSigner from "@effect-blockchain/stellar/StellarSigner"
import * as StellarSubmission from "@effect-blockchain/stellar/StellarSubmission"
import { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import { Asset, Keypair, Networks, Operation, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk"
import type * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { account } from "./utils/ledgerMeta.ts"

const signerOf = (seed: number) => {
  const keypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed))
  return StellarSigner.fromHashSigner({
    address: StellarAccountAddress.make(keypair.publicKey()),
    signHash: (hash) => Effect.succeed(new Uint8Array(keypair.sign(Buffer.from(hash.slice(2), "hex"))))
  })
}
const signer = signerOf(1)
const channel = signerOf(2)
const cosigner = signerOf(3)
const DESTINATION = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey()

const PAYMENT = StellarXdr.fromOperation(
  Operation.payment({ destination: DESTINATION, asset: Asset.native(), amount: "1" })
)
const INVOCATION = StellarXdr.fromOperation(Operation.invokeContractFunction({
  contract: Asset.native().contractId(Networks.TESTNET),
  function: "decimals",
  args: []
}))
const RESOURCE_FEE = BigInt(5_000)
const soroban = (): StellarRelayer.StellarSorobanFees => ({
  transactionData: new SorobanDataBuilder().setResourceFee(RESOURCE_FEE).build().toXdr("base64"),
  resourceFee: RESOURCE_FEE,
  auth: []
})

const intent = (
  ...operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>
): StellarSubmission.StellarSubmissionIntent => ({ operations })

const LEDGER = BigInt(100)
const SEQUENCE = BigInt(8)

const feeOf = (signed: string) => {
  const transaction = TransactionBuilder.fromXdr(signed, Networks.TESTNET)
  return { fee: BigInt(transaction.fee), bump: "innerTransaction" in transaction }
}

type Status = StellarRelayer.StellarTransactionStatus

interface Node {
  // the sequence number of the account, `undefined` for an account that does not exist
  readonly sequence?: bigint | undefined
  readonly ledger?: bigint | undefined
  readonly fees?: StellarRelayer.StellarFees | undefined
  // the status of each read, by hash: the last one is repeated, and an unknown hash is `NotFound`
  readonly statuses?: Record<string, ReadonlyArray<Status>> | undefined
  readonly fail?: StellarSubmission.StellarSubmissionError | undefined
}

// The relayer of the tests: `sign` and `feeBump` are the real ones, which send no request with the arguments the
// submission gives them, and every read is scripted
const setup = (node: Node, network: StellarNetwork.StellarNetworkInput = "StellarTestnet") => {
  const calls: Array<string> = []
  const reads: Array<{ readonly hash: string; readonly maxLedger: bigint | undefined }> = []
  const given: {
    estimate?: Parameters<StellarRelayer.StellarRelayer["Service"]["estimateFees"]>[0]
    sign?: Parameters<StellarRelayer.StellarRelayer["Service"]["sign"]>[0]
    feeBump?: Parameters<StellarRelayer.StellarRelayer["Service"]["feeBump"]>[0]
    broadcast?: string
  } = {}
  const served = new Map<string, number>()
  const rpc = Layer.succeed(
    StellarRpc.StellarRpc,
    {
      network: StellarNetwork.make(network),
      // the read of `sign` without `maxLedger`
      getLedgerEntries: () =>
        Effect.sync(() => {
          calls.push("getLedgerEntries")
          return {
            entries: [{ xdr: account(signer.address, 7, 7).data.toXdr("base64"), lastModifiedLedger: BigInt(1) }],
            latestLedger: node.ledger ?? LEDGER
          }
        })
    } as unknown as StellarRpc.StellarRpc["Service"]
  )
  const failing = <A>(effect: Effect.Effect<A>) => node.fail === undefined ? effect : Effect.fail(node.fail)
  const relayer = Layer.effect(
    StellarRelayer.StellarRelayer,
    Effect.gen(function*() {
      const real = yield* StellarRelayer.StellarRelayer
      return StellarRelayer.StellarRelayer.of({
        ...real,
        sign: (options) =>
          Effect.suspend(() => {
            calls.push("sign")
            given.sign = options
            return real.sign(options)
          }),
        feeBump: (options) =>
          Effect.suspend(() => {
            calls.push("feeBump")
            given.feeBump = options
            return real.feeBump(options)
          }),
        estimateFees: (options) =>
          failing(Effect.sync(() => {
            calls.push("estimateFees")
            given.estimate = options
            return node.fees ?? { fee: BigInt(100) }
          })) as ReturnType<StellarRelayer.StellarRelayer["Service"]["estimateFees"]>,
        fetchSequence: () =>
          Effect.sync(() => {
            calls.push("fetchSequence")
            return {
              sequence: "sequence" in node ? node.sequence : SEQUENCE - BigInt(1),
              ledger: node.ledger ?? LEDGER
            }
          }),
        broadcast: ({ signed }) =>
          failing(Effect.sync(() => {
            calls.push("broadcast")
            given.broadcast = signed
            return StellarTransactionHash.make("0x" + "00".repeat(32))
          })) as ReturnType<StellarRelayer.StellarRelayer["Service"]["broadcast"]>,
        fetchTransactionStatus: ({ hash, maxLedger }) =>
          Effect.sync((): Status => {
            reads.push({ hash, maxLedger })
            const scripted = node.statuses?.[hash] ?? []
            const index = served.get(hash) ?? 0
            served.set(hash, index + 1)
            return scripted[Math.min(index, scripted.length - 1)] ?? { _tag: "NotFound" }
          })
      })
    })
  ).pipe(Layer.provide(StellarRelayer.layer().pipe(Layer.orDie)))
  return { calls, reads, given, layer: Layer.provideMerge(relayer, rpc) }
}

const submission = StellarSubmission.make({ network: "StellarTestnet", signer })

// signs attempts with the real relayer, outside the node of the test
const signing = setup({}).layer
const signedAt = (
  maxLedger: bigint,
  options: { readonly operations?: number; readonly fees?: StellarRelayer.StellarFees } = {}
) =>
  StellarSubmission.make({ network: "StellarTestnet", signer, validity: Number(maxLedger - LEDGER) }).sign({
    intent: options.fees?.soroban === undefined
      ? { operations: [PAYMENT, ...Array.from({ length: (options.operations ?? 1) - 1 }, () => PAYMENT)] }
      : intent(INVOCATION),
    prepared: { fees: options.fees ?? { fee: BigInt(100) } },
    sequence: SEQUENCE,
    previous: []
  }).pipe(Effect.provide(signing))
const bumpOf = (attempts: Arr.NonEmptyReadonlyArray<StellarSubmission.StellarSubmissionAttempt>) =>
  Effect.flatMap(
    Submission.makePolicy(),
    (policy) =>
      submission.replace({ intent: intent(PAYMENT), prepared: { fees: { fee: BigInt(100) } }, attempts, policy }).pipe(
        Effect.provide(signing)
      )
  )

const policyOf = (options: Submission.PolicyOptions = {}) => Submission.makePolicy(options)

const defectOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "no defect")

describe("StellarSubmission", () => {
  describe("lane", () => {
    it.effect("leases the signer's account at the sequence number after the one it stores", () =>
      Effect.gen(function*() {
        const node = setup({ sequence: BigInt(41) })
        const lane = submission.lane(intent(PAYMENT))
        expect(lane).toMatchObject({ _tag: "Lease", key: `stellar:StellarTestnet:${signer.address}` })
        expect(lane).toMatchObject({ key: StellarSubmission.laneKey("StellarTestnet", signer.address) })
        expect(lane._tag === "Lease" ? yield* lane.floor.pipe(Effect.provide(node.layer)) : undefined).toBe(BigInt(42))
        expect(node.calls).toStrictEqual(["fetchSequence"])
        expect(submission.fill).toBeUndefined()
      }))

    it.effect("leases the channel when there is one, on the network of the options", () =>
      Effect.gen(function*() {
        const custom = { name: "Futurenet", passphrase: "Test SDF Future Network ; October 2022", confirmations: 0 }
        const lane = StellarSubmission.make({ network: custom, signer, channel }).lane(intent(PAYMENT))
        expect(lane).toMatchObject({ _tag: "Lease", key: `stellar:Futurenet:${channel.address}` })
      }))

    it.effect("fails when the account does not exist", () =>
      Effect.gen(function*() {
        const lane = submission.lane(intent(PAYMENT))
        const error = yield* Effect.flip(
          lane._tag === "Lease" ? lane.floor.pipe(Effect.provide(setup({ sequence: undefined }).layer)) : Effect.void
        )
        expect(error).toMatchObject({ _tag: "StellarSignerError" })
        expect(StellarSubmission.isFinal(error as StellarSubmission.StellarSubmissionError, "sequence")).toBe(true)
      }))
  })

  describe("prepare", () => {
    it.effect("estimates the fees for the signer, its channel and its cosigners", () =>
      Effect.gen(function*() {
        const fees = { fee: BigInt(250), soroban: soroban() }
        const node = setup({ fees })
        const all = StellarSubmission.make({ network: "StellarTestnet", signer, channel, cosigners: [cosigner] })
        expect(yield* all.prepare(intent(INVOCATION)).pipe(Effect.provide(node.layer))).toStrictEqual({ fees })
        expect(node.given.estimate).toStrictEqual({
          signer,
          channel,
          cosigners: [cosigner],
          operations: [INVOCATION]
        })
        expect(node.calls).toStrictEqual(["estimateFees"])
      }))

    it.effect("fails with the error of the simulation, which is final", () =>
      Effect.gen(function*() {
        const fail = new StellarRelayer.StellarSimulationError({
          reason: new StellarRelayer.SimulationFailed({ error: "HostError: Error(WasmVm, MissingValue)" }),
          cause: new Error("simulateTransaction answered an error")
        })
        const error = yield* Effect.flip(
          submission.prepare(intent(INVOCATION)).pipe(Effect.provide(setup({ fail }).layer))
        )
        expect(error).toBe(fail)
        expect(StellarSubmission.isFinal(error, "prepare")).toBe(true)
      }))

    it.effect("fails before the estimation with more operations than a transaction holds", () =>
      Effect.gen(function*() {
        const node = setup({})
        const payments = (count: number) => ({
          operations: [PAYMENT, ...Array.from({ length: count - 1 }, () => PAYMENT)] as const
        })
        const error = yield* Effect.flip(submission.prepare(payments(101)).pipe(Effect.provide(node.layer)))
        expect(error._tag).toBe("StellarSignerError")
        expect(StellarSubmission.isFinal(error, "prepare")).toBe(true)
        expect(node.calls).toStrictEqual([])
        yield* submission.prepare(payments(100)).pipe(Effect.provide(node.layer))
        expect(node.calls).toStrictEqual(["estimateFees"])
      }))

    it.effect("dies on a network that is not the one of the provided StellarRpc, and on a validity below 2", () =>
      Effect.gen(function*() {
        const other = StellarSubmission.make({ network: "Stellar", signer })
        expect(yield* defectOf(other.prepare(intent(PAYMENT)).pipe(Effect.provide(setup({}).layer)))).toContain(
          "made for Stellar and the provided StellarRpc serves StellarTestnet"
        )
        const renamed = { ...StellarNetwork.make("StellarTestnet"), passphrase: "another passphrase" }
        expect(
          yield* defectOf(
            StellarSubmission.make({ network: renamed, signer }).prepare(intent(PAYMENT)).pipe(
              Effect.provide(setup({}).layer)
            )
          )
        ).toContain("made for StellarTestnet")
        for (const validity of [0, 1, 1.5, -3]) {
          const invalid = StellarSubmission.make({ network: "StellarTestnet", signer, validity })
          const node = setup({})
          expect(yield* defectOf(invalid.prepare(intent(PAYMENT)).pipe(Effect.provide(node.layer)))).toContain(
            "validity"
          )
          expect(node.calls).toStrictEqual([])
        }
      }))
  })

  describe("sign", () => {
    it.effect("signs at the allocated sequence number with the prepared fees, reading only the latest ledger", () =>
      Effect.gen(function*() {
        const node = setup({ ledger: BigInt(500) })
        const attempt = yield* submission.sign({
          intent: intent(PAYMENT, PAYMENT),
          prepared: { fees: { fee: BigInt(300) } },
          sequence: SEQUENCE,
          previous: []
        }).pipe(Effect.provide(node.layer))
        // the relayer's own read of the latest ledger, for its `validity` of 60
        expect(node.calls).toStrictEqual(["sign", "getLedgerEntries"])
        expect(node.given.sign).toMatchObject({ signer, sequence: SEQUENCE, fees: { fee: BigInt(300) } })
        expect(attempt).toStrictEqual({
          hash: attempt.hash,
          signed: attempt.signed,
          sequence: SEQUENCE,
          maxLedger: BigInt(560),
          // two operations at 300 stroops
          fee: BigInt(600)
        })
        expect(feeOf(attempt.signed)).toStrictEqual({ fee: BigInt(600), bump: false })
        const transaction = TransactionBuilder.fromXdr(attempt.signed, Networks.TESTNET)
        expect("sequence" in transaction ? transaction.sequence : undefined).toBe("8")
        expect(attempt.hash).toBe(`0x${Buffer.from(transaction.hash()).toString("hex")}`)
      }))

    it.effect("counts its own validity from the latest ledger, in one request, and signs through a channel", () =>
      Effect.gen(function*() {
        const node = setup({ ledger: BigInt(500) })
        const short = StellarSubmission.make({
          network: "StellarTestnet",
          signer,
          channel,
          cosigners: [cosigner],
          validity: 3
        })
        const attempt = yield* short.sign({
          intent: intent(PAYMENT),
          prepared: { fees: { fee: BigInt(100) } },
          sequence: SEQUENCE,
          previous: []
        }).pipe(Effect.provide(node.layer))
        expect(node.calls).toStrictEqual(["fetchSequence", "sign"])
        expect(node.given.sign).toMatchObject({ signer, channel, cosigners: [cosigner], maxLedger: BigInt(503) })
        expect(attempt.maxLedger).toBe(BigInt(503))
        const transaction = TransactionBuilder.fromXdr(attempt.signed, Networks.TESTNET)
        expect("source" in transaction ? transaction.source : undefined).toBe(channel.address)
      }))

    it.effect("signs a Soroban invocation from the prepared values, without simulating", () =>
      Effect.gen(function*() {
        const node = setup({})
        const fees = { fee: BigInt(200), soroban: soroban() }
        const attempt = yield* StellarSubmission.make({ network: "StellarTestnet", signer, validity: 10 }).sign({
          intent: intent(INVOCATION),
          prepared: { fees },
          sequence: SEQUENCE,
          previous: []
        }).pipe(Effect.provide(node.layer))
        // the fake node has no `simulateTransaction`: a simulation would be a defect
        expect(node.calls).toStrictEqual(["fetchSequence", "sign"])
        expect(attempt.fee).toBe(BigInt(200) + RESOURCE_FEE)
      }))

    it.effect("signs again after an expiry at the same sequence number, with a later maxLedger", () =>
      Effect.gen(function*() {
        const expired = yield* signedAt(BigInt(103))
        const node = setup({ ledger: BigInt(104) })
        const short = StellarSubmission.make({ network: "StellarTestnet", signer, validity: 3 })
        const again = yield* short.sign({
          intent: intent(PAYMENT),
          prepared: { fees: { fee: BigInt(100) } },
          sequence: SEQUENCE,
          previous: [expired]
        }).pipe(Effect.provide(node.layer))
        expect(again).toMatchObject({ sequence: expired.sequence, maxLedger: BigInt(107), fee: expired.fee })
        expect(again.hash).not.toBe(expired.hash)
        expect(again.inner).toBeUndefined()
      }))

    it.effect.each([[100, 103], [99, 102]] as const)(
      "signs nothing after an expiry when the ledger read is %s, which gives a maxLedger of %s again",
      ([ledger]) =>
        Effect.gen(function*() {
          const expired = yield* signedAt(BigInt(103))
          const node = setup({ ledger: BigInt(ledger) })
          const short = StellarSubmission.make({ network: "StellarTestnet", signer, validity: 3 })
          const error = yield* Effect.flip(
            short.sign({
              intent: intent(PAYMENT),
              prepared: { fees: { fee: BigInt(100) } },
              sequence: SEQUENCE,
              previous: [expired]
            }).pipe(Effect.provide(node.layer))
          )
          expect(error._tag).toBe("StellarSignerError")
          expect(StellarSubmission.isFinal(error, "sign")).toBe(false)
          // no signature was asked for
          expect(node.calls).toStrictEqual(["fetchSequence"])
        })
    )

    it.effect("signs nothing after an expiry when the relayer's own ledger read is behind", () =>
      Effect.gen(function*() {
        // the default validity of the relayer is 60, from the ledger of the fake node
        const expired = yield* signedAt(LEDGER + BigInt(60))
        const node = setup({})
        const error = yield* Effect.flip(
          submission.sign({
            intent: intent(PAYMENT),
            prepared: { fees: { fee: BigInt(100) } },
            sequence: SEQUENCE,
            previous: [expired]
          }).pipe(Effect.provide(node.layer))
        )
        expect(error._tag).toBe("StellarSignerError")
      }))

    it.effect("dies without a sequence number", () =>
      Effect.gen(function*() {
        const node = setup({})
        expect(
          yield* defectOf(
            submission.sign({
              intent: intent(PAYMENT),
              prepared: { fees: { fee: BigInt(100) } },
              sequence: undefined,
              previous: []
            }).pipe(Effect.provide(node.layer))
          )
        ).toContain("needs the sequence number")
        expect(node.calls).toStrictEqual([])
      }))
  })

  describe("broadcast", () => {
    it.effect("sends the signed envelope of the attempt", () =>
      Effect.gen(function*() {
        const attempt = yield* signedAt(BigInt(160))
        const node = setup({})
        expect(yield* submission.broadcast(attempt).pipe(Effect.provide(node.layer))).toBeUndefined()
        expect(node.given.broadcast).toBe(attempt.signed)
        expect(node.calls).toStrictEqual(["broadcast"])
      }))

    it.effect("fails with the refusal of the node", () =>
      Effect.gen(function*() {
        const attempt = yield* signedAt(BigInt(160))
        const fail = new StellarRelayer.StellarBroadcastError({
          reason: new StellarRelayer.TryAgainLater(),
          cause: new Error("sendTransaction answered TRY_AGAIN_LATER")
        })
        expect(yield* Effect.flip(submission.broadcast(attempt).pipe(Effect.provide(setup({ fail }).layer)))).toBe(fail)
      }))
  })

  describe("observe", () => {
    const observe = (
      attempts: Arr.NonEmptyReadonlyArray<StellarSubmission.StellarSubmissionAttempt>,
      node: ReturnType<typeof setup>
    ) => submission.observe({ intent: intent(PAYMENT), attempts, sequence: SEQUENCE }).pipe(Effect.provide(node.layer))

    it.effect("answers the attempt that is in a ledger, without reading the account", () =>
      Effect.gen(function*() {
        const expired = yield* signedAt(BigInt(103))
        const live = yield* signedAt(BigInt(160))
        const reason = { code: "txFailed" as const, operations: ["paymentUnderfunded" as const] }
        for (
          const status of [
            { _tag: "Confirmed", block: BigInt(120) },
            { _tag: "Failed", block: BigInt(120), reason },
            { _tag: "Failed", block: BigInt(120), reason: undefined },
            { _tag: "Included", block: BigInt(120) }
          ] satisfies ReadonlyArray<Status>
        ) {
          const node = setup({ statuses: { [expired.hash]: [{ _tag: "Expired" }], [live.hash]: [status] } })
          expect(yield* observe([expired, live], node)).toStrictEqual({ ...status, hash: live.hash })
          expect(node.calls).toStrictEqual([])
          // each attempt is read with its own expiry
          expect(node.reads).toStrictEqual([
            { hash: live.hash, maxLedger: BigInt(160) },
            { hash: expired.hash, maxLedger: BigInt(103) }
          ])
        }
      }))

    it.effect("names the fee bump when a node finds it and the transaction it carried", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(160))
        const bump = yield* bumpOf([first])
        const landed: Status = { _tag: "Confirmed", block: BigInt(120) }
        const both = setup({ statuses: { [first.hash]: [landed], [bump.hash]: [landed] } })
        expect(yield* observe([first, bump], both)).toStrictEqual({ ...landed, hash: bump.hash })
        // the transaction entered the ledger on its own: the node does not know the fee bump
        const alone = setup({ statuses: { [first.hash]: [landed] } })
        expect(yield* observe([first, bump], alone)).toStrictEqual({ ...landed, hash: first.hash })
      }))

    it.effect("answers NotFound while the sequence number is unused, and Expired once every attempt is", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(103))
        const second = yield* signedAt(BigInt(160))
        const waiting = setup({ statuses: { [first.hash]: [{ _tag: "Expired" }] } })
        expect(yield* observe([first, second], waiting)).toStrictEqual({ _tag: "NotFound" })
        expect(waiting.calls).toStrictEqual(["fetchSequence"])
        expect(waiting.reads).toHaveLength(2)
        const expired = setup({
          statuses: { [first.hash]: [{ _tag: "Expired" }], [second.hash]: [{ _tag: "Expired" }] }
        })
        expect(yield* observe([first, second], expired)).toStrictEqual({ _tag: "Expired" })
        // an account that no longer exists has no sequence number to compare
        const merged = setup({ sequence: undefined })
        expect(yield* observe([first, second], merged)).toStrictEqual({ _tag: "NotFound" })
        expect(merged.reads).toHaveLength(2)
      }))

    it.effect("answers SequenceTaken when every attempt expired and the sequence number is used", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(103))
        const second = yield* signedAt(BigInt(110))
        const node = setup({
          sequence: SEQUENCE,
          ledger: BigInt(130),
          statuses: { [first.hash]: [{ _tag: "Expired" }], [second.hash]: [{ _tag: "Expired" }] }
        })
        expect(yield* observe([first, second], node)).toStrictEqual({ _tag: "SequenceTaken", block: BigInt(130) })
        // an expired attempt is in no ledger: it is not read again
        expect(node.reads).toHaveLength(2)
      }))

    it.effect("answers SequenceTaken once every attempt is unknown at the ledger the sequence number was read at", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(103))
        const second = yield* signedAt(BigInt(160))
        const node = setup({
          // a later transaction of the account moved its sequence number further
          sequence: SEQUENCE + BigInt(2),
          ledger: BigInt(130),
          statuses: {
            [first.hash]: [{ _tag: "Expired" }],
            // unknown at an unknown ledger, then unknown to a node whose latest ledger is above 129
            [second.hash]: [{ _tag: "NotFound" }, { _tag: "Expired" }]
          }
        })
        expect(yield* observe([first, second], node)).toStrictEqual({ _tag: "SequenceTaken", block: BigInt(130) })
        expect(node.reads).toStrictEqual([
          { hash: second.hash, maxLedger: BigInt(160) },
          { hash: first.hash, maxLedger: BigInt(103) },
          // read again after the account: below the ledger of that read, and never above the attempt's own expiry
          { hash: second.hash, maxLedger: BigInt(129) },
          { hash: first.hash, maxLedger: BigInt(103) }
        ])
      }))

    it.effect("answers the attempt that used the sequence number itself between the two reads", () =>
      Effect.gen(function*() {
        const attempt = yield* signedAt(BigInt(160))
        const landed: Status = { _tag: "Confirmed", block: BigInt(129) }
        const node = setup({
          sequence: SEQUENCE,
          ledger: BigInt(130),
          statuses: { [attempt.hash]: [{ _tag: "NotFound" }, landed] }
        })
        expect(yield* observe([attempt], node)).toStrictEqual({ ...landed, hash: attempt.hash })
      }))

    it.effect("stays NotFound when the attempts are read from a node behind the ledger of the sequence number", () =>
      Effect.gen(function*() {
        const attempt = yield* signedAt(BigInt(160))
        const node = setup({ sequence: SEQUENCE, ledger: BigInt(130) })
        expect(yield* observe([attempt], node)).toStrictEqual({ _tag: "NotFound" })
        expect(node.reads).toStrictEqual([
          { hash: attempt.hash, maxLedger: BigInt(160) },
          { hash: attempt.hash, maxLedger: BigInt(129) }
        ])
      }))

    it.effect("never answers SequenceTaken without a sequence number", () =>
      Effect.gen(function*() {
        const attempt = yield* signedAt(BigInt(160))
        const node = setup({ sequence: SEQUENCE })
        const observation = yield* submission.observe({
          intent: intent(PAYMENT),
          attempts: [attempt],
          sequence: undefined
        }).pipe(Effect.provide(node.layer))
        expect(observation).toStrictEqual({ _tag: "NotFound" })
        expect(node.calls).toStrictEqual([])
      }))
  })

  describe("replace", () => {
    const replace = (
      attempts: Arr.NonEmptyReadonlyArray<StellarSubmission.StellarSubmissionAttempt>,
      node: ReturnType<typeof setup>,
      policy: Submission.PolicyOptions = {}
    ) =>
      Effect.flatMap(
        policyOf(policy),
        (policy) =>
          submission.replace({ intent: intent(PAYMENT), prepared: { fees: { fee: BigInt(100) } }, attempts, policy })
            .pipe(Effect.provide(node.layer))
      )

    it.effect("wraps a live attempt in a fee bump of 10 times its fee, whatever the lower multiplier", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(160))
        const node = setup({})
        const bump = yield* replace([first], node, { feeMultiplier: 1.25 })
        expect(node.calls).toStrictEqual(["fetchSequence", "feeBump"])
        expect(node.given.feeBump).toStrictEqual({
          signer,
          signed: first.signed,
          replaces: first.signed,
          fees: { fee: BigInt(1_000) }
        })
        expect(bump).toStrictEqual({
          hash: bump.hash,
          signed: bump.signed,
          sequence: first.sequence,
          maxLedger: first.maxLedger,
          // 1 000 stroops for the payment and 1 000 for the fee bump
          fee: BigInt(2_000),
          inner: first.hash
        })
        expect(feeOf(bump.signed)).toStrictEqual({ fee: BigInt(2_000), bump: true })
      }))

    it.effect("takes the multiplier of the policy when it is above 10", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        const node = setup({})
        const bump = yield* replace([first], node, { feeMultiplier: 25 })
        expect(node.given.feeBump?.fees).toStrictEqual({ fee: BigInt(2_500) })
        // three payments and the fee bump
        expect(bump.fee).toBe(BigInt(10_000))
      }))

    it.effect("replaces a fee bump with a fee bump of the same transaction, 10 times its fee per operation", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        const second = yield* bumpOf([first])
        // 300 stroops over 3 operations, then 10 times that over 4
        expect(second.fee).toBe(BigInt(4_000))
        const node = setup({})
        const third = yield* replace([first, second], node)
        expect(node.given.feeBump).toMatchObject({
          signed: first.signed,
          replaces: second.signed,
          fees: { fee: BigInt(10_000) }
        })
        expect(third).toMatchObject({ fee: BigInt(40_000), inner: first.hash, maxLedger: first.maxLedger })
        expect(feeOf(third.signed)).toStrictEqual({ fee: BigInt(40_000), bump: true })
        // after an expiry, the fee bump wraps the transaction that was signed again
        const again = yield* signedAt(BigInt(260))
        const fourth = yield* replace([first, second, again], setup({}))
        expect(fourth).toMatchObject({ fee: BigInt(2_000), inner: again.hash, maxLedger: BigInt(260) })
      }))

    it.effect("leaves the resource fee of a Soroban invocation out of the multiplication", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(160), { fees: { fee: BigInt(200), soroban: soroban() } })
        expect(first.fee).toBe(BigInt(200) + RESOURCE_FEE)
        const node = setup({})
        const bump = yield* replace([first], node)
        expect(node.given.feeBump?.fees).toStrictEqual({ fee: BigInt(2_000) })
        expect(bump.fee).toBe(BigInt(4_000) + RESOURCE_FEE)
        const next = yield* replace([first, bump], setup({}))
        expect(next.fee).toBe(BigInt(40_000) + RESOURCE_FEE)
      }))

    it.effect("fails with FeeCapReached when the total fee of the fee bump is above the cap, before signing", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(160))
        const capped = setup({})
        expect(yield* Effect.flip(replace([first], capped, { feeCap: BigInt(1_999) }))).toMatchObject({
          _tag: "Unreplaceable",
          reason: { _tag: "FeeCapReached" }
        })
        expect(capped.calls).toStrictEqual(["fetchSequence"])
        expect(yield* replace([first], setup({}), { feeCap: BigInt(2_000) })).toMatchObject({ fee: BigInt(2_000) })
        const invocation = yield* signedAt(BigInt(160), { fees: { fee: BigInt(100), soroban: soroban() } })
        expect(yield* Effect.flip(replace([invocation], setup({}), { feeCap: BigInt(6_999) }))).toMatchObject({
          reason: { _tag: "FeeCapReached" }
        })
        expect(yield* replace([invocation], setup({}), { feeCap: BigInt(7_000) })).toMatchObject({
          fee: BigInt(7_000)
        })
      }))

    it.effect("fails with NotReplaceableYet when no fee bump can land any more", () =>
      Effect.gen(function*() {
        const first = yield* signedAt(BigInt(160))
        const unreplaceable = { _tag: "Unreplaceable", reason: { _tag: "NotReplaceableYet" } }
        // the sequence number is used: an attempt landed, or another transaction took it
        const used = setup({ sequence: SEQUENCE })
        expect(yield* Effect.flip(replace([first], used))).toMatchObject(unreplaceable)
        expect(used.calls).toStrictEqual(["fetchSequence"])
        // `maxLedger` is exclusive: at 159 the next ledger is 160, which the attempt cannot enter
        expect(yield* Effect.flip(replace([first], setup({ ledger: BigInt(160) })))).toMatchObject(unreplaceable)
        expect(yield* Effect.flip(replace([first], setup({ ledger: BigInt(159) })))).toMatchObject(unreplaceable)
        expect(yield* replace([first], setup({ ledger: BigInt(158) }))).toMatchObject({ inner: first.hash })
      }))
  })

  describe("isFinal", () => {
    const rpc = new StellarRpc.StellarRpcError({
      reason: new JsonRpc.Rejected(),
      method: "sendTransaction",
      endpoint: "main",
      cause: new Error("rejected")
    })
    const signerError = new StellarSigner.StellarSignerError({ cause: new Error("the custody API is down") })
    const simulation = new StellarRelayer.StellarSimulationError({
      reason: new StellarRelayer.UnsupportedAuth(),
      cause: new Error("no signer covers the entry")
    })
    const refused = (reason: StellarRelayer.StellarBroadcastReason) =>
      new StellarRelayer.StellarBroadcastError({ reason, cause: new Error("sendTransaction answered ERROR") })
    const steps = ["prepare", "sequence", "sign", "broadcast", "observe"] as const
    const finalAt = (error: StellarSubmission.StellarSubmissionError) =>
      steps.filter((step) => StellarSubmission.isFinal(error, step))

    it("accepts the errors that depend on the intent alone, at the steps they end", () => {
      expect(finalAt(rpc)).toStrictEqual([])
      expect(finalAt(simulation)).toStrictEqual(["prepare", "sign"])
      expect(finalAt(signerError)).toStrictEqual(["prepare", "sequence"])
      for (const code of ["txMalformed", "txMissingOperation"] as const) {
        expect(finalAt(refused(new StellarRelayer.Refused({ code, operations: [] })))).toStrictEqual(["broadcast"])
      }
    })

    it("accepts no refusal that depends on what the answering node knows", () => {
      const codes = StellarRelayer.StellarTransactionResultCode.literals.filter((code) =>
        !["txMalformed", "txMissingOperation"].includes(code)
      )
      expect(codes).toContain("txTooLate")
      // these depend on the limits and on the protocol version of the ledger the node closed last
      expect(codes).toContain("txSorobanInvalid")
      expect(codes).toContain("txNotSupported")
      for (
        const reason of [
          new StellarRelayer.TryAgainLater(),
          new StellarRelayer.InvalidNonce(),
          new StellarRelayer.InsufficientFunds(),
          new StellarRelayer.Refused({ code: undefined, operations: [] }),
          ...codes.map((code) => new StellarRelayer.Refused({ code, operations: [] }))
        ]
      ) {
        expect(finalAt(refused(reason))).toStrictEqual([])
      }
    })
  })

  describe("schemas", () => {
    const roundTrip = <A>(schema: Schema.Codec<A, unknown>, value: A): A => {
      const codec = Schema.toCodecJson(schema)
      return Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(value))))
    }

    it.effect("round-trip every value a workflow stores through JSON", () =>
      Effect.gen(function*() {
        const { schemas } = submission
        const first = yield* signedAt(BigInt(160))
        const bump = yield* bumpOf([first])
        const classic = { fees: { fee: BigInt(100) } }
        const invocation = {
          fees: { fee: BigInt(100), soroban: { ...soroban(), auth: [soroban().transactionData] } }
        }
        expect(roundTrip(schemas.intent, intent(PAYMENT, INVOCATION))).toStrictEqual(intent(PAYMENT, INVOCATION))
        expect(roundTrip(schemas.prepared, classic)).toStrictEqual(classic)
        expect(roundTrip(schemas.prepared, invocation)).toStrictEqual(invocation)
        expect(roundTrip(schemas.attempt, first)).toStrictEqual(first)
        expect(roundTrip(schemas.attempt, bump)).toStrictEqual(bump)
        expect(roundTrip(schemas.hash, first.hash)).toBe(first.hash)
        const reasons: ReadonlyArray<StellarSubmission.StellarSubmissionFailure> = [
          undefined,
          { code: undefined, operations: [] },
          { code: "txFailed", operations: ["paymentSuccess", undefined, "paymentNoDestination"] }
        ]
        for (const reason of reasons) expect(roundTrip(schemas.reason, reason)).toStrictEqual(reason)
        const observations: ReadonlyArray<StellarSubmission.StellarSubmissionObservation> = [
          { _tag: "Pending" },
          { _tag: "NotFound" },
          { _tag: "Expired" },
          { _tag: "Included", hash: bump.hash, block: BigInt(12) },
          { _tag: "Confirmed", hash: bump.hash, block: BigInt(12) },
          { _tag: "SequenceTaken", block: BigInt(12) },
          ...reasons.map((reason) => ({ _tag: "Failed" as const, hash: first.hash, block: BigInt(12), reason }))
        ]
        for (const observation of observations) {
          expect(roundTrip(schemas.observation, observation)).toStrictEqual(observation)
        }
      }))

    it.effect("round-trip every error and every outcome of the workflow through JSON", () =>
      Effect.gen(function*() {
        const { schemas } = submission
        const first = yield* signedAt(BigInt(160))
        const bump = yield* bumpOf([first])
        const errors: ReadonlyArray<StellarSubmission.StellarSubmissionError> = [
          new StellarRpc.StellarRpcError({
            reason: new JsonRpc.Unavailable({ status: 503 }),
            method: "getTransaction",
            endpoint: "main",
            code: 503,
            cause: new Error("unavailable")
          }),
          new StellarSigner.StellarSignerError({ cause: new Error("account G... does not exist") }),
          new StellarRelayer.StellarSimulationError({
            reason: new StellarRelayer.RestoreRequired({ transactionData: "AAAA", minResourceFee: BigInt(12) }),
            cause: new Error("simulateTransaction answered a restorePreamble")
          }),
          new StellarRelayer.StellarBroadcastError({
            reason: new StellarRelayer.Refused({ code: "txFailed", operations: ["paymentUnderfunded", undefined] }),
            cause: new Error("sendTransaction answered ERROR")
          }),
          new StellarRelayer.StellarBroadcastError({
            reason: new StellarRelayer.TryAgainLater(),
            cause: new Error("sendTransaction answered TRY_AGAIN_LATER")
          })
        ]
        for (const error of errors) {
          const decoded = roundTrip(schemas.error, error)
          expect(decoded).toBeInstanceOf(error.constructor)
          expect("reason" in decoded ? decoded.reason : undefined).toStrictEqual(
            "reason" in error ? error.reason : undefined
          )
          expect(String(decoded.cause)).toContain((error.cause as Error).message)
        }
        const [simulation, , , refused] = errors
        const attempts = [first, bump]
        const outcomes: ReadonlyArray<
          TransactionWorkflow.Outcome<
            StellarSubmission.StellarSubmissionAttempt,
            StellarTransactionHash,
            StellarSubmission.StellarSubmissionFailure,
            StellarSubmission.StellarSubmissionError
          >
        > = [
          { _tag: "Confirmed", hash: bump.hash, block: BigInt(12), attempts },
          { _tag: "Failed", hash: first.hash, block: BigInt(12), reason: undefined, attempts },
          {
            _tag: "Failed",
            hash: first.hash,
            block: BigInt(12),
            reason: { code: "txFailed", operations: ["paymentNoDestination"] },
            attempts
          },
          { _tag: "SequenceTaken", block: BigInt(12), attempts },
          { _tag: "Cancelled", attempts, sequence: "Released", filler: undefined },
          { _tag: "Abandoned", cause: { _tag: "Expired" }, attempts, sequence: "Released", filler: undefined }
        ]
        const outcome = TransactionWorkflow.Outcome(schemas)
        for (const each of outcomes) expect(roundTrip(outcome, each)).toStrictEqual(each)
        expect(roundTrip(outcome, { _tag: "Rejected", error: simulation })).toMatchObject({
          _tag: "Rejected",
          error: { _tag: "StellarRpcError", reason: { _tag: "Unavailable", status: 503 }, endpoint: "main" }
        })
        expect(
          roundTrip(outcome, {
            _tag: "Abandoned",
            cause: { _tag: "StepFailed", step: "broadcast", error: refused },
            attempts: [first],
            sequence: "Released",
            filler: undefined
          })
        ).toMatchObject({
          cause: { step: "broadcast", error: { _tag: "StellarBroadcastError", reason: { code: "txFailed" } } },
          attempts: [first]
        })
      }))

    it("refuse an intent whose operations are not XDR, and one without operations", () => {
      const decode = Schema.decodeUnknownSync(submission.schemas.intent)
      expect(() => decode({ operations: [] })).toThrow()
      expect(() => decode({ operations: ["not an operation"] })).toThrow()
      expect(decode({ operations: [PAYMENT] })).toStrictEqual(intent(PAYMENT))
      expect(xdr.Operation.fromXdr(PAYMENT, "base64").body.type).toBe("payment")
    })
  })
})
