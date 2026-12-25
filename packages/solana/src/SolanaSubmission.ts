/**
 * The `Submission` of Solana over {@link SolanaRelayer.SolanaRelayer}, for one signing account: the steps and their
 * rules are in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission).
 * A transaction has no sequence number, so an attempt is signed after another one only once every earlier attempt is
 * proven `Expired`.
 *
 * @example
 * ```ts
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import { SYSTEM_PROGRAM_ADDRESS } from "@effect-blockchain/solana/SolanaAddress"
 * import type { SolanaSigner } from "@effect-blockchain/solana/SolanaSigner"
 * import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
 * import * as Effect from "effect/Effect"
 *
 * declare const signer: SolanaSigner
 * declare const transfer: Uint8Array
 *
 * const submission = SolanaSubmission.make({ signer })
 *
 * // plain data: the application stores it, and a workflow journals it
 * const payload: SolanaSubmission.SolanaPayload = {
 *   instructions: [{
 *     programAddress: SYSTEM_PROGRAM_ADDRESS,
 *     accounts: [{ address: signer.address, signer: true, writable: true }],
 *     data: transfer
 *   }]
 * }
 *
 * // needs a `SolanaRelayer`
 * const program = Effect.gen(function*() {
 *   // instructions that would fail stop here, before anything is signed
 *   const prepared = yield* submission.prepare(payload)
 *   const attempt = yield* submission.sign({ payload, prepared, sequence: undefined, previous: [] })
 *   // store `attempt` here, before the broadcast
 *   yield* submission.broadcast(attempt)
 *   const observation = yield* submission.observe({ payload, attempts: [attempt], sequence: undefined })
 *   return Submission.isFinal(observation)
 * })
 * ```
 *
 * @since 0.14.0
 */
import * as Submission from "@effect-blockchain/core/Submission"
import * as Arr from "effect/Array"
import * as BigInt_ from "effect/BigInt"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as RpcMethods from "./internal/rpcMethods.ts"
import { SolanaAddress } from "./SolanaAddress.ts"
import * as SolanaRelayer from "./SolanaRelayer.ts"
import * as SolanaRpc from "./SolanaRpc.ts"
import { type SolanaSigner, SolanaSignerError } from "./SolanaSigner.ts"
import { SolanaTransactionHash } from "./SolanaTransactionHash.ts"
import { SolanaWireTransaction } from "./SolanaWireTransaction.ts"

/**
 * An account of a {@link SolanaInstruction}, as `SolanaRelayer.SolanaAccountMeta`.
 *
 * @since 0.14.0
 * @category schemas
 */
export const SolanaAccountMeta = Schema.Struct({
  address: SolanaAddress,
  signer: Schema.optional(Schema.Boolean),
  writable: Schema.optional(Schema.Boolean)
})

/**
 * @since 0.14.0
 * @category models
 */
export type SolanaAccountMeta = typeof SolanaAccountMeta.Type

/**
 * An instruction as `SolanaRelayer.SolanaInstruction`, in a form that can be stored: `data` is encoded as base64.
 *
 * @since 0.14.0
 * @category schemas
 */
export const SolanaInstruction = Schema.Struct({
  programAddress: SolanaAddress,
  accounts: Schema.optional(Schema.Array(SolanaAccountMeta)),
  data: Schema.optional(Schema.Uint8ArrayFromBase64)
})

/**
 * @since 0.14.0
 * @category models
 */
export type SolanaInstruction = typeof SolanaInstruction.Type

/**
 * What to send: the `instructions` of one transaction, in order. The account that pays and signs is the `signer` of
 * {@link make}, not a part of the payload.
 *
 * @since 0.15.0
 * @category schemas
 */
export const SolanaPayload = Schema.Struct({
  instructions: Schema.NonEmptyArray(SolanaInstruction)
})

/**
 * @since 0.15.0
 * @category models
 */
export type SolanaPayload = typeof SolanaPayload.Type

/**
 * What `prepare` answers: the `SolanaRelayer.SolanaComputeBudget` of `estimateFees`. `fees.computeUnitPrice` is in
 * micro-lamports per compute unit.
 *
 * @since 0.14.0
 * @category schemas
 */
export const SolanaPrepared = Schema.Struct({
  fees: Schema.Struct({ computeUnitPrice: Schema.BigInt }),
  computeUnitLimit: Schema.Number
})

/**
 * @since 0.14.0
 * @category models
 */
export type SolanaPrepared = typeof SolanaPrepared.Type

