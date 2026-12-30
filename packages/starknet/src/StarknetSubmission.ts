/**
 * The `Submission` of an `INVOKE` sent by one Starknet account ({@link make}) and the one of the `DEPLOY_ACCOUNT` that
 * deploys it ({@link makeDeployAccount}), over {@link StarknetRelayer.StarknetRelayer} and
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
import { deployAddress, transactionHash } from "./internal/transactionHash.ts"
import { StarknetAddress } from "./StarknetAddress.ts"
import * as StarknetNetwork from "./StarknetNetwork.ts"
import * as StarknetRelayer from "./StarknetRelayer.ts"
import * as StarknetRpc from "./StarknetRpc.ts"
import { type StarknetSigner, StarknetSignerError } from "./StarknetSigner.ts"
import type { StarknetTransaction } from "./StarknetTransaction.ts"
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

const Felts = Schema.Array(Schema.String)

/**
 * What a deployment submission sends: the `DEPLOY_ACCOUNT` of the account contract of class `classHash`, at the
 * address that `classHash`, `salt` and `constructorCalldata` give with the deployer address 0. Each value is a felt
 * as a 0x-prefixed hexadecimal string.
 *
 * @since 0.14.0
 * @category schemas
 */
export const StarknetDeployAccountSubmissionPayload = Schema.Struct({
  classHash: Schema.String,
  salt: Schema.String,
  constructorCalldata: Felts
})

/**
 * @since 0.14.0
 * @category models
 */
export type StarknetDeployAccountSubmissionPayload = typeof StarknetDeployAccountSubmissionPayload.Type

/**
 * One signed `DEPLOY_ACCOUNT` of a deployment submission, a `StarknetRelayer.StarknetSignedTransaction`: `nonce` is
 * 0, and `signed` holds the `resourceBounds` and the `tip` a replacement raises.
 *
 * @since 0.14.0
 * @category schemas
 */
export const StarknetDeployAccountSubmissionAttempt = Schema.Struct({
  hash: StarknetTransactionHash,
  nonce: Schema.BigInt,
  signed: Schema.Struct({
    type: Schema.Literal("DEPLOY_ACCOUNT"),
    chainId: StarknetNetwork.StarknetChainId,
    classHash: Schema.String,
    contractAddressSalt: Schema.String,
    constructorCalldata: Felts,
    nonce: Schema.BigInt,
    ...Fees,
    signature: Felts
  })
})

/**
 * @since 0.14.0
 * @category models
 */
export type StarknetDeployAccountSubmissionAttempt = typeof StarknetDeployAccountSubmissionAttempt.Type

/**
 * The payload deploys to another address than the one of the signer given to {@link makeDeployAccount}: `deployed` is
 * the address of the payload, `undefined` when one of its values is not a felt.
 *
 * @since 0.14.0
 * @category reasons
 */
export class AddressMismatch extends Schema.TaggedError<AddressMismatch>()("AddressMismatch", {
  signer: StarknetAddress,
  deployed: Schema.UndefinedOr(StarknetAddress)
}) {}

/**
 * The account at `address` is deployed: its nonce at the pre-confirmed block is `nonce`, above 0, which only its
 * `DEPLOY_ACCOUNT` moves from 0.
 *
 * @since 0.14.0
 * @category reasons
 */
export class AccountAlreadyDeployed extends Schema.TaggedError<AccountAlreadyDeployed>()("AccountAlreadyDeployed", {
  address: StarknetAddress,
  nonce: Schema.BigInt
}) {}

/**
 * The lane allocated `sequence`, above 0: another submission of the lane holds or used the nonce 0, the only one a
 * `DEPLOY_ACCOUNT` can use.
 *
 * @since 0.14.0
 * @category reasons
 */
export class SequenceNotZero extends Schema.TaggedError<SequenceNotZero>()("SequenceNotZero", {
  sequence: Schema.BigInt
}) {}

/**
 * A deployment submission signs nothing, for a `reason` matched with `Effect.catchReason`. Every reason is final: see
 * {@link isFinal}.
 *
 * @since 0.14.0
 * @category errors
 */
export class StarknetDeployAccountError
  extends Schema.TaggedError<StarknetDeployAccountError>()("StarknetDeployAccountError", {
    reason: Schema.Union([AddressMismatch, AccountAlreadyDeployed, SequenceNotZero])
  })
{}

/**
 * The errors of the steps of a deployment submission: the ones of {@link StarknetSubmissionError} and
 * {@link StarknetDeployAccountError}.
 *
 * @since 0.14.0
 * @category schemas
 */
