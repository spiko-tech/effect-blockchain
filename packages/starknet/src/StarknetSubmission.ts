/**
 * The `Submission` of an `INVOKE` sent by one Starknet account, over {@link StarknetRelayer.StarknetRelayer} and
 * {@link StarknetRpc.StarknetRpc}, for a caller that stores each step such as the `TransactionWorkflow` of
 * `@effect-blockchain/workflow`. The steps and the observations are in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission).
 *
 * @example
 * ```ts
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import type { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
 * import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
 * import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
 * import type { StarknetSigner } from "@effect-blockchain/starknet/StarknetSigner"
 * import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
 * import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
 * import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
 * import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
 * import * as Config from "effect/Config"
 * import * as Effect from "effect/Effect"
 * import * as FetchHttpClient from "effect/http/FetchHttpClient"
 * import * as Layer from "effect/Layer"
 * import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
 *
 * declare const signer: StarknetSigner
 * declare const token: StarknetAddress
 * declare const to: StarknetAddress
 *
 * const program = Effect.gen(function*() {
 *   // a replacement offers at most 50 gwei (FRI) per unit of L2 gas, tip included
 *   const policy = yield* Submission.makePolicy({ feeCap: BigInt(50_000_000_000) })
 *   const transfers = TransactionWorkflow.make({
 *     name: "StarknetTransfers",
 *     submission: StarknetSubmission.make({ network: "Starknet", signer }),
 *     policy,
 *     isFinal: StarknetSubmission.isFinal
 *   })
 *   // an ERC-20 `transfer(recipient, amount)`, the amount being a u256 as two felts
 *   const payload = { calls: [{ contractAddress: token, entrypoint: "transfer", calldata: [to, "0x1", "0x0"] }] } as const
 *   // These layers keep their state in one process and recover nothing after a restart. Production replaces the
 *   // engine with `ClusterWorkflowEngine.layer` over SQL storage, and the sequencer with a durable one that every
 *   // runner shares: a nonce allocated twice sends two competing transactions.
 *   const TransfersLive = transfers.layer.pipe(
 *     Layer.provideMerge(WorkflowEngine.layerMemory),
 *     Layer.provide([Sequencer.layerMemory, TransactionHooks.layerNoop])
 *   )
 *   // succeeds with the outcome once the transaction is final
 *   return yield* transfers.workflow.execute({ key: "payment-42", payload }).pipe(Effect.provide(TransfersLive))
 * })
 *
 * const RpcLive = StarknetRpc.layerConfig({
 *   network: Config.succeed("Starknet"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STARKNET_RPC_URL") })])
 * })
 *
 * const main = program.pipe(
 *   Effect.provide(StarknetRelayer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
 * )
 * ```
 *
 * @since 0.12.0
 */
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import * as Arr from "effect/Array"
import * as BigInt_ from "effect/BigInt"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { hash as starknetHash } from "starknet"
import * as RpcMethods from "./internal/rpcMethods.ts"
import { transactionHash } from "./internal/transactionHash.ts"
import { StarknetAddress } from "./StarknetAddress.ts"
import * as StarknetNetwork from "./StarknetNetwork.ts"
import * as StarknetRelayer from "./StarknetRelayer.ts"
import * as StarknetRpc from "./StarknetRpc.ts"
import { type StarknetSigner, StarknetSignerError } from "./StarknetSigner.ts"
import { StarknetTransactionHash } from "./StarknetTransactionHash.ts"

/**
 * What a submission sends: the calls of one `INVOKE`, run in order by the account of the signer given to
 * {@link make}. `calldata` holds felts as 0x-prefixed hexadecimal strings.
 *
 * @since 0.13.0
 * @category schemas
 */
export const StarknetSubmissionPayload = Schema.Struct({
  calls: Schema.NonEmptyArray(Schema.Struct({
    contractAddress: StarknetAddress,
    entrypoint: Schema.String,
    calldata: Schema.Array(Schema.String)
  }))
})

/**
 * @since 0.13.0
 * @category models
 */
export type StarknetSubmissionPayload = typeof StarknetSubmissionPayload.Type

const ResourceBound = Schema.Struct({ maxAmount: Schema.BigInt, maxPricePerUnit: Schema.BigInt })

const Fees = {
  resourceBounds: Schema.Struct({ l1Gas: ResourceBound, l1DataGas: ResourceBound, l2Gas: ResourceBound }),
  tip: Schema.BigInt
}

