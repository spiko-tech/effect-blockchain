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

const payload = (
  ...operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>
): StellarSubmission.StellarSubmissionPayload => ({ operations })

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
  // what a node answers for a transaction, with the ledgers it holds
  readonly transaction?: {
    readonly status: "NOT_FOUND" | "SUCCESS"
    readonly latestLedger: bigint
    readonly oldestLedger: bigint
  } | undefined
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
      // the read that tells whether an attempt left its ledger
      getTransaction: ({ hash }: { readonly hash: string }) =>
        Effect.sync(() => {
          calls.push(`getTransaction ${hash}`)
          return node.transaction ?? { status: "NOT_FOUND", latestLedger: LEDGER, oldestLedger: BigInt(1) }
        }),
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
    payload: options.fees?.soroban === undefined
      ? { operations: [PAYMENT, ...Array.from({ length: (options.operations ?? 1) - 1 }, () => PAYMENT)] }
      : payload(INVOCATION),
    prepared: { fees: options.fees ?? { fee: BigInt(100) } },
    sequence: SEQUENCE,
    previous: []
  }).pipe(Effect.provide(signing))
const bumpOf = (attempts: Arr.NonEmptyReadonlyArray<StellarSubmission.StellarSubmissionAttempt>) =>
  Effect.flatMap(
    Submission.makePolicy(),
    (policy) =>
      submission.replace({ payload: payload(PAYMENT), prepared: { fees: { fee: BigInt(100) } }, attempts, policy })
        .pipe(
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
        const lane = submission.lane(payload(PAYMENT))
        expect(lane).toMatchObject({ _tag: "Lease", key: `stellar:StellarTestnet:${signer.address}` })
        expect(lane).toMatchObject({ key: StellarSubmission.laneKey("StellarTestnet", signer.address) })
        expect(lane._tag === "Lease" ? yield* lane.floor.pipe(Effect.provide(node.layer)) : undefined).toBe(BigInt(42))
        expect(node.calls).toStrictEqual(["fetchSequence"])
        expect(submission.fill).toBeUndefined()
      }))

    it.effect("leases the channel when there is one, on the network of the options", () =>
      Effect.gen(function*() {
        const custom = { name: "Futurenet", passphrase: "Test SDF Future Network ; October 2022", confirmations: 0 }
        const lane = StellarSubmission.make({ network: custom, signer, channel }).lane(payload(PAYMENT))
        expect(lane).toMatchObject({ _tag: "Lease", key: `stellar:Futurenet:${channel.address}` })
      }))

    it.effect("fails when the account does not exist", () =>
      Effect.gen(function*() {
        const lane = submission.lane(payload(PAYMENT))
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
        expect(yield* all.prepare(payload(INVOCATION)).pipe(Effect.provide(node.layer))).toStrictEqual({ fees })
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
          submission.prepare(payload(INVOCATION)).pipe(Effect.provide(setup({ fail }).layer))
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
        expect(yield* defectOf(other.prepare(payload(PAYMENT)).pipe(Effect.provide(setup({}).layer)))).toContain(
          "made for Stellar and the provided StellarRpc serves StellarTestnet"
        )
        const renamed = { ...StellarNetwork.make("StellarTestnet"), passphrase: "another passphrase" }
        expect(
          yield* defectOf(
            StellarSubmission.make({ network: renamed, signer }).prepare(payload(PAYMENT)).pipe(
              Effect.provide(setup({}).layer)
            )
          )
        ).toContain("made for StellarTestnet")
        for (const validity of [0, 1, 1.5, -3]) {
          const invalid = StellarSubmission.make({ network: "StellarTestnet", signer, validity })
          const node = setup({})
          expect(yield* defectOf(invalid.prepare(payload(PAYMENT)).pipe(Effect.provide(node.layer)))).toContain(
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
          payload: payload(PAYMENT, PAYMENT),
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
          payload: payload(PAYMENT),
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
          payload: payload(INVOCATION),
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
          payload: payload(PAYMENT),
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
              payload: payload(PAYMENT),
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
            payload: payload(PAYMENT),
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
              payload: payload(PAYMENT),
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
        // a submission of its own: `replace` reads what a node answered to the broadcasts of its submission
        const refused = StellarSubmission.make({ network: "StellarTestnet", signer })
        expect(yield* Effect.flip(refused.broadcast(attempt).pipe(Effect.provide(setup({ fail }).layer)))).toBe(fail)
      }))
  })

  describe("observe", () => {
    const observe = (
      attempts: Arr.NonEmptyReadonlyArray<StellarSubmission.StellarSubmissionAttempt>,
      node: ReturnType<typeof setup>
    ) =>
      submission.observe({ payload: payload(PAYMENT), attempts, sequence: SEQUENCE }).pipe(Effect.provide(node.layer))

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

    it.effect("is Included again unless a node that holds the ledger of the attempt no longer knows it", () =>
      Effect.gen(function*() {
        const attempt = yield* signedAt(BigInt(160))
        const last = { _tag: "Included" as const, hash: attempt.hash, block: BigInt(120) }
        const after = (transaction: Node["transaction"], statuses: ReadonlyArray<Status> = []) => {
          const node = setup({ transaction, statuses: { [attempt.hash]: statuses } })
          return Effect.map(
            submission.observe({ payload: payload(PAYMENT), attempts: [attempt], sequence: SEQUENCE, last }).pipe(
              Effect.provide(node.layer)
            ),
            (observation) => ({ observation, calls: node.calls })
          )
        }
        const unknown = (latestLedger: number, oldestLedger: number) => ({
          status: "NOT_FOUND" as const,
          latestLedger: BigInt(latestLedger),
          oldestLedger: BigInt(oldestLedger)
        })
        // the node is behind the ledger of the attempt
        const behind = yield* after(unknown(119, 1))
        expect(behind.observation).toStrictEqual(last)
        expect(behind.calls).toStrictEqual(["fetchSequence", `getTransaction ${attempt.hash}`])
        // the node no longer retains that ledger
        expect((yield* after(unknown(500, 121))).observation).toStrictEqual(last)
        // the node knows the transaction: the status came from another node
        expect(
          (yield* after({ status: "SUCCESS", latestLedger: BigInt(130), oldestLedger: BigInt(1) })).observation
        ).toStrictEqual(last)
        // the node holds the ledger and does not know the transaction
        expect((yield* after(unknown(120, 120))).observation).toStrictEqual({ _tag: "NotFound" })
        // an attempt in a ledger is answered without that read
        const moved = yield* after(unknown(119, 1), [{ _tag: "Confirmed", block: BigInt(120) }])
        expect(moved.observation).toStrictEqual({ _tag: "Confirmed", hash: attempt.hash, block: BigInt(120) })
        expect(moved.calls).toStrictEqual([])
      }))

    it.effect("never answers SequenceTaken without a sequence number", () =>
      Effect.gen(function*() {
        const attempt = yield* signedAt(BigInt(160))
        const node = setup({ sequence: SEQUENCE })
        const observation = yield* submission.observe({
          payload: payload(PAYMENT),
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
          submission.replace({ payload: payload(PAYMENT), prepared: { fees: { fee: BigInt(100) } }, attempts, policy })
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

  // What `replace` offers after the answers of a node to the broadcasts of the same submission value. A first
  // attempt of 3 payments offers 300 stroops, 100 per operation, and its fee bump counts 4 operations.
  describe("replace after the answer of a node", () => {
    const make = () => {
      const own = StellarSubmission.make({ network: "StellarTestnet", signer })
      const taken = (attempt: StellarSubmission.StellarSubmissionAttempt) =>
        own.broadcast(attempt).pipe(Effect.provide(setup({}).layer))
      const refusedWith = (
        attempt: StellarSubmission.StellarSubmissionAttempt,
        fail: StellarSubmission.StellarSubmissionError
      ) => Effect.flip(own.broadcast(attempt).pipe(Effect.provide(setup({ fail }).layer)))
      const replace = (
        attempts: Arr.NonEmptyReadonlyArray<StellarSubmission.StellarSubmissionAttempt>,
        node: ReturnType<typeof setup>,
        policy: Submission.PolicyOptions = {}
      ) =>
        Effect.flatMap(
          policyOf(policy),
          (policy) =>
            own.replace({ payload: payload(PAYMENT), prepared: { fees: { fee: BigInt(100) } }, attempts, policy })
              .pipe(Effect.provide(node.layer))
        )
      return { taken, refusedWith, replace }
    }
    const broadcastError = (reason: StellarRelayer.StellarBroadcastReason) =>
      new StellarRelayer.StellarBroadcastError({ reason, cause: new Error("sendTransaction answered") })
    const later = broadcastError(new StellarRelayer.TryAgainLater())
    const insufficient = (feeCharged?: bigint) =>
      broadcastError(
        new StellarRelayer.Refused({
          code: "txInsufficientFee",
          operations: [],
          ...(feeCharged === undefined ? {} : { feeCharged })
        })
      )
    const unreplaceable = { _tag: "Unreplaceable", reason: { _tag: "NotReplaceableYet" } }

    it.effect("offers the fee the node asked for when it refused the last fee bump with txInsufficientFee", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        // 10 times 100 stroops, for 3 payments and the fee bump
        expect(second.fee).toBe(BigInt(4_000))
        // the validator queues a fee bump of 3 000 stroops per operation, 12 000 in total: it asks for 10 times that
        yield* refusedWith(second, insufficient(BigInt(120_000)))
        const node = setup({})
        const third = yield* replace([first, second], node)
        // the fee bump wraps the transaction and replaces the last attempt a node took: 30 000 stroops for each of 4
        // operations, where 10 times the refused fee bump is 40 000, which the node would refuse again
        expect(node.given.feeBump).toStrictEqual({
          signer,
          signed: first.signed,
          replaces: first.signed,
          fees: { fee: BigInt(30_000) }
        })
        expect(third).toMatchObject({ fee: BigInt(120_000), inner: first.hash, maxLedger: first.maxLedger })
        expect(feeOf(third.signed)).toStrictEqual({ fee: BigInt(120_000), bump: true })
      }))

    it.effect("rounds the fee the node asked for up to a fee per operation", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        yield* refusedWith(second, insufficient(BigInt(120_001)))
        // 120 001 stroops over 4 operations is 30 000.25: 30 001 each
        expect((yield* replace([first, second], setup({}))).fee).toBe(BigInt(120_004))
      }))

    it.effect("takes the multiplier of the policy when it gives more than the node asked for", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        yield* refusedWith(second, insufficient(BigInt(120_000)))
        // 500 times the 100 stroops of the last attempt a node took, above the 30 000 the node asked for
        const node = setup({})
        const third = yield* replace([first, second], node, { feeMultiplier: 500 })
        expect(node.given.feeBump?.fees).toStrictEqual({ fee: BigInt(50_000) })
        expect(third.fee).toBe(BigInt(200_000))
        // and the fee the node asked for when the multiplier gives less
        expect((yield* replace([first, second], setup({}), { feeMultiplier: 200 })).fee).toBe(BigInt(120_000))
      }))

    it.effect("fails with FeeCapReached when the fee the node asked for is above the cap", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        yield* refusedWith(second, insufficient(BigInt(120_000)))
        const capped = setup({})
        expect(yield* Effect.flip(replace([first, second], capped, { feeCap: BigInt(119_999) }))).toMatchObject({
          _tag: "Unreplaceable",
          reason: { _tag: "FeeCapReached" }
        })
        expect(capped.calls).toStrictEqual(["fetchSequence"])
        expect(yield* replace([first, second], setup({}), { feeCap: BigInt(120_000) })).toMatchObject({
          fee: BigInt(120_000)
        })
      }))

    it.effect("leaves the Soroban resource fee out of the fee the node asked for", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { fees: { fee: BigInt(200), soroban: soroban() } })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        expect(second.fee).toBe(BigInt(4_000) + RESOURCE_FEE)
        // `feeCharged` holds the resource fee: 60 000 stroops for each of 2 operations, and 5 000
        yield* refusedWith(second, insufficient(BigInt(120_000) + RESOURCE_FEE))
        const node = setup({})
        const third = yield* replace([first, second], node)
        expect(node.given.feeBump?.fees).toStrictEqual({ fee: BigInt(60_000) })
        expect(third.fee).toBe(BigInt(120_000) + RESOURCE_FEE)
      }))

    it.effect("signs nothing when the fee bump to offer is the one the node refused without a fee", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        for (const refusal of [later, insufficient()]) {
          yield* refusedWith(second, refusal)
          // 10 times the last attempt a node took is the refused fee bump itself, which the workflow sends again
          const node = setup({})
          expect(yield* Effect.flip(replace([first, second], node))).toMatchObject(unreplaceable)
          expect(node.calls).toStrictEqual(["fetchSequence"])
          // a higher multiplier still raises from the last attempt a node took
          expect((yield* replace([first, second], setup({}), { feeMultiplier: 20 })).fee).toBe(BigInt(8_000))
        }
        // once a node took the fee bump, it is the one to replace: 10 times 1 000 stroops per operation
        yield* taken(second)
        const node = setup({})
        const third = yield* replace([first, second], node)
        expect(node.given.feeBump).toMatchObject({ replaces: second.signed, fees: { fee: BigInt(10_000) } })
        expect(third.fee).toBe(BigInt(40_000))
      }))

    it.effect("never offers less than a fee bump the node refused", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        yield* refusedWith(second, insufficient(BigInt(120_000)))
        const third = yield* replace([first, second], setup({}))
        expect(third.fee).toBe(BigInt(120_000))
        // refused without a fee: 10 times the first attempt is 4 000, below the 120 000 already offered
        yield* refusedWith(third, later)
        const node = setup({})
        expect(yield* Effect.flip(replace([first, second, third], node))).toMatchObject(unreplaceable)
        expect(node.calls).toStrictEqual(["fetchSequence"])
      }))

    it.effect("starts from the fee of the transaction when a node refused every attempt", () =>
      Effect.gen(function*() {
        const { refusedWith, replace } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        // a validator that dropped the transaction and bans its hash queues nothing to replace
        yield* refusedWith(first, later)
        const node = setup({})
        const second = yield* replace([first], node)
        // the multiplier of the policy alone, 1.25: 125 stroops for each of 4 operations, and no `replaces`
        expect(node.given.feeBump).toStrictEqual({
          signer,
          signed: first.signed,
          replaces: undefined,
          fees: { fee: BigInt(125) }
        })
        expect(second).toMatchObject({ fee: BigInt(500), inner: first.hash })
        // the same fee bump is not signed twice
        yield* refusedWith(second, later)
        expect(yield* Effect.flip(replace([first, second], setup({})))).toMatchObject(unreplaceable)
      }))

    it.effect("offers the fee per operation a full queue asked the transaction for", () =>
      Effect.gen(function*() {
        const { refusedWith, replace } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        // 900 stroops for 3 operations evict another transaction: 300 for each of the 4 of the fee bump
        yield* refusedWith(first, insufficient(BigInt(900)))
        const node = setup({})
        const second = yield* replace([first], node)
        expect(node.given.feeBump?.fees).toStrictEqual({ fee: BigInt(300) })
        expect(second.fee).toBe(BigInt(1_200))
      }))

    it.effect("keeps the fee a full queue asked for when the node then answers TRY_AGAIN_LATER", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* refusedWith(first, insufficient(BigInt(900)))
        // the validator bans the envelope it refused: the broadcasts the workflow sends again are answered this way
        yield* refusedWith(first, later)
        expect((yield* replace([first], setup({}))).fee).toBe(BigInt(1_200))
        // once a node took the attempt, nothing is asked any more: 10 times 100 stroops for each of 4 operations
        yield* taken(first)
        expect((yield* replace([first], setup({}))).fee).toBe(BigInt(4_000))
      }))

    it.effect("signs a new fee bump that pays more when the node dropped the one it had taken", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        expect(second.fee).toBe(BigInt(4_000))
        yield* taken(second)
        // dropped after 4 ledgers out of a ledger, its hash is banned for 10: sending it again cannot queue it
        yield* refusedWith(second, later)
        const node = setup({})
        const third = yield* replace([first, second], node, { feeMultiplier: 2 })
        // twice the 1 000 stroops per operation of the dropped fee bump, as a fee bump of the first attempt
        expect(node.given.feeBump).toMatchObject({ replaces: first.signed, fees: { fee: BigInt(2_000) } })
        expect(third.fee).toBe(BigInt(8_000))
        expect(third.hash).not.toBe(second.hash)
        // a multiplier that raises nothing still gives another envelope
        expect((yield* replace([first, second], setup({}), { feeMultiplier: 1 })).fee).toBe(BigInt(4_004))
        // and the cap still holds
        expect(yield* Effect.flip(replace([first, second], setup({}), { feeMultiplier: 2, feeCap: BigInt(7_999) })))
          .toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "FeeCapReached" } })
      }))

    it.effect("multiplies the last attempt by 10 when it knows no answer of a node", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        yield* refusedWith(second, insufficient(BigInt(120_000)))
        // a request that failed may have reached the node: the refusal before it tells nothing any more
        const lost = new StellarRpc.StellarRpcError({
          reason: new JsonRpc.Unavailable({ status: 503 }),
          method: "sendTransaction",
          endpoint: "main",
          code: 503,
          cause: new Error("unavailable")
        })
        yield* refusedWith(second, lost)
        expect((yield* replace([first, second], setup({}))).fee).toBe(BigInt(40_000))
        // another process, which broadcast nothing, reads the attempts alone
        const other = make()
        expect((yield* other.replace([first, second], setup({}))).fee).toBe(BigInt(40_000))
        // the answers of a sequence number are dropped with the first broadcast at another one
        yield* refusedWith(second, insufficient(BigInt(120_000)))
        yield* taken({ ...first, sequence: SEQUENCE + BigInt(1) })
        expect((yield* replace([first, second], setup({}))).fee).toBe(BigInt(40_000))
      }))

    it.effect("reads only the answers of the transaction signed again after an expiry", () =>
      Effect.gen(function*() {
        const { refusedWith, replace, taken } = make()
        const first = yield* signedAt(BigInt(160), { operations: 3 })
        yield* taken(first)
        const second = yield* replace([first], setup({}))
        yield* refusedWith(second, insufficient(BigInt(120_000)))
        const again = yield* signedAt(BigInt(260), { operations: 3 })
        yield* taken(again)
        const node = setup({})
        const bump = yield* replace([first, second, again], node)
        expect(node.given.feeBump).toMatchObject({ signed: again.signed, replaces: again.signed })
        expect(bump).toMatchObject({ fee: BigInt(4_000), inner: again.hash, maxLedger: BigInt(260) })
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

    it("accepts the errors that depend on the payload alone, at the steps they end", () => {
      expect(finalAt(rpc)).toStrictEqual([])
      expect(finalAt(simulation)).toStrictEqual(["prepare", "sign"])
      expect(finalAt(signerError)).toStrictEqual(["prepare", "sequence"])
      for (const code of ["txMalformed", "txMissingOperation"] as const) {
        expect(finalAt(refused(new StellarRelayer.Refused({ code, operations: [] })))).toStrictEqual(["broadcast"])
      }
    })

    // the codes `doCheckValid` gives from the envelope alone: see the table of `isFinal`
    const malformed = [
      "createAccountMalformed",
      "paymentMalformed",
      "pathPaymentStrictReceiveMalformed",
      "pathPaymentStrictSendMalformed",
      "setOptionsBadFlags",
      "setOptionsThresholdOutOfRange",
      "setOptionsBadSigner",
      "setOptionsInvalidHomeDomain",
      "changeTrustMalformed",
      "allowTrustMalformed",
      "accountMergeMalformed",
      "manageDataInvalidName",
      "bumpSequenceBadSeq",
      "createClaimableBalanceMalformed",
      "beginSponsoringFutureReservesMalformed",
      "revokeSponsorshipMalformed",
      "clawbackMalformed",
      "liquidityPoolDepositMalformed",
      "liquidityPoolWithdrawMalformed",
      "restoreFootprintMalformed"
    ] as const
    const failed = (operations: ReadonlyArray<StellarRelayer.StellarOperationResultCode | undefined>) =>
      refused(new StellarRelayer.Refused({ code: "txFailed", operations }))

    it.each(malformed)("accepts a broadcast refused with txFailed and %s, which the envelope alone decides", (code) => {
      expect(finalAt(failed([code]))).toStrictEqual(["broadcast"])
      // a validator stops at the first operation it refuses, and leaves the others as they were
      expect(finalAt(failed(["paymentSuccess", code, "paymentSuccess"]))).toStrictEqual(["broadcast"])
      // the code of an operation only counts in a transaction that failed for its operations
      expect(finalAt(refused(new StellarRelayer.Refused({ code: undefined, operations: [code] })))).toStrictEqual([])
      expect(finalAt(refused(new StellarRelayer.Refused({ code: "txBadAuth", operations: [code] })))).toStrictEqual([])
    })

    it.each(
      [
        // the signers and the existence of an account, which a ledger changes
        ["opBadAuth", "opNoAccount"],
        // the protocol version of the last closed ledger
        ["opNotSupported", "manageDataNotSupportedYet", "manageSellOfferMalformed", "manageBuyOfferMalformed"],
        // the flags the protocol version defines
        ["setOptionsUnknownFlag", "setTrustLineFlagsMalformed"],
        // the Soroban settings of the network
        ["extendFootprintTtlMalformed", "invokeHostFunctionMalformed"],
        // the entries of the ledger
        ["opTooManySubentries", "opExceededWorkLimit", "opTooManySponsoring"],
        ["paymentUnderfunded", "paymentNoDestination", "paymentNoTrust", "createAccountAlreadyExist"],
        ["changeTrustNoIssuer", "setOptionsLowReserve", "accountMergeHasSubEntries", "invokeHostFunctionTrapped"]
      ] as const
    )("keeps a broadcast refused with txFailed and %s or %s retryable", (...codes) => {
      for (const code of codes) {
        expect(finalAt(failed([code]))).toStrictEqual([])
        expect(finalAt(failed(["paymentSuccess", code]))).toStrictEqual([])
      }
    })

    it("accepts no operation code beside the ones the envelope alone decides", () => {
      const others = StellarRelayer.StellarOperationResultCode.literals.filter((code) =>
        !(malformed as ReadonlyArray<string>).includes(code)
      )
      expect(others).toHaveLength(StellarRelayer.StellarOperationResultCode.literals.length - malformed.length)
      for (const code of others) expect(finalAt(failed([code]))).toStrictEqual([])
      // a code newer than the schemas, and a transaction that failed without the result of an operation
      expect(finalAt(failed([undefined]))).toStrictEqual([])
      expect(finalAt(failed([]))).toStrictEqual([])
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
        expect(roundTrip(schemas.payload, payload(PAYMENT, INVOCATION))).toStrictEqual(payload(PAYMENT, INVOCATION))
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

    it("refuse a payload whose operations are not XDR, and one without operations", () => {
      const decode = Schema.decodeUnknownSync(submission.schemas.payload)
      expect(() => decode({ operations: [] })).toThrow()
      expect(() => decode({ operations: ["not an operation"] })).toThrow()
      expect(decode({ operations: [PAYMENT] })).toStrictEqual(payload(PAYMENT))
      expect(xdr.Operation.fromXdr(PAYMENT, "base64").body.type).toBe("payment")
    })
  })
})