export const StarknetDeployAccountSubmissionError = Schema.Union([
  ...StarknetSubmissionError.members,
  StarknetDeployAccountError
])

/**
 * @since 0.14.0
 * @category models
 */
export type StarknetDeployAccountSubmissionError = typeof StarknetDeployAccountSubmissionError.Type

/**
 * The `Submission` that {@link makeDeployAccount} returns. It has no `fill`.
 *
 * @since 0.14.0
 * @category models
 */
export interface StarknetDeployAccountSubmission extends
  Submission.Submission<
    StarknetDeployAccountSubmissionPayload,
    StarknetSubmissionPrepared,
    StarknetDeployAccountSubmissionAttempt,
    StarknetTransactionHash,
    StarknetSubmissionFailure,
    StarknetDeployAccountSubmissionError,
    StarknetRelayer.StarknetRelayer | StarknetRpc.StarknetRpc
  >
{}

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

// The `floor` of the lane of the account at `address`: its nonce at the pre-confirmed block. It dies when the provided
// `StarknetRpc` serves another network than the one the submission was built for
const floorOf = (network: StarknetNetwork.StarknetNetwork, address: StarknetAddress) =>
  Effect.gen(function*() {
    const rpc = yield* StarknetRpc.StarknetRpc
    if (rpc.network.chainId !== network.chainId) {
      return yield* Effect.die(
        new Error(`StarknetSubmission: built for ${network.chainId}, the StarknetRpc serves ${rpc.network.chainId}`)
      )
    }
    return yield* (yield* StarknetRelayer.StarknetRelayer).fetchNonce({ address })
  })

// the nonce of the account at the end of `block`: an account that is not deployed there has sent nothing
const nonceAt = (rpc: StarknetRpc.StarknetRpc["Service"], address: StarknetAddress, block: bigint) =>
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
  address: StarknetAddress,
  attempts: ReadonlyArray<{ readonly hash: StarknetTransactionHash }>,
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
    counterAt: (block) => nonceAt(rpc, address, block)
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

// the `observe` of the attempts of the account at `address`: see `make`
const observeAt = Effect.fnUntraced(function*(address: StarknetAddress, options: {
  readonly attempts: ReadonlyArray<{ readonly hash: StarknetTransactionHash }>
  readonly sequence: bigint | undefined
  readonly last?: StarknetSubmissionObservation | undefined
}) {
  const { attempts, last, sequence } = options
  const relayer = yield* StarknetRelayer.StarknetRelayer
  const statuses = yield* Effect.forEach(
    attempts,
    ({ hash }) => Effect.map(relayer.fetchTransactionStatus({ hash }), (status) => ({ hash, status })),
    { concurrency: "unbounded" }
  )
  const observation: StarknetSubmissionObservation = Submission.observationOf(statuses)
  if ("hash" in observation) return observation
  const rpc = yield* StarknetRpc.StarknetRpc
  const next = sequence === undefined
    ? observation
    : (yield* nonceUse(rpc, address, attempts, sequence)) ?? observation
  return yield* Submission.keepIncluded({ last, next, left: (included) => leftBlock(rpc, included) })
})

const broadcast = (attempt: { readonly signed: StarknetTransaction }) =>
  Effect.flatMap(
    StarknetRelayer.StarknetRelayer,
    (relayer) => Effect.asVoid(relayer.broadcast({ signed: attempt.signed }))
  )

// `CLASS_HASH_NOT_FOUND` of `starknet_addDeployAccountTransaction` in the Starknet JSON-RPC spec v0.10
// (starknet_write_api.json)
const CLASS_HASH_NOT_FOUND = 28