/**
 * One signed transaction of a submission. `lastValidBlockHeight` is the last block height it can land at and
 * `blockhashSlot` the slot its blockhash was read at: `observe` reads its status with both. `computeUnitPrice` is the
 * fee it offers, in micro-lamports per compute unit, which is the unit of `Policy.feeCap` on Solana.
 *
 * @since 0.14.0
 * @category schemas
 */
export const SolanaAttempt = Schema.Struct({
  hash: SolanaTransactionHash,
  signed: SolanaWireTransaction,
  lastValidBlockHeight: Schema.BigInt,
  blockhashSlot: Schema.BigInt,
  computeUnitPrice: Schema.BigInt
})

/**
 * @since 0.14.0
 * @category models
 */
export type SolanaAttempt = typeof SolanaAttempt.Type

/**
 * Why a transaction failed in its block: the transaction error as the node returns it.
 *
 * @since 0.14.0
 * @category schemas
 */
export const SolanaFailureReason: Schema.Codec<SolanaRpc.SolanaTransactionError> = Schema.toType(
  RpcMethods.TransactionError
)

/**
 * @since 0.14.0
 * @category schemas
 */
export const SolanaObservation: Schema.Codec<SolanaObservation, unknown> = Submission.Observation({
  hash: SolanaTransactionHash,
  reason: SolanaFailureReason
})

/**
 * Where the attempts of one submission stand together. It is never `Pending`, as a node does not expose the
 * transactions it has not processed, and never `SequenceTaken`, as a transaction has no sequence.
 *
 * @since 0.14.0
 * @category models
 */
export type SolanaObservation = Submission.Observation<SolanaTransactionHash, SolanaRpc.SolanaTransactionError>

/**
 * `sign` was given a `previous` attempt that is not proven `Expired`, so it signed nothing: `hash` names that attempt
 * and `status` is the one read for it. A second transaction of the same instructions could land next to it.
 *
 * @since 0.14.0
 * @category errors
 */
export class SolanaAttemptNotExpired extends Schema.TaggedError<SolanaAttemptNotExpired>()("SolanaAttemptNotExpired", {
  hash: SolanaTransactionHash,
  status: Schema.Literals(["Pending", "Included", "Confirmed", "Failed", "NotFound"])
}) {}

/**
 * `sign` or `replace` read a blockhash that expires no later than an attempt signed before, so it signed nothing:
 * `lastValidBlockHeight` is the expiry read, and `previous` the highest one of the earlier attempts. The endpoint
 * answering it is behind the chain, and another read can succeed.
 *
 * @since 0.14.0
 * @category errors
 */
export class SolanaStaleBlockhash extends Schema.TaggedError<SolanaStaleBlockhash>()("SolanaStaleBlockhash", {
  lastValidBlockHeight: Schema.BigInt,
  previous: Schema.BigInt
}) {}

/**
 * The errors of the steps of a {@link SolanaSubmission}, by `_tag`.
 *
 * @since 0.14.0
 * @category errors
 */
export const SolanaSubmissionError = Schema.Union([
  SolanaRpc.SolanaRpcError,
  SolanaSignerError,
  SolanaRelayer.SolanaSimulationError,
  SolanaRelayer.SolanaBroadcastError,
  SolanaAttemptNotExpired,
  SolanaStaleBlockhash
])

/**
 * @since 0.14.0
 * @category errors
 */
export type SolanaSubmissionError = typeof SolanaSubmissionError.Type

/**
 * What {@link make} returns: the `Submission` of one signing account, which needs a `SolanaRelayer`.
 *
 * @since 0.14.0
 * @category models
 */
export interface SolanaSubmission extends
  Submission.Submission<
    SolanaPayload,
    SolanaPrepared,
    SolanaAttempt,
    SolanaTransactionHash,
    SolanaRpc.SolanaTransactionError,
    SolanaSubmissionError,
    SolanaRelayer.SolanaRelayer
  >
{}