/**
 * What `prepare` answers: the fees of `StarknetRelayer.estimateFees`, which the first attempt signs, with the node's
 * `overallFee` for that estimate in FRI.
 *
 * @since 0.12.0
 * @category schemas
 */
export const StarknetSubmissionPrepared = Schema.Struct({ ...Fees, overallFee: Schema.BigInt })

/**
 * @since 0.12.0
 * @category models
 */
export type StarknetSubmissionPrepared = typeof StarknetSubmissionPrepared.Type

/**
 * One signed `INVOKE` of a submission, a `StarknetRelayer.StarknetSignedTransaction`: `nonce` is the allocated
 * sequence, and `signed` holds the `resourceBounds` and the `tip` a replacement raises.
 *
 * @since 0.12.0
 * @category schemas
 */
export const StarknetSubmissionAttempt = Schema.Struct({
  hash: StarknetTransactionHash,
  nonce: Schema.BigInt,
  signed: Schema.Struct({
    type: Schema.Literal("INVOKE"),
    chainId: StarknetNetwork.StarknetChainId,
    senderAddress: StarknetAddress,
    calldata: Schema.Array(Schema.String),
    nonce: Schema.BigInt,
    ...Fees,
    signature: Schema.Array(Schema.String)
  })
})

/**
 * @since 0.12.0
 * @category models
 */
export type StarknetSubmissionAttempt = typeof StarknetSubmissionAttempt.Type

/**
 * Why an attempt reverted in its block: the node's revert message, `undefined` when the node gives none.
 *
 * @since 0.12.0
 * @category schemas
 */
export const StarknetSubmissionFailure = Schema.UndefinedOr(Schema.String)

/**
 * @since 0.12.0
 * @category models
 */
export type StarknetSubmissionFailure = typeof StarknetSubmissionFailure.Type

/**
 * Where the attempts of a submission stand together: see {@link make} for how each is decided. There is no `Expired`,
 * as a Starknet transaction carries no expiry.
 *
 * @since 0.12.0
 * @category schemas
 */
export const StarknetSubmissionObservation: Schema.Codec<
  Submission.Observation<StarknetTransactionHash, StarknetSubmissionFailure>,
  unknown
> = Submission.Observation({ hash: StarknetTransactionHash, reason: StarknetSubmissionFailure })

/**
 * @since 0.12.0
 * @category models
 */
export type StarknetSubmissionObservation = typeof StarknetSubmissionObservation.Type

/**
 * The errors of the steps. A `cause` is stored as its name and message only, so a stored error keeps its `_tag`, its
 * `reason` and, for a `StarknetRpcError`, its `method`, `endpoint` and `code`.
 *
 * @since 0.12.0
 * @category schemas
 */
export const StarknetSubmissionError = Schema.Union([
  StarknetRpc.StarknetRpcError,
  StarknetRelayer.StarknetBroadcastError,
  StarknetRelayer.StarknetSimulationError,
  StarknetSignerError
])

/**
 * @since 0.12.0
 * @category models
 */
export type StarknetSubmissionError = typeof StarknetSubmissionError.Type

/**
 * The `Submission` that {@link make} returns.
 *
 * @since 0.12.0
 * @category models
 */
export interface StarknetSubmission extends
  Submission.Submission<
    StarknetSubmissionPayload,
    StarknetSubmissionPrepared,
    StarknetSubmissionAttempt,
    StarknetTransactionHash,
    StarknetSubmissionFailure,
    StarknetSubmissionError,
    StarknetRelayer.StarknetRelayer | StarknetRpc.StarknetRpc
  >
{
  readonly fill: NonNullable<
    Submission.Submission<
      StarknetSubmissionPayload,
      StarknetSubmissionPrepared,
      StarknetSubmissionAttempt,
      StarknetTransactionHash,
      StarknetSubmissionFailure,
      StarknetSubmissionError,
      StarknetRelayer.StarknetRelayer | StarknetRpc.StarknetRpc
    >["fill"]
  >
}

/**
 * The smallest raise the Starknet sequencer takes to replace a transaction of its mempool, in percent of both the
 * `tip` and the `maxPricePerUnit` of `l2Gas`: see `StarknetRelayer.ReplacementUnderpriced`.
 *
 * @since 0.12.0
 * @category constants
 */
export const REPLACEMENT_PERCENT = 10