/**
 * Whether `error` proves that `step` can never succeed, for the `isFinal` of `TransactionWorkflow.make`, with the
 * submission of {@link make} and with the one of {@link makeDeployAccount}. It reads only what a stored error keeps.
 *
 * - `prepare`: a `StarknetSimulationError`, as the calls or the deployment revert. The execution ends with `Rejected`.
 * - `broadcast`: a `StarknetBroadcastError` of reason `ValidationFailure`, as the account contract refuses these
 *   bytes and no node holds them, and a `StarknetRpcError` of code 28 (`CLASS_HASH_NOT_FOUND`), as the class of a
 *   `DEPLOY_ACCOUNT` is not declared. The execution ends with `Abandoned`.
 * - Any step: a {@link StarknetDeployAccountError}, which no retry changes.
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
export const isFinal = (error: StarknetDeployAccountSubmissionError, step: Submission.Step): boolean => {
  if (error._tag === "StarknetDeployAccountError") return true
  if (step === "prepare") return error._tag === "StarknetSimulationError"
  if (step === "broadcast") {
    return error._tag === "StarknetBroadcastError"
      ? error.reason._tag === "ValidationFailure"
      : error._tag === "StarknetRpcError" && error.code === CLASS_HASH_NOT_FOUND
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

  const floor = floorOf(network, address)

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
    broadcast,
    observe: (options) => observeAt(address, options),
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

/**
 * Builds the `Submission` of the `DEPLOY_ACCOUNT` of the account at `signer.address` on `network`, which must be the
 * network of the provided `StarknetRpc`: `floor` dies otherwise. The address must hold STRK for the fee before the
 * broadcast, and the class must be declared. Every step needs the `StarknetRelayer` and the `StarknetRpc`, and the
 * observations and the replacement are the ones of {@link make}.
 *
 * **Steps**
 *
 * - `prepare` computes the address of the payload, with the deployer address 0
 *   ([`calculate_contract_address`](https://github.com/starkware-libs/sequencer/blob/1e9fb7a3c3aca31105a997a0f41e9928db913bc8/crates/starknet_api/src/core.rs#L324-L344)),
 *   and fails with `AddressMismatch` when it is not `signer.address`. It fails with `AccountAlreadyDeployed` when the
 *   nonce of the address at the pre-confirmed block is above 0. It then calls `estimateDeployAccountFees`, which runs
 *   the constructor without a signature and charges no fee: an address without STRK passes, and a constructor that
 *   reverts, a class that is not declared and a constructor that reads the signature fail with a
 *   `StarknetSimulationError`. OpenZeppelin and Argent accounts (0.4.0, 0.5.0) are estimated. The base class of a
 *   Braavos account (v1.2.0) is not, as its constructor reads the implementation in the signature
 *   ([`braavos_base_account.cairo`](https://github.com/myBraavos/braavos-account-cairo/blob/v1.2.0/src/presets/braavos_base_account.cairo#L69-L88)):
 *   sign it with `StarknetRelayer.signDeployAccount` and explicit `fees`.
 * - `lane` is the `Counter` of the account: its key is `starknet:<chain ID>:<address>` with the address of the
 *   payload, the key {@link make} gives for the same account, and its `floor` is `fetchNonce`. One sequencer therefore
 *   allocates the nonce 0 to the deployment and the next ones to the `INVOKE`s of the account.
 * - `sign` signs the prepared fees at the nonce 0 and sends no request. The gateway of the sequencer takes a
 *   `DEPLOY_ACCOUNT` at the nonce 0 only, for an account whose nonce is 0
 *   ([`validate_nonce`](https://github.com/starkware-libs/sequencer/blob/1e9fb7a3c3aca31105a997a0f41e9928db913bc8/crates/apollo_gateway/src/stateful_transaction_validator.rs#L245-L299)):
 *   with a sequence above 0, `sign` fails with `SequenceNotZero`. The same payload, fees and signer give the same
 *   transaction hash.
 * - `broadcast` is the relayer's: a node that already knows the hash is a success. An address that does not hold the
 *   bounds is refused with `InsufficientFunds`, which is not final: the attempt is sent again once the workflow's
 *   `rebroadcastAfter` passed, and lands once the address is funded.
 * - There is no `fill`: only the `DEPLOY_ACCOUNT` of an address can use its nonce 0, as no other transaction runs
 *   without the contract.
 *
 * **Observations**
 *
 * `observe` is the one of {@link make} at the nonce 0 of the address. The attempt that deployed the account is
 * `Confirmed`. When another `DEPLOY_ACCOUNT` of the same address is in a confirmed block, the observation is
 * `SequenceTaken`, with its hash as `usedBy`: the account is deployed, by that transaction. A `DEPLOY_ACCOUNT` is
 * never `Failed`: the sequencer does not revert it, and leaves one that fails out of its block
 * ([`is_non_revertible`](https://github.com/starkware-libs/sequencer/blob/1e9fb7a3c3aca31105a997a0f41e9928db913bc8/crates/blockifier/src/transaction/account_transaction.rs#L850-L862)).
 *
 * **Replacement**
 *
 * `replace` signs the same deployment at the nonce 0 with the fees {@link make} raises, and sends no request. The
 * mempool of the sequencer replaces by address and nonce, whatever the type of the transaction
 * ([`validate_fee_escalation`](https://github.com/starkware-libs/sequencer/blob/1e9fb7a3c3aca31105a997a0f41e9928db913bc8/crates/apollo_mempool/src/mempool.rs#L757-L790)).
 *
 * @example
 * ```ts
 * import * as Submission from "@effect-blockchain/core/Submission"
 * import type { StarknetSigner } from "@effect-blockchain/starknet/StarknetSigner"
 * import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
 * import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
 * import * as Effect from "effect/Effect"
 *
 * // the signer of the account to deploy, its class and its public key
 * declare const signer: StarknetSigner
 * declare const classHash: string
 * declare const publicKey: string
 *
 * const program = Effect.gen(function*() {
 *   const deployments = TransactionWorkflow.make({
 *     name: "StarknetDeployments",
 *     submission: StarknetSubmission.makeDeployAccount({ network: "Starknet", signer }),
 *     policy: yield* Submission.makePolicy(),
 *     isFinal: StarknetSubmission.isFinal
 *   })
 *   // an Argent account owned by one Stark key, without a guardian, deployed with its public key as salt
 *   const payload = { classHash, salt: publicKey, constructorCalldata: ["0x0", publicKey, "0x1"] }
 *   // `Confirmed` once the account is deployed: provide the layers as in the module's example
 *   return yield* deployments.workflow.execute({ key: "deploy-wallet-42", payload })
 * })
 * ```
 *
 * @since 0.14.0
 * @category constructors
 */