/**
 * Whether `error` proves that `step` can never succeed, for the `isFinal` of a `TransactionWorkflow`.
 *
 * - `prepare`: a `SolanaSimulationError` (the instructions fail) and a `SolanaSignerError` (they do not compile, they
 *   mark as signer an account that is neither the signer nor a cosigner, or the fee strategy answered a value out of
 *   range).
 * - `sign`: a {@link SolanaAttemptNotExpired} whose `status` is `Confirmed` or `Failed`, as an earlier attempt is
 *   finalized.
 * - `broadcast` and `observe`: none. A refusal at the preflight depends on the state of the node, and does not prove
 *   that an earlier send of the same bytes reached no leader.
 *
 * A `SolanaRpcError` and a {@link SolanaStaleBlockhash} are never final.
 *
 * @example
 * ```ts
 * import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
 * import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
 *
 * declare const error: SolanaRelayer.SolanaSimulationError
 *
 * SolanaSubmission.isFinal(error, "prepare") // true
 * SolanaSubmission.isFinal(error, "broadcast") // false
 * ```
 *
 * @since 0.14.0
 * @category errors
 */
export const isFinal = (error: SolanaSubmissionError, step: Submission.Step): boolean => {
  if (step === "prepare") return error._tag === "SolanaSimulationError" || error._tag === "SolanaSignerError"
  if (step === "sign") {
    return error._tag === "SolanaAttemptNotExpired" && (error.status === "Confirmed" || error.status === "Failed")
  }
  return false
}

const MAX_COMPUTE_UNIT_PRICE = (BigInt(1) << BigInt(64)) - BigInt(1)

/**
 * Builds the {@link SolanaSubmission} of `signer`, which pays and signs every transaction. `cosigners` are the other
 * accounts the instructions mark as signer.
 *
 * - `prepare` is `SolanaRelayer.estimateFees` from the address of `signer`: no signature and no blockhash. It first
 *   fails with a `SolanaSignerError` when an instruction marks as signer an account that is neither `signer` nor one
 *   of `cosigners`, which `sign` could never sign.
 * - `lane` is `None`: a transaction carries a recent blockhash, and no sequence.
 * - `sign` signs with the compute unit limit of `prepared` and the highest compute unit price of `prepared` and
 *   `previous`. Its only request is `getLatestBlockhash`, plus the status of each `previous` attempt: it fails with a
 *   {@link SolanaAttemptNotExpired} unless every one is `Expired`, and with a {@link SolanaStaleBlockhash} when the
 *   blockhash read expires no later than one of them.
 * - `broadcast` is `SolanaRelayer.broadcast`.
 * - `observe` reads `SolanaRelayer.fetchTransactionStatus` of every attempt, each with its own
 *   `lastValidBlockHeight` and `blockhashSlot`, and folds them with `Submission.observationOf`. `Expired` needs an
 *   endpoint whose ledger still holds the slots of every attempt: on any other the observation stays `NotFound`. See
 *   the header of `SolanaRelayer` for the limits of that proof. After an `Included` observation given as `last`, it
 *   reads that attempt with its slot as `includedAt`, so that a node behind that slot, which does not know the
 *   attempt yet, leaves it `Included`: the attempt left its block once a node that reached the slot no longer knows
 *   it.
 * - `replace` signs with a new blockhash and the price `Submission.bumpFee` gives from the last attempt, once every
 *   attempt is `Expired`. Before that it fails with `NotReplaceableYet`, and with `FeeCapReached` when that price is
 *   above `policy.feeCap`, in micro-lamports per compute unit, or above the highest price a transaction can carry
 *   (2^64 - 1). The cap does not bound the base fee of 5000 lamports per signature, nor the price `prepare` answered.
 *   It fails with a {@link SolanaStaleBlockhash} as `sign` does.
 * - There is no `fill`.
 *
 * @since 0.14.0
 * @category constructors
 */