// the `tip` is a u64 and a price a u128 (`RESOURCE_BOUNDS_MAPPING` in the Starknet JSON-RPC spec v0.10)
const MAX_TIP = (BigInt(1) << BigInt(64)) - BigInt(1)
const MAX_PRICE = (BigInt(1) << BigInt(128)) - BigInt(1)

// `fee_escalation_percentage` of the sequencer's mempool: the raise is rounded up, so 0 needs none
// https://github.com/starkware-libs/sequencer/blob/1e9fb7a3c3aca31105a997a0f41e9928db913bc8/crates/apollo_mempool/src/mempool.rs#L822-L837
const minimumReplacement = (value: bigint) => value + (value * BigInt(REPLACEMENT_PERCENT) + BigInt(99)) / BigInt(100)

// the highest of the policy's raise and the sequencer's: `bumpFee` adds at least 1, which raises a tip of 0
const raise = (value: bigint, feeMultiplier: number) =>
  Effect.map(
    Submission.bumpFee(value, { feeMultiplier, feeCap: undefined }),
    (bumped) => BigInt_.max(bumped, minimumReplacement(value))
  )

type Fees = Pick<StarknetSubmissionAttempt["signed"], "resourceBounds" | "tip">

// The fees of a transaction that replaces `last` at its nonce: only the tip and the L2 gas price count. Fees above
// the cap, or clamped to their encoding, would not replace it: nothing is signed
const raisedFees = Effect.fnUntraced(function*(last: Fees, policy: Submission.Policy) {
  const { l2Gas } = last.resourceBounds
  const price = yield* raise(l2Gas.maxPricePerUnit, policy.feeMultiplier)
  const tip = yield* raise(last.tip, policy.feeMultiplier)
  if (tip > MAX_TIP || price > MAX_PRICE || (policy.feeCap !== undefined && price + tip > policy.feeCap)) {
    return yield* new Submission.Unreplaceable({ reason: new Submission.FeeCapReached() })
  }
  return { resourceBounds: { ...last.resourceBounds, l2Gas: { ...l2Gas, maxPricePerUnit: price } }, tip }
})

// The `__execute__` calldata of an `Array<Call>` (SNIP-6). Without a call the account runs nothing and its nonce is
// used
const executeCalldata = (calls: ReadonlyArray<StarknetRelayer.StarknetCall>): ReadonlyArray<string> => [
  `0x${calls.length.toString(16)}`,
  ...calls.flatMap((call) => [
    call.contractAddress,
    starknetHash.getSelectorFromName(call.entrypoint),
    `0x${call.calldata.length.toString(16)}`,
    ...call.calldata
  ])
]

const NO_BOUND = { maxAmount: BigInt(0), maxPricePerUnit: BigInt(0) }

const CONTRACT_NOT_FOUND = 20

// A read of a proof, or `undefined` when no endpoint answers it: a block the endpoint has not reached, which a node
// answers with `BLOCK_NOT_FOUND`, a state it no longer has, or an endpoint that is down. A proof with a read missing
// concludes nothing, and `observe` runs again at the next poll
const unlessUnanswered = <A>(
  read: Effect.Effect<A, StarknetRpc.StarknetRpcError>
): Effect.Effect<A | undefined> => Effect.catch(read, () => Effect.succeed(undefined))

/**
 * Whether `error` proves that `step` can never succeed, for the `isFinal` of `TransactionWorkflow.make`. It reads only
 * what a stored error keeps.
 *
 * - `prepare`: a `StarknetSimulationError`, as the calls revert. The execution ends with `Rejected`.
 * - `broadcast`: a `StarknetBroadcastError` of reason `ValidationFailure`, as the account contract refuses the
 *   signature of these bytes and no node holds them. The execution ends with `Abandoned`.
 * - No other error is final. `InvalidNonce` at `broadcast` is a used nonce, or a replacement the mempool refused
 *   when the node does not tell the two apart, and `InsufficientFunds`, `InsufficientResources` and
 *   `ReplacementUnderpriced` can pass later: the attempt stays observed and is sent again. A `StarknetRpcError` and a
 *   `StarknetSignerError` can be transient.
 *
 * @example
 * import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
 * import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
 *
 * declare const refused: StarknetRelayer.StarknetBroadcastError
 *
 * // true for a `ValidationFailure`, false for an `InvalidNonce`
 * StarknetSubmission.isFinal(refused, "broadcast")
 *
 * @since 0.12.0
 * @category errors
 */