export const makeDeployAccount = (options: {
  readonly network: StarknetNetwork.StarknetNetworkInput
  readonly signer: StarknetSigner
}): StarknetDeployAccountSubmission => {
  const { signer } = options
  const network = StarknetNetwork.make(options.network)

  // the address the payload deploys to, `undefined` when one of its values is not a felt
  const deployedBy = (payload: StarknetDeployAccountSubmissionPayload): StarknetAddress | undefined => {
    try {
      return deployAddress({ ...payload, contractAddressSalt: payload.salt })
    } catch {
      return undefined
    }
  }

  // the relayer signs any transaction: a deployment submission only signs a `DEPLOY_ACCOUNT`
  const toAttempt = (signed: StarknetRelayer.StarknetSignedTransaction) =>
    signed.signed.type === "DEPLOY_ACCOUNT"
      ? Effect.succeed({ hash: signed.hash, nonce: signed.nonce, signed: signed.signed })
      : Effect.die(new Error("StarknetSubmission: the relayer signed a transaction that is not a DEPLOY_ACCOUNT"))

  return {
    schemas: {
      payload: StarknetDeployAccountSubmissionPayload,
      prepared: StarknetSubmissionPrepared,
      attempt: StarknetDeployAccountSubmissionAttempt,
      hash: StarknetTransactionHash,
      reason: StarknetSubmissionFailure,
      observation: StarknetSubmissionObservation,
      error: StarknetDeployAccountSubmissionError
    },
    prepare: Effect.fnUntraced(function*(payload) {
      const deployed = deployedBy(payload)
      if (deployed !== signer.address) {
        return yield* new StarknetDeployAccountError({
          reason: new AddressMismatch({ signer: signer.address, deployed })
        })
      }
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const nonce = yield* relayer.fetchNonce({ address: deployed })
      if (nonce > BigInt(0)) {
        return yield* new StarknetDeployAccountError({
          reason: new AccountAlreadyDeployed({ address: deployed, nonce })
        })
      }
      return yield* relayer.estimateDeployAccountFees({ signer, ...payload })
    }),
    // a payload that gives no address is refused by `prepare`, before any allocation
    lane: (payload) => {
      const address = deployedBy(payload) ?? signer.address
      return { _tag: "Counter", key: `starknet:${network.chainId}:${address}`, floor: floorOf(network, address) }
    },
    sign: Effect.fnUntraced(function*({ payload, prepared, sequence }) {
      if (sequence !== undefined && sequence !== BigInt(0)) {
        return yield* new StarknetDeployAccountError({ reason: new SequenceNotZero({ sequence }) })
      }
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const { resourceBounds, tip } = prepared
      return yield* toAttempt(yield* relayer.signDeployAccount({ signer, ...payload, fees: { resourceBounds, tip } }))
    }),
    broadcast,
    observe: ({ attempts, last, payload, sequence }) =>
      observeAt(deployedBy(payload) ?? signer.address, { attempts, last, sequence }),
    replace: Effect.fnUntraced(function*({ attempts, payload, policy }) {
      const fees = yield* raisedFees(Arr.lastNonEmpty(attempts).signed, policy)
      const relayer = yield* StarknetRelayer.StarknetRelayer
      return yield* toAttempt(yield* relayer.signDeployAccount({ signer, ...payload, fees }))
    })
  }
}
