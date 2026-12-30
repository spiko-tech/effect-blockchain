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
 *   const payload: EvmSubmission.EvmPayload = { to, value: BigInt(1) }
 *   const prepared = yield* submission.prepare(payload)
 *   const sequence = yield* submission.lane(payload).floor
 *   const attempt = yield* submission.sign({ payload, prepared, sequence, previous: [] })
 *   yield* store(attempt)
 *   yield* submission.broadcast(attempt)
 *   const observation = yield* submission.observe({ payload, attempts: [attempt], sequence })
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
import { createdAddress, EvmAddress, NULL_ADDRESS } from "./EvmAddress.ts"
import { EvmHexData } from "./EvmHexData.ts"
import * as EvmNetwork from "./EvmNetwork.ts"
import * as EvmRelayer from "./EvmRelayer.ts"
import * as EvmRpc from "./EvmRpc.ts"
import type { EvmSigner } from "./EvmSigner.ts"
import { EvmSignerError } from "./EvmSigner.ts"
import { EvmTransactionHash } from "./EvmTransactionHash.ts"
import { isCreationWithoutInitCode, isEmpty, MISSING_INIT_CODE } from "./internal/creation.ts"
import * as RpcMethods from "./internal/rpcMethods.ts"

/**
 * What to send: a call of `to` with `data` (default `0x`) and `value` in wei (default 0). Without `to` it is the
 * creation of a contract, whose init code is `data` and which receives `value`. The sender is the `signer` of
 * {@link make}. A payload without `to` and without `data` fails at `prepare`.
 *
 * @example
 * ```ts
 * import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
 * import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
 * import type * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
 *
 * const call: EvmSubmission.EvmPayload = {
 *   to: EvmAddress.make("0x70997970c51812dc3a010c7d01b50e0d17dc79c8"),
 *   value: BigInt(1)
 * }
 *
 * // init code that deploys the 6 bytes of code after its first 12 bytes
 * const creation: EvmSubmission.EvmPayload = {
 *   data: EvmHexData.make("0x6006600c60003960066000f360006000a000")
 * }
 * ```
 *
 * @since 0.15.0
 * @category schemas
 */
export const EvmPayload = Schema.Struct({
  to: Schema.optional(EvmAddress),
  data: Schema.optional(EvmHexData),
  value: Schema.optional(Schema.BigInt)
})

/**
 * @since 0.15.0
 * @category models
 */
export type EvmPayload = typeof EvmPayload.Type

const Fees = Schema.Struct({ maxFeePerGas: Schema.BigInt, maxPriorityFeePerGas: Schema.BigInt })

/**
 * The `gas` limit and the `fees`, in wei per gas, that `EvmRelayer.estimateFees` answered for a payload.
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
 * `fees`, in wei per gas, it was signed with, which the next replacement is computed from. `contractAddress` is set
 * on the attempt of a creation: the address it deploys to, `createdAddress({ sender, nonce })`, which is the
 * `contractAddress` of its receipt. Every attempt of a submission has the same one, as a replacement keeps the nonce.
 * An attempt of a call and a filler have no such key.
 *
 * @since 0.14.0
 * @category schemas
 */