export const isFinal = (error: StarknetSubmissionError, step: Submission.Step): boolean => {
  if (step === "prepare") return error._tag === "StarknetSimulationError"
  if (step === "broadcast") {
    return error._tag === "StarknetBroadcastError" && error.reason._tag === "ValidationFailure"
  }
  return false
}

/**
 * Builds the `Submission` of the account at `signer.address` on `network`, which must be the network of the provided
 * `StarknetRpc`: `floor` dies otherwise. One value serves one account, and every step needs the `StarknetRelayer`
 * and the `StarknetRpc`.
 *
 * **Steps**
 *
 * - `prepare` calls `estimateFees` for the calls at the account's nonce of the pre-confirmed block. Calls that revert
 *   fail with a `StarknetSimulationError`.
 * - `lane` is a `Counter` whose key is `starknet:<chain ID>:<address>` and whose `floor` is `fetchNonce`.
 * - `sign` signs the prepared fees at the allocated nonce and sends no request. Without a sequence it reads the
 *   account's nonce, as `StarknetRelayer.sign` does.
 * - `broadcast` is the relayer's: a node that already knows the hash is a success.
 * - `fill` signs an `INVOKE` that runs `fillerCalls`, by default an empty call list, which only uses the nonce. With
 *   attempts it takes the fees `replace` would offer from the last one, sends no request, and fails with
 *   `FeeCapReached` as `replace` does: give `fillerCalls` that use no more gas than an attempt. Without an attempt it
 *   prices its `INVOKE` with `starknet_estimateFee` and `StarknetRelayer.defaultFees`, and `prepared` is not read.
 *   OpenZeppelin and Argent accounts (0.4.0, 0.5.0) run an empty call list. A Braavos account (v1.2.0) refuses it, as
 *   its `__validate__` reads the first call
 *   ([`_assert_valid_etd_call`](https://github.com/myBraavos/braavos-account-cairo/blob/v1.2.0/src/presets/braavos_account.cairo#L414)):
 *   a node that runs `__validate__` before it takes a transaction answers `ValidationFailure` to the broadcast, and
 *   one that does not, as Madara 0.11.0-alpha.9, takes the filler and drops it when it builds a block. Either way the
 *   nonce stays unused. For such an account, give `fillerCalls` one call that changes nothing, as a transfer of 0
 *   STRK to the account itself.
 *
 * **Observations**
 *
 * `observe` reads `fetchTransactionStatus` for every attempt and folds them with `Submission.observationOf`. While no
 * attempt is in a block, it reads `fetchConfirmedNonce`. With a nonce above the sequence, it looks for the transaction
 * that used the sequence: it finds the block where the nonce of the account passed it with `Submission.sequenceBlock`
 * over `starknet_getNonce`, reads that block with `starknet_getBlockWithReceipts`, and looks in it for the
 * transaction of the account at that nonce. An attempt found there is the observation, and any other transaction is
 * `SequenceTaken`, with its hash as `usedBy`. A block that holds no such transaction, a block or a state no endpoint
 * has, and 64 reads of the nonce without the block prove nothing: the observation stays as the statuses give it. A
 * reverted attempt is `Failed` and has used its nonce. A transaction the sequencer drops is `NotFound`. After an
 * `Included` observation given as `last`, `observe` answers that the attempt left its block only when the block at
 * that height no longer holds it. See
 * [Load-balanced providers](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#load-balanced-providers).
 *
 * **Replacement**
 *
 * `replace` signs the same calls at the nonce of the last attempt, so at most one attempt lands, and sends no
 * request. It multiplies both the `tip` and the `maxPricePerUnit` of `l2Gas` of the last attempt by
 * `policy.feeMultiplier`, rounded up, and raises each by at least {@link REPLACEMENT_PERCENT} percent and by at least
 * 1 FRI: a `tip` of 0 becomes 1. The other bounds are kept. `policy.feeCap` bounds the sum of that
 * `maxPricePerUnit` and that `tip`, the most an attempt pays per unit of L2 gas, in FRI: above it, or above what
 * the protocol can encode, `replace` fails with an `Unreplaceable` of reason `FeeCapReached`. The account must hold
 * the raised bounds in STRK.
 *
 * A node refuses a replacement it does not take with `ReplacementUnderpriced`, or with `InvalidNonce` as it does a
 * used nonce when it does not say that its mempool holds the nonce. Neither error ends anything: the attempt is
 * observed with the others, which names the one that lands or answers `SequenceTaken`.
 *
 * @since 0.12.0
 * @category constructors
 */
