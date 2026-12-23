/**
 * The `Submission` of one signing account on an EVM network, built on {@link EvmRelayer.EvmRelayer} and
 * {@link EvmRpc.EvmRpc}: the steps a transaction workflow stores one by one. The rules of a `Submission` are in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission).
 *
 * @example
 * ```ts
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
 * import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
 * import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
 * import type { EvmSigner } from "@effect-blockchain/evm/EvmSigner"
 * import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 *
 * declare const treasury: EvmSigner
 * declare const to: EvmAddress
 * declare const store: (attempt: EvmSubmission.EvmAttempt) => Effect.Effect<void>
 *
 * // one value per signing account: every transaction of `treasury` on Ethereum shares its lane
 * const submission = EvmSubmission.make({ signer: treasury, network: "Ethereum" })
 *
 * // `TransactionWorkflow.make({ name, submission, policy, isFinal: EvmSubmission.isFinal })` of
 * // `@effect-blockchain/workflow` runs these steps durably, with a sequencer that allocates the nonce
 * const program = Effect.gen(function*() {
 *   const intent: EvmSubmission.EvmIntent = { to, value: BigInt(1) }
 *   const prepared = yield* submission.prepare(intent)
 *   const sequence = yield* submission.lane(intent).floor
 *   const attempt = yield* submission.sign({ intent, prepared, sequence, previous: [] })
 *   yield* store(attempt)
 *   yield* submission.broadcast(attempt)
 *   const observation = yield* submission.observe({ intent, attempts: [attempt], sequence })
 *   return Submission.isFinal(observation) ? observation : undefined
 * })
 *
 * const RpcLive = EvmRpc.layerConfig({
 *   network: Config.succeed("Ethereum"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("ETHEREUM_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(EvmRelayer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
 * )
 * ```
 *
 * @since 0.14.0
 */
import * as Submission from "@effect-blockchain/core/Submission"
import * as Arr from "effect/Array"
import * as BigInt_ from "effect/BigInt"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { EvmAddress, NULL_ADDRESS } from "./EvmAddress.ts"
import { EvmHexData } from "./EvmHexData.ts"
import * as EvmNetwork from "./EvmNetwork.ts"
import * as EvmRelayer from "./EvmRelayer.ts"
import * as EvmRpc from "./EvmRpc.ts"
import type { EvmSigner } from "./EvmSigner.ts"
import { EvmSignerError } from "./EvmSigner.ts"
import { EvmTransactionHash } from "./EvmTransactionHash.ts"
import * as RpcMethods from "./internal/rpcMethods.ts"

/**
 * What to send: a call of `to` with `data` (default `0x`) and `value` in wei (default 0). The sender is the `signer`
 * of {@link make}.
 *
 * @since 0.14.0
 * @category schemas
 */
export const EvmIntent = Schema.Struct({
  to: EvmAddress,
  data: Schema.optional(EvmHexData),
  value: Schema.optional(Schema.BigInt)
})

/**
 * @since 0.14.0
 * @category models
 */
export type EvmIntent = typeof EvmIntent.Type

const Fees = Schema.Struct({ maxFeePerGas: Schema.BigInt, maxPriorityFeePerGas: Schema.BigInt })

/**
 * The `gas` limit and the `fees`, in wei per gas, that `EvmRelayer.estimateFees` answered for an intent.
 *
 * @since 0.14.0
 * @category schemas
 */
export const EvmPrepared = Schema.Struct({ gas: Schema.BigInt, fees: Fees })

/**
 * @since 0.14.0
 * @category models
 */
export type EvmPrepared = typeof EvmPrepared.Type

/**
 * One signed EIP-1559 transaction of a submission: an `EvmRelayer.EvmSignedTransaction` with the `gas` limit and the
 * `fees`, in wei per gas, it was signed with, which the next replacement is computed from.
 *
 * @since 0.14.0
 * @category schemas
 */
export const EvmAttempt = Schema.Struct({
  hash: EvmTransactionHash,
  signed: EvmHexData,
  nonce: Schema.BigInt,
  gas: Schema.BigInt,
  fees: Fees
})

/**
 * @since 0.14.0
 * @category models
 */
export type EvmAttempt = typeof EvmAttempt.Type

/**
 * Why an attempt failed in its block: always `undefined`, as a receipt does not carry the revert data.
 *
 * @since 0.14.0
 * @category schemas
 */
export const EvmFailureReason = Schema.Undefined

/**
 * @since 0.14.0
 * @category models
 */
export type EvmFailureReason = typeof EvmFailureReason.Type