export const make = (options: {
  readonly signer: SolanaSigner
  readonly cosigners?: ReadonlyArray<SolanaSigner> | undefined
}): SolanaSubmission => {
  const { cosigners, signer } = options
  const signers = new Set<string>([signer.address, ...(cosigners ?? []).map((cosigner) => cosigner.address)])

  const statusOf = (attempt: SolanaAttempt, includedAt?: bigint) =>
    Effect.flatMap(
      SolanaRelayer.SolanaRelayer,
      (relayer) =>
        relayer.fetchTransactionStatus({
          hash: attempt.hash,
          lastValidBlockHeight: attempt.lastValidBlockHeight,
          blockhashSlot: attempt.blockhashSlot,
          ...(includedAt === undefined ? {} : { includedAt })
        })
    )

  // the first attempt that can still land, or has landed
  const unexpired = Effect.fnUntraced(function*(attempts: ReadonlyArray<SolanaAttempt>) {
    const statuses = yield* Effect.forEach(attempts, (attempt) => statusOf(attempt), { concurrency: "unbounded" })
    for (const [attempt, status] of Arr.zip(attempts, statuses)) {
      if (status._tag !== "Expired") return { hash: attempt.hash, status: status._tag }
    }
    return undefined
  })

  const signWith = Effect.fnUntraced(function*(
    payload: SolanaPayload,
    computeUnitLimit: number,
    price: bigint,
    previous: ReadonlyArray<SolanaAttempt>
  ) {
    const relayer = yield* SolanaRelayer.SolanaRelayer
    const { blockhashSlot, hash, lastValidBlockHeight, signed } = yield* relayer.sign({
      signer,
      cosigners,
      instructions: payload.instructions,
      computeUnitLimit,
      fees: { computeUnitPrice: price }
    })
    // `sign` reads the blockhash itself here, and answers its slot
    if (blockhashSlot === undefined) return yield* Effect.die("SolanaSubmission: the relayer answered no blockhashSlot")
    // an endpoint behind the chain answers an old blockhash: one that expires no later than an expired attempt has
    // expired too, and its transaction could never land
    for (const attempt of previous) {
      if (lastValidBlockHeight <= attempt.lastValidBlockHeight) {
        return yield* new SolanaStaleBlockhash({
          lastValidBlockHeight,
          previous: previous.reduce((highest, each) => BigInt_.max(highest, each.lastValidBlockHeight), BigInt(0))
        })
      }
    }
    return { hash, signed, lastValidBlockHeight, blockhashSlot, computeUnitPrice: price }
  })

  return {
    schemas: {
      payload: SolanaPayload,
      prepared: SolanaPrepared,
      attempt: SolanaAttempt,
      hash: SolanaTransactionHash,
      reason: SolanaFailureReason,
      observation: SolanaObservation,
      error: SolanaSubmissionError
    },
    prepare: Effect.fnUntraced(function*(payload) {
      // the simulation verifies no signature: without this check the missing signer would only fail `sign`, forever
      for (const instruction of payload.instructions) {
        for (const account of instruction.accounts ?? []) {
          if (account.signer === true && !signers.has(account.address)) {
            return yield* new SolanaSignerError({
              cause: new Error(`SolanaSubmission: no signer was given for ${account.address}`)
            })
          }
        }
      }
      const relayer = yield* SolanaRelayer.SolanaRelayer
      return yield* relayer.estimateFees({ address: signer.address, instructions: payload.instructions })
    }),
    lane: () => ({ _tag: "None" }),
    sign: Effect.fnUntraced(function*({ payload, prepared, previous }) {
      // two transactions of the same instructions with different blockhashes can both land
      const live = yield* unexpired(previous)
      if (live !== undefined) return yield* new SolanaAttemptNotExpired(live)
      const price = previous.reduce(
        (highest, attempt) => BigInt_.max(highest, attempt.computeUnitPrice),
        prepared.fees.computeUnitPrice
      )
      return yield* signWith(payload, prepared.computeUnitLimit, price, previous)
    }),
    broadcast: (attempt) =>
      Effect.flatMap(
        SolanaRelayer.SolanaRelayer,
        (relayer) => Effect.asVoid(relayer.broadcast({ signed: attempt.signed }))
      ),
    observe: ({ attempts, last }) =>
      Effect.map(
        Effect.forEach(
          attempts,
          (attempt) =>
            Effect.map(
              // the attempt last seen in a block stays there for a node that has not reached that slot
              statusOf(attempt, last?._tag === "Included" && last.hash === attempt.hash ? last.block : undefined),
              (status) => ({ hash: attempt.hash, status })
            ),
          { concurrency: "unbounded" }
        ),
        Submission.observationOf
      ),
    replace: Effect.fnUntraced(function*({ attempts, payload, policy, prepared }) {
      // nothing ties two attempts together: a replacement is safe only when no earlier attempt can land
      if ((yield* unexpired(attempts)) !== undefined) {
        return yield* new Submission.Unreplaceable({ reason: new Submission.NotReplaceableYet() })
      }
      // `SetComputeUnitPrice` carries a u64: a price above it could never be signed
      const price = yield* Submission.bumpFee(Arr.lastNonEmpty(attempts).computeUnitPrice, {
        feeMultiplier: policy.feeMultiplier,
        feeCap: policy.feeCap === undefined
          ? MAX_COMPUTE_UNIT_PRICE
          : BigInt_.min(policy.feeCap, MAX_COMPUTE_UNIT_PRICE)
      })
      return yield* signWith(payload, prepared.computeUnitLimit, price, attempts)
    })
  }
}