export const EvmAttempt = Schema.Struct({
  hash: EvmTransactionHash,
  signed: EvmHexData,
  nonce: Schema.BigInt,
  gas: Schema.BigInt,
  fees: Fees,
  contractAddress: Schema.optionalKey(EvmAddress)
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
  EvmPayload,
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
  /** The lane of the signer, the same for every payload: an EVM lane is always a `Counter`. */
  readonly lane: (payload: EvmPayload) => Extract<Submission.Lane<EvmSubmissionError, Services>, { _tag: "Counter" }>
  /** Signs a transfer of 0 to the zero address at `sequence`. A `Counter` lane always has `fill`. */
  readonly fill: NonNullable<Base["fill"]>
}

// geth's default `txpool.pricebump` (`core/txpool/legacypool/list.go`), which Bor, reth, Erigon and Nethermind share:
// see the header of `EvmRelayer`
const MINIMUM_REPLACEMENT_PERCENT = BigInt(110)

// A read of a proof, or `undefined` when no endpoint answers it: a block the endpoint has not reached, a state it no
// longer has (go-ethereum answers `header not found` and `missing trie node` with the code -32000), or an endpoint
// that is down. A proof with a read missing concludes nothing, and `observe` runs again at the next poll
const unlessUnanswered = <A>(read: Effect.Effect<A, EvmRpc.EvmRpcError>): Effect.Effect<A | undefined> =>
  Effect.catch(read, () => Effect.succeed(undefined))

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
 *   `EvmSimulationError`. For a creation, which has no `to`, the node estimates the init code: one that reverts, is
 *   larger than the chain allows or returns more code than the chain allows fails the same way. `prepare` then reads
 *   the code the creation would deploy with `eth_call` at the `latest` block, and fails with the reason
 *   `NoCodeDeployed` when there is none. A payload without `to` and without `data` fails with the reason
 *   `MissingInitCode`, before any request. Both simulations run on the state of the answering node: a payload that
 *   needs a contract an earlier submission creates is prepared once that submission is `Confirmed`.
 * - `sign`: signs at `sequence` with the `gas` and `fees` of `prepared`, and sends no request. Without a `sequence`
 *   it reads the pending transaction count. `previous` is not read: nothing expires on EVM, and signing the same
 *   values again gives the same transaction. The attempt of a creation holds its `contractAddress`.
 * - `broadcast`: `EvmRelayer.broadcast`, which is idempotent.
 * - `observe`: reads `EvmRelayer.fetchConfirmedNonce`, then the status of every attempt, and folds them with
 *   `Submission.observationOf`. When the confirmed nonce is above the nonce of the attempts and none of them has a
 *   receipt, it looks for the transaction that used the nonce: it finds the block where the nonce of the account
 *   passed it with `Submission.sequenceBlock` over `eth_getTransactionCount`, reads that block, and looks in it for
 *   the transaction of the account at that nonce. An attempt found there is the observation, and any other
 *   transaction is `SequenceTaken`, with its hash as `usedBy`: a creation the account sent by another way is one. A
 *   `Confirmed` creation succeeded in its block, and the observation does not read its code. A constructor that
 *   destroys its contract through a delegate call and returns code leaves none (EIP-6780), and passes `prepare`.
 *   A block that holds no such transaction, a block or a
 *   state no endpoint has, and 64 reads of the nonce without the block prove nothing: the observation stays as the
 *   statuses give it. This is the case when the nonce was used before the state history of every endpoint, 128
 *   blocks on a go-ethereum full node, until an endpoint that has that history is configured. It is also the case
 *   when an EIP-7702 authorization of the account, or a contract its delegated code creates, used the nonce: no
 *   transaction of the account holds it, and the execution is ended with `Workflow.interrupt`. After an `Included`
 *   observation given as `last`, it answers that the attempt left its block only when the block at that height no
 *   longer holds it. See
 *   [Load-balanced providers](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#load-balanced-providers).
 * - `replace`: signs the payload again at the same nonce and gas, so a creation keeps its `contractAddress`. Each
 *   fee is the fee of the last attempt times the higher of `policy.feeMultiplier` and 1.1, the least a node accepts, rounded up and at least 1 wei above, and at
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
    call: EvmPayload,
    nonce: bigint | undefined,
    gas: bigint,
    fees: EvmRelayer.EvmFees
  ) {
    const relayer = yield* EvmRelayer.EvmRelayer
    const signed = yield* relayer.sign({ signer, ...call, nonce, gas, fees })
    return {
      ...signed,
      gas,
      fees,
      ...(call.to === undefined ? { contractAddress: createdAddress({ sender: address, nonce: signed.nonce }) } : {})
    } satisfies EvmAttempt
  })

  // What the transaction that used the nonce of `attempts` proves, from the block that holds it: an attempt in a
  // block, or another transaction of the account. `confirmed` is a block where the nonce is read as used. The statuses
  // of the attempts prove nothing here, as a node behind the block of an attempt has no receipt for it. Each read
  // below is asked without a head to reach, and one that no endpoint answers gives no conclusion: a node answers a
  // block or a state it has, or none
  const nonceUse = Effect.fnUntraced(function*(
    rpc: EvmRpc.EvmRpc["Service"],
    attempts: Arr.NonEmptyReadonlyArray<EvmAttempt>,
    confirmed: bigint
  ): Effect.fn.Return<EvmObservation | undefined, EvmRpc.EvmRpcError> {
    const { nonce } = Arr.headNonEmpty(attempts)
    const number = yield* Submission.sequenceBlock({
      sequence: nonce,
      block: confirmed,
      counterAt: (block) => unlessUnanswered(rpc.request(RpcMethods.getTransactionCount, [address, block]))
    })
    if (number === undefined) return undefined
    const block = yield* unlessUnanswered(rpc.request(RpcMethods.getBlockByNumberFull, [number, true]))
    if (block === undefined || block === null || block.number !== number) return undefined
    // the block is the proof, whichever node answered it: it holds the one transaction of the account at this nonce
    const user = block.transactions.find((transaction) => transaction.from === address && transaction.nonce === nonce)
    if (user === undefined) return undefined
    if (!attempts.some(({ hash }) => hash === user.hash)) {
      return { _tag: "SequenceTaken", block: confirmed, usedBy: user.hash }
    }
    // the receipt tells whether the attempt succeeded: a node behind its block has none, and the next read asks again
    const receipt = yield* rpc.getTransactionReceipt({ hash: user.hash })
    if (receipt === null) return undefined
    return receipt.blockNumber > confirmed
      ? { _tag: "Included", hash: user.hash, block: receipt.blockNumber }
      : receipt.status === 1
      ? { _tag: "Confirmed", hash: user.hash, block: receipt.blockNumber }
      : { _tag: "Failed", hash: user.hash, block: receipt.blockNumber, reason: undefined }
  })

  // Whether the block at the height of `included` no longer holds its attempt: another block took its place. A node
  // that has no block at that height yet, as one behind the node that answered `included`, proves nothing
  const leftBlock = (
    rpc: EvmRpc.EvmRpc["Service"],
    included: { readonly hash: EvmTransactionHash; readonly block: bigint }
  ) =>
    Effect.map(
      unlessUnanswered(rpc.request(RpcMethods.getBlockHashesByNumber, [included.block, false])),
      (block) =>
        block !== undefined && block !== null && block.number === included.block &&
        !block.transactions.includes(included.hash)
    )

  // the fees of the market, or none when the node refuses to simulate `call`: its attempts can still land
  const marketFees = (relayer: EvmRelayer.EvmRelayer["Service"], call: EvmPayload) =>
    relayer.estimateFees({ address, ...call }).pipe(
      Effect.map(({ fees }) => fees),
      Effect.catchTag("EvmSimulationError", () => Effect.succeed(undefined))
    )

  return {
    schemas: {
      payload: EvmPayload,
      prepared: EvmPrepared,
      attempt: EvmAttempt,
      hash: EvmTransactionHash,
      reason: EvmFailureReason,
      observation: EvmObservation,
      error: EvmSubmissionError
    },
    lane: () => lane,
    prepare: Effect.fnUntraced(function*(payload) {
      const rpc = yield* EvmRpc.EvmRpc
      if (rpc.network.chainId !== network.chainId) {
        return yield* Effect.die(
          new Error(`EvmSubmission: made for chain ${network.chainId}, provided chain ${rpc.network.chainId}`)
        )
      }
      if (isCreationWithoutInitCode(payload)) {
        return yield* new EvmRelayer.EvmSimulationError({
          reason: new EvmRelayer.MissingInitCode(),
          cause: MISSING_INIT_CODE
        })
      }
      const prepared = yield* (yield* EvmRelayer.EvmRelayer).estimateFees({ address, ...payload })
      if (payload.to !== undefined) return prepared
      // `eth_call` of a creation answers the code it deploys (`core/state_transition.go` of go-ethereum 1.17.12, and
      // `Output::Create` of revm). A creation that leaves none still lands with status 1. The call carries the gas
      // and the fees the attempt is signed with: without them a node runs it at a gas price of 0, which a
      // constructor can read
      const code = yield* rpc.call({
        from: address,
        data: payload.data,
        value: payload.value,
        gas: prepared.gas,
        maxFeePerGas: prepared.fees.maxFeePerGas,
        maxPriorityFeePerGas: prepared.fees.maxPriorityFeePerGas,
        blockTag: "latest"
      })
      if (isEmpty(code)) {
        return yield* new EvmRelayer.EvmSimulationError({
          reason: new EvmRelayer.NoCodeDeployed(),
          cause: "the init code returns no code: the creation would succeed and deploy no contract"
        })
      }
      return prepared
    }),
    sign: ({ payload, prepared, sequence }) => signAttempt(payload, sequence, prepared.gas, prepared.fees),
    broadcast: (attempt) =>
      Effect.flatMap(EvmRelayer.EvmRelayer, (relayer) => Effect.asVoid(relayer.broadcast({ signed: attempt.signed }))),
    observe: Effect.fnUntraced(function*({ attempts, last }) {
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
      if ("hash" in observation) return observation
      const rpc = yield* EvmRpc.EvmRpc
      const next = confirmed.nonce <= Arr.headNonEmpty(attempts).nonce
        ? observation
        : (yield* nonceUse(rpc, attempts, confirmed.block)) ?? observation
      return yield* Submission.keepIncluded({ last, next, left: (included) => leftBlock(rpc, included) })
    }),
    replace: Effect.fnUntraced(function*({ attempts, payload, policy }) {
      const relayer = yield* EvmRelayer.EvmRelayer
      const last = Arr.lastNonEmpty(attempts)
      const fees = yield* replacementFees(last.fees, policy, marketFees(relayer, payload))
      return yield* signAttempt(payload, last.nonce, last.gas, fees)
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
 * reverts or for init code the chain does not allow, or when the payload is a creation without init code or one that
 * deploys no code, and an `EvmBroadcastError` of reason `InvalidTransaction` at `broadcast`, when the signed bytes
 * break a rule of the chain, so that no node holds them.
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