/**
 * Where the attempts of one submission stand together. It is never `Expired`: an EVM transaction stays valid until
 * its nonce is used.
 *
 * @since 0.14.0
 * @category schemas
 */
export const EvmObservation: Schema.Codec<Submission.Observation<EvmTransactionHash, EvmFailureReason>, unknown> =
  Submission.Observation({ hash: EvmTransactionHash, reason: EvmFailureReason })

/**
 * @since 0.14.0
 * @category models
 */
export type EvmObservation = Submission.Observation<EvmTransactionHash, EvmFailureReason>

/**
 * The errors of the steps: those of `EvmRpc`, of the signer, of the simulation in `prepare` and of a refused
 * broadcast.
 *
 * @since 0.14.0
 * @category errors
 */
export const EvmSubmissionError = Schema.Union([
  EvmRpc.EvmRpcError,
  EvmSignerError,
  EvmRelayer.EvmSimulationError,
  EvmRelayer.EvmBroadcastError
])

/**
 * @since 0.14.0
 * @category errors
 */
export type EvmSubmissionError = typeof EvmSubmissionError.Type

type Services = EvmRelayer.EvmRelayer | EvmRpc.EvmRpc

type Base = Submission.Submission<
  EvmIntent,
  EvmPrepared,
  EvmAttempt,
  EvmTransactionHash,
  EvmFailureReason,
  EvmSubmissionError,
  Services
>

/**
 * The `Submission` {@link make} returns. Its steps need the `EvmRelayer` and the `EvmRpc` of the signer's network.
 *
 * @since 0.14.0
 * @category models
 */
export interface EvmSubmission extends Base {
  /** The lane of the signer, the same for every intent: an EVM lane is always a `Counter`. */
  readonly lane: (intent: EvmIntent) => Extract<Submission.Lane<EvmSubmissionError, Services>, { _tag: "Counter" }>
  /** Signs a transfer of 0 to the zero address at `sequence`. A `Counter` lane always has `fill`. */
  readonly fill: NonNullable<Base["fill"]>
}

// geth's default `txpool.pricebump` (`core/txpool/legacypool/list.go`), which Bor, reth, Erigon and Nethermind share:
// see the header of `EvmRelayer`
const MINIMUM_REPLACEMENT_PERCENT = BigInt(110)

const raise = (fee: bigint, percent: bigint): bigint =>
  BigInt_.max((fee * percent + BigInt(99)) / BigInt(100), fee + BigInt(1))

// The fees of a transaction that replaces one signed with `last`. Both fees are multiplied by the higher of
// `policy.feeMultiplier` and the node's minimum, and are at least those of `market` where it is higher: a fee under
// the market's would be accepted by the pool and still not mined. `market` is read only under the cap.
const replacementFees = Effect.fnUntraced(function*<E, R>(
  last: EvmRelayer.EvmFees,
  policy: Submission.Policy,
  market: Effect.Effect<EvmRelayer.EvmFees | undefined, E, R>
) {
  const percent = BigInt_.max(
    // a multiplier near the largest finite number overflows once in hundredths: any such fee is above every cap
    BigInt(Math.min(Math.round(policy.feeMultiplier * 100), Number.MAX_SAFE_INTEGER)),
    MINIMUM_REPLACEMENT_PERCENT
  )
  const { feeCap } = policy
  if (feeCap !== undefined && raise(last.maxFeePerGas, percent) > feeCap) {
    return yield* new Submission.Unreplaceable({ reason: new Submission.FeeCapReached() })
  }
  const current = yield* market
  const raised = BigInt_.max(raise(last.maxFeePerGas, percent), current?.maxFeePerGas ?? BigInt(0))
  const maxFeePerGas = feeCap === undefined ? raised : BigInt_.min(raised, feeCap)
  return {
    maxFeePerGas,
    // EIP-1559: a priority fee above the max fee is invalid
    maxPriorityFeePerGas: BigInt_.min(
      BigInt_.max(raise(last.maxPriorityFeePerGas, percent), current?.maxPriorityFeePerGas ?? BigInt(0)),
      maxFeePerGas
    )
  } satisfies EvmRelayer.EvmFees
})