export const make = (options: {
  readonly network: StarknetNetwork.StarknetNetworkInput
  readonly signer: StarknetSigner
  /**
   * The calls of the `INVOKE` that `fill` signs. It defaults to no call.
   *
   * @since 0.13.0
   */
  readonly fillerCalls?: ReadonlyArray<StarknetRelayer.StarknetCall> | undefined
}): StarknetSubmission => {
  const { signer } = options
  const address = signer.address
  const network = StarknetNetwork.make(options.network)

  // the relayer signs any transaction: a submission only signs an `INVOKE`
  const toAttempt = (signed: StarknetRelayer.StarknetSignedTransaction) =>
    signed.signed.type === "INVOKE"
      ? Effect.succeed({ hash: signed.hash, nonce: signed.nonce, signed: signed.signed })
      : Effect.die(new Error("StarknetSubmission: the relayer signed a transaction that is not an INVOKE"))

  const floor = Effect.gen(function*() {
    const rpc = yield* StarknetRpc.StarknetRpc
    if (rpc.network.chainId !== network.chainId) {
      return yield* Effect.die(
        new Error(`StarknetSubmission: built for ${network.chainId}, the StarknetRpc serves ${rpc.network.chainId}`)
      )
    }
    return yield* (yield* StarknetRelayer.StarknetRelayer).fetchNonce({ address })
  })

  // the nonce of the account at the end of `block`: an account that is not deployed there has sent nothing
  const nonceAt = (rpc: StarknetRpc.StarknetRpc["Service"], block: bigint) =>
    rpc.request(RpcMethods.getNonce, { block_id: { block_number: block }, contract_address: address }).pipe(
      Effect.catchIf(
        (error) =>
          JsonRpc.errorsOf(error).some((each) =>
            each instanceof StarknetRpc.StarknetRpcError && each.code === CONTRACT_NOT_FOUND
          ),
        () => Effect.succeed(BigInt(0))
      ),
      unlessUnanswered
    )

  // What the transaction that used `sequence` proves, from the block that holds it: an attempt in a block, or another
  // transaction of the account. The statuses of the attempts prove nothing here, as a node behind the block of an
  // attempt does not know it. Each read below is asked without a head to reach, and one that no endpoint answers
  // gives no conclusion: a node answers a block or a state it has, or `BLOCK_NOT_FOUND`
  const nonceUse = Effect.fnUntraced(function*(
    rpc: StarknetRpc.StarknetRpc["Service"],
    attempts: ReadonlyArray<StarknetSubmissionAttempt>,
    sequence: bigint
  ): Effect.fn.Return<
    StarknetSubmissionObservation | undefined,
    StarknetRpc.StarknetRpcError,
    StarknetRelayer.StarknetRelayer
  > {
    const confirmed = yield* (yield* StarknetRelayer.StarknetRelayer).fetchConfirmedNonce({ address })
    if (confirmed.nonce <= sequence) return undefined
    const number = yield* Submission.sequenceBlock({
      sequence,
      block: confirmed.block,
      counterAt: (block) => nonceAt(rpc, block)
    })
    if (number === undefined) return undefined
    const block = yield* unlessUnanswered(
      rpc.request(RpcMethods.getBlockSequenceUses, { block_id: { block_number: number } })
    )
    if (block === undefined || block.block_number !== number) return undefined
    // the block is the proof, whichever node answered it: it holds the one transaction of the account at this nonce.
    // The deployment of the account uses its nonce 0 and has no `sender_address`
    const user = block.transactions.find(({ receipt, transaction }) =>
      transaction.nonce === sequence &&
      (transaction.sender_address === address ||
        (transaction.type === "DEPLOY_ACCOUNT" && receipt.contract_address === address))
    )
    if (user === undefined) return undefined
    const hash = user.receipt.transaction_hash
    if (!attempts.some((attempt) => attempt.hash === hash)) {
      return { _tag: "SequenceTaken", block: confirmed.block, usedBy: hash }
    }
    return user.receipt.execution_status === "REVERTED"
      ? { _tag: "Failed", hash, block: number, reason: user.receipt.revert_reason }
      : { _tag: "Confirmed", hash, block: number }
  })

  // Whether the block at the height of `included` no longer holds its attempt: another block took its place. A node
  // that has no block at that height yet, as one behind the node that answered `included`, proves nothing
  const leftBlock = (
    rpc: StarknetRpc.StarknetRpc["Service"],
    included: { readonly hash: StarknetTransactionHash; readonly block: bigint }
  ) =>
    Effect.map(
      unlessUnanswered(rpc.request(RpcMethods.getBlockWithTxHashes, { block_id: { block_number: included.block } })),
      (block) =>
        block !== undefined && block.blockNumber === included.block && !block.transactions.includes(included.hash)
    )

  return {
    schemas: {
      payload: StarknetSubmissionPayload,
      prepared: StarknetSubmissionPrepared,
      attempt: StarknetSubmissionAttempt,
      hash: StarknetTransactionHash,
      reason: StarknetSubmissionFailure,
      observation: StarknetSubmissionObservation,
      error: StarknetSubmissionError
    },
    prepare: (payload) =>
      Effect.flatMap(
        StarknetRelayer.StarknetRelayer,
        (relayer) => relayer.estimateFees({ address, calls: payload.calls })
      ),
    lane: () => ({ _tag: "Counter", key: `starknet:${network.chainId}:${address}`, floor }),
    sign: Effect.fnUntraced(function*({ payload, prepared, sequence }) {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const { resourceBounds, tip } = prepared
      return yield* toAttempt(
        yield* relayer.sign({ signer, calls: payload.calls, nonce: sequence, fees: { resourceBounds, tip } })
      )
    }),
    broadcast: (attempt) =>
      Effect.flatMap(
        StarknetRelayer.StarknetRelayer,
        (relayer) => Effect.asVoid(relayer.broadcast({ signed: attempt.signed }))
      ),
    observe: Effect.fnUntraced(function*({ attempts, last, sequence }) {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const statuses = yield* Effect.forEach(
        attempts,
        ({ hash }) => Effect.map(relayer.fetchTransactionStatus({ hash }), (status) => ({ hash, status })),
        { concurrency: "unbounded" }
      )
      const observation: StarknetSubmissionObservation = Submission.observationOf(statuses)
      if ("hash" in observation) return observation
      const rpc = yield* StarknetRpc.StarknetRpc
      const next = sequence === undefined ? observation : (yield* nonceUse(rpc, attempts, sequence)) ?? observation
      return yield* Submission.keepIncluded({ last, next, left: (included) => leftBlock(rpc, included) })
    }),
    replace: Effect.fnUntraced(function*({ attempts, payload, policy }) {
      const last = Arr.lastNonEmpty(attempts)
      const fees = yield* raisedFees(last.signed, policy)
      const relayer = yield* StarknetRelayer.StarknetRelayer
      return yield* toAttempt(yield* relayer.sign({ signer, calls: payload.calls, nonce: last.nonce, fees }))
    }),
    fill: Effect.fnUntraced(function*({ attempts, policy, sequence }) {
      const rpc = yield* StarknetRpc.StarknetRpc
      const draft = {
        type: "INVOKE" as const,
        chainId: rpc.network.chainId,
        senderAddress: address,
        calldata: executeCalldata(options.fillerCalls ?? []),
        nonce: sequence
      }
      const last = attempts[attempts.length - 1]
      let fees: Fees
      if (last === undefined) {
        // the estimate refuses a nonce that is not the account's next one, and the fees do not depend on it
        const nonce = yield* (yield* StarknetRelayer.StarknetRelayer).fetchNonce({ address })
        const unbounded = { resourceBounds: { l1Gas: NO_BOUND, l1DataGas: NO_BOUND, l2Gas: NO_BOUND }, tip: BigInt(0) }
        const [estimate] = yield* rpc.estimateFee({
          transactions: [{ ...draft, ...unbounded, nonce, signature: [] }],
          skipValidate: true,
          blockTag: "pre_confirmed"
        })
        fees = StarknetRelayer.defaultFees(estimate)
      } else {
        // the bounds of an attempt cover an `INVOKE` that runs no call
        fees = yield* raisedFees(last.signed, policy)
      }
      const unsigned = { ...draft, resourceBounds: fees.resourceBounds, tip: fees.tip }
      const hash = yield* Effect.try({
        try: () => transactionHash(unsigned),
        catch: (cause) => new StarknetSignerError({ cause })
      })
      const signature = yield* signer.signTransaction(unsigned)
      return { hash, nonce: sequence, signed: { ...unsigned, signature } }
    })
  }
}