/**
 * Builds the `Submission` of the transactions `signer` sends on `network`, a preset name or a custom network, which
 * must be the network of the provided `EvmRpc`: `prepare` dies otherwise. The signer is not stored, so one value
 * serves one signing account.
 *
 * - `lane`: a `Counter` whose key is `evm:<chainId>:<address>` and whose floor is `EvmRelayer.fetchNonce`, the
 *   pending transaction count of the answering node.
 * - `prepare`: `EvmRelayer.estimateFees`. A call the node refuses to estimate, as one that reverts, fails with an
 *   `EvmSimulationError`.
 * - `sign`: signs at `sequence` with the `gas` and `fees` of `prepared`, and sends no request. Without a `sequence`
 *   it reads the pending transaction count. `previous` is not read: nothing expires on EVM, and signing the same
 *   values again gives the same transaction.
 * - `broadcast`: `EvmRelayer.broadcast`, which is idempotent.
 * - `observe`: reads `EvmRelayer.fetchConfirmedNonce`, then the status of every attempt, and folds them with
 *   `Submission.observationOf`. It answers `SequenceTaken` when the confirmed nonce is above the nonce of the
 *   attempts, none of them has a receipt, and an endpoint whose head has reached the confirmed block has no receipt
 *   for any of them either. The nonce is read first, and the receipts are read again at that block, because another
 *   endpoint, behind the one that answered the nonce, may not have the block of an attempt yet.
 * - `replace`: signs the intent again at the same nonce and gas. Each fee is the fee of the last attempt times the
 *   higher of `policy.feeMultiplier` and 1.1, the least a node accepts, rounded up and at least 1 wei above, and at
 *   least the fee of a new `EvmRelayer.estimateFees` when that one is higher. `policy.feeCap` is in wei per gas and
 *   bounds `maxFeePerGas`: a multiplied fee above it fails with `FeeCapReached`, and the fee of the new estimate is
 *   lowered to it. It never fails with `NotReplaceableYet`.
 * - `fill`: signs a transfer of 0 to the zero address at `sequence`, which runs no code, with the gas and fees of
 *   `EvmRelayer.estimateFees`. With attempts, its fees are those `replace` would offer from the last one, the new
 *   estimate being the market's, and it fails with `FeeCapReached` as `replace` does. `prepared` is not read.
 *
 * @since 0.14.0
 * @category constructors
 */
export const make = (options: {
  readonly signer: EvmSigner
  readonly network: EvmNetwork.EvmNetworkInput
}): EvmSubmission => {
  const { signer } = options
  const { address } = signer
  const network = EvmNetwork.make(options.network)
  const lane: ReturnType<EvmSubmission["lane"]> = {
    _tag: "Counter",
    key: `evm:${network.chainId}:${address}`,
    floor: Effect.flatMap(EvmRelayer.EvmRelayer, (relayer) => relayer.fetchNonce({ address }))
  }

  const signAttempt = Effect.fnUntraced(function*(
    call: EvmIntent,
    nonce: bigint | undefined,
    gas: bigint,
    fees: EvmRelayer.EvmFees
  ) {
    const relayer = yield* EvmRelayer.EvmRelayer
    const signed = yield* relayer.sign({ signer, ...call, nonce, gas, fees })
    return { ...signed, gas, fees } satisfies EvmAttempt
  })

  // the fees of the market, or none when the node refuses to simulate `call`: its attempts can still land
  const marketFees = (relayer: EvmRelayer.EvmRelayer["Service"], call: EvmIntent) =>
    relayer.estimateFees({ address, ...call }).pipe(
      Effect.map(({ fees }) => fees),
      Effect.catchTag("EvmSimulationError", () => Effect.succeed(undefined))
    )

  return {
    schemas: {
      intent: EvmIntent,
      prepared: EvmPrepared,
      attempt: EvmAttempt,
      hash: EvmTransactionHash,
      reason: EvmFailureReason,
      observation: EvmObservation,
      error: EvmSubmissionError
    },
    lane: () => lane,
    prepare: Effect.fnUntraced(function*(intent) {
      const rpc = yield* EvmRpc.EvmRpc
      if (rpc.network.chainId !== network.chainId) {
        return yield* Effect.die(
          new Error(`EvmSubmission: made for chain ${network.chainId}, provided chain ${rpc.network.chainId}`)
        )
      }
      return yield* (yield* EvmRelayer.EvmRelayer).estimateFees({ address, ...intent })
    }),
    sign: ({ intent, prepared, sequence }) => signAttempt(intent, sequence, prepared.gas, prepared.fees),
    broadcast: (attempt) =>
      Effect.flatMap(EvmRelayer.EvmRelayer, (relayer) => Effect.asVoid(relayer.broadcast({ signed: attempt.signed }))),
    observe: Effect.fnUntraced(function*({ attempts }) {
      const relayer = yield* EvmRelayer.EvmRelayer
      // read before the statuses: an endpoint that answers both shows the receipt of an attempt this nonce counts
      const confirmed = yield* relayer.fetchConfirmedNonce({ address })
      const observation: EvmObservation = Submission.observationOf(
        yield* Effect.forEach(
          attempts,
          ({ hash }) => Effect.map(relayer.fetchTransactionStatus({ hash }), (status) => ({ hash, status })),
          { concurrency: "unbounded" }
        )
      )
      if ("hash" in observation || confirmed.nonce <= Arr.headNonEmpty(attempts).nonce) return observation
      // the statuses may come from an endpoint behind `confirmed.block`: only one that reached it can tell that the
      // transaction using the nonce is none of the attempts
      const rpc = yield* EvmRpc.EvmRpc
      const receipts = yield* Effect.forEach(
        attempts,
        ({ hash }) => rpc.requestAt(RpcMethods.getTransactionReceipt, [hash], confirmed.block),
        { concurrency: "unbounded" }
      )
      // a receipt the status reads missed is the observation: answering the stale one would hide it on every poll
      const found = attempts.flatMap(({ hash }, index) => {
        const receipt = receipts[index] ?? null
        if (receipt === null) return []
        const block = receipt.blockNumber
        const status: EvmRelayer.EvmTransactionStatus = block > confirmed.block
          ? { _tag: "Included", block }
          : receipt.status === 1
          ? { _tag: "Confirmed", block }
          : { _tag: "Failed", block, reason: undefined }
        return [{ hash, status }]
      })
      return found.length === 0 ? { _tag: "SequenceTaken", block: confirmed.block } : Submission.observationOf(found)
    }),
    replace: Effect.fnUntraced(function*({ attempts, intent, policy }) {
      const relayer = yield* EvmRelayer.EvmRelayer
      const last = Arr.lastNonEmpty(attempts)
      const fees = yield* replacementFees(last.fees, policy, marketFees(relayer, intent))
      return yield* signAttempt(intent, last.nonce, last.gas, fees)
    }),
    fill: Effect.fnUntraced(function*({ attempts, policy, sequence }) {
      const relayer = yield* EvmRelayer.EvmRelayer
      // EIP-7702 (https://eips.ethereum.org/EIPS/eip-7702): a transfer to the signer itself would run the code its
      // account delegates to. The zero address has no code and no key to delegate with.
      const transfer = { to: NULL_ADDRESS, value: BigInt(0) }
      const { fees, gas } = yield* relayer.estimateFees({ address, ...transfer })
      const last = attempts[attempts.length - 1]
      return yield* signAttempt(
        transfer,
        sequence,
        gas,
        last === undefined ? fees : yield* replacementFees(last.fees, policy, Effect.succeed(fees))
      )
    })
  }
}

/**
 * Whether `error` proves that `step` can never succeed, for the `isFinal` option of `TransactionWorkflow.make`. Two
 * errors do: an `EvmSimulationError` at `prepare`, when the node refused to estimate the call, as for one that
 * reverts, and an `EvmBroadcastError` of reason `InvalidTransaction` at `broadcast`, when the signed bytes break a
 * rule of the chain, so that no node holds them.
 *
 * No other error is final. An `EvmRpcError` and an `EvmSignerError` can be fixed by a later call. Any other refused
 * broadcast does not prove that no node holds the transaction, or is lifted by time: `InvalidNonce` is also what a
 * node behind another one answers for an attempt that is in a block, so `observe` settles it as `Confirmed` or
 * `SequenceTaken`. `NonceTooHigh` and `PoolFull` end when earlier transactions land. `InsufficientFunds`, `FeeTooLow`,
 * `FeeTooHigh` and `ReplacementUnderpriced` depend on the state, the pool and the settings of the answering node. An
 * application that knows more, such as one sending through a single node, adds its own cases.
 *
 * @example
 * import type * as Submission from "@effect-blockchain/core/Submission"
 * import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
 *
 * // an account that is never funded again: a refusal for its balance also ends the broadcast
 * const isFinal = (error: EvmSubmission.EvmSubmissionError, step: Submission.Step): boolean =>
 *   EvmSubmission.isFinal(error, step) ||
 *   (step === "broadcast" && error._tag === "EvmBroadcastError" && error.reason._tag === "InsufficientFunds")
 *
 * @since 0.14.0
 * @category errors
 */
export const isFinal = (error: EvmSubmissionError, step: Submission.Step): boolean =>
  (step === "prepare" && error._tag === "EvmSimulationError") ||
  (step === "broadcast" && error._tag === "EvmBroadcastError" && error.reason._tag === "InvalidTransaction")
