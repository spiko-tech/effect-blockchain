/**
 * The Solana JSON-RPC methods over an ordered list of endpoints with fallback, one request per call. Every JSON
 * integer of a reply is read as an exact `bigint`, so lamport amounts above 2^53 are never rounded. The fallback
 * rules and the error reasons are described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#endpoint-fallback).
 *
 * @example
 * ```ts
 * import type { SolanaAddress } from "@effect-blockchain/solana/SolanaAddress"
 * import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
 * import * as Effect from "effect/Effect"
 *
 * declare const address: SolanaAddress
 *
 * // the 10 latest finalized transactions touching `address`
 * const latest = Effect.gen(function*() {
 *   const rpc = yield* SolanaRpc.SolanaRpc
 *   const signatures = yield* rpc.getSignaturesForAddress({ address, limit: 10, commitment: "finalized" })
 *   return yield* Effect.forEach(signatures, ({ signature }) =>
 *     rpc.getTransaction({ signature, commitment: "finalized" }))
 * })
 * ```
 *
 * @since 0.1.0
 */
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import {
  SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_CLEANED_UP,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_NOT_AVAILABLE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_STATUS_NOT_AVAILABLE_YET,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_KEY_EXCLUDED_FROM_SECONDARY_INDEX,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_SLOT_SKIPPED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_UNREACHABLE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE
} from "@solana/kit"
import type * as Arr from "effect/Array"
import * as BigInt_ from "effect/BigInt"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as BigIntJson from "./internal/bigIntJson.ts"
import * as RpcMethods from "./internal/rpcMethods.ts"
import type { SolanaAddress } from "./SolanaAddress.ts"
import * as SolanaNetwork from "./SolanaNetwork.ts"
import type { SolanaGenesisHash } from "./SolanaNetwork.ts"
import type { SolanaTransactionHash } from "./SolanaTransactionHash.ts"
import type { SolanaWireTransaction } from "./SolanaWireTransaction.ts"

/**
 * A JSON-RPC endpoint. The `name` is shown in errors and spans, the `url` is never logged.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaRpcEndpoint {
  readonly name: string
  readonly url: Redacted.Redacted<string>
}

/**
 * A failed call, with a {@link JsonRpc.Reason} as `reason`.
 *
 * On Solana, `Unavailable` includes the codes 429, -32603, -32005 and -32019, `Lagging` a `minContextSlot` not reached
 * or a block not available yet, and `Pruned` a cleaned-up or skipped slot or a `getTransaction` returning `null`.
 *
 * @since 0.1.0
 * @category errors
 */
export class SolanaRpcError extends Schema.TaggedError<SolanaRpcError>()("SolanaRpcError", {
  reason: JsonRpc.Reason,
  method: Schema.String,
  endpoint: Schema.String,
  code: Schema.optional(Schema.Number),
  cause: Schema.Defect()
}) {
  /**
   * @since 0.1.0
   */
  override get message(): string {
    return `${this.method} failed on ${this.endpoint}: ${this.reason._tag}${
      this.code === undefined ? "" : ` (${this.code})`
    }`
  }
}

/**
 * The commitment a read waits for. `processed` is left out: a processed block can still be dropped.
 *
 * @since 0.1.0
 * @category models
 */
export type SolanaCommitment = "confirmed" | "finalized"

/**
 * One `getSignaturesForAddress` page: signatures touching `address`, newest first, older than `before` and newer than
 * `until` when given, at most `limit` (the node's default and maximum is 1000).
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaSignaturesQuery {
  readonly address: SolanaAddress
  readonly before?: SolanaTransactionHash | undefined
  readonly until?: SolanaTransactionHash | undefined
  readonly limit?: number | undefined
  readonly commitment: SolanaCommitment
  /**
   * An endpoint that honours it answers `Lagging` until it has reached this slot. Some providers ignore it and answer
   * from wherever they are, so a caller that needs the guarantee checks the head itself, e.g. with `getSlot`.
   */
  readonly minContextSlot?: bigint | undefined
}

/**
 * A `getSignaturesForAddress` entry. `blockTime` is a Unix timestamp in seconds, `null` when the node does not know
 * it. `err` is the raw transaction error as JSON (integers as decimal strings), `null` when the transaction succeeded.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaSignatureInfo {
  readonly signature: SolanaTransactionHash
  readonly slot: bigint
  readonly blockTime: bigint | null
  readonly err: Schema.Json
  readonly memo: string | null
}

/**
 * The `getTransaction` encodings. `base64` is the signed wire transaction, for the `@solana/kit` decoders (e.g.
 * `getTransactionDecoder`, which decodes version 1 in `@solana/kit` 8.6.0, where `TransactionVersion` is
 * `'legacy' | 0 | 1`) and for storing the exact bytes. `json` splits it into signatures, account keys and compiled
 * instructions; `jsonParsed` is not offered, as its shape depends on the programs the node knows.
 *
 * @since 0.1.0
 * @category models
 */
export type SolanaTransactionEncoding = "base64" | "json"

/**
 * A compiled instruction of a `json` transaction: `programIdIndex` and `accounts` index the message's account keys,
 * followed by the addresses loaded from the lookup tables (writable then readonly), and `data` is base58.
 *
 * @since 0.1.0
 * @category models
 */
export type SolanaCompiledInstruction = {
  readonly programIdIndex: number
  readonly accounts: ReadonlyArray<number>
  readonly data: string
}

/**
 * A `json` transaction. `addressTableLookups` is absent from legacy and version 1 transactions, and every other message
 * field (`transactionConfig` on version 1) is kept as raw JSON, integers as decimal strings.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaJsonTransaction {
  readonly signatures: ReadonlyArray<SolanaTransactionHash>
  readonly message: {
    readonly accountKeys: ReadonlyArray<SolanaAddress>
    readonly header: {
      readonly numRequiredSignatures: number
      readonly numReadonlySignedAccounts: number
      readonly numReadonlyUnsignedAccounts: number
    }
    readonly recentBlockhash: string
    readonly instructions: ReadonlyArray<SolanaCompiledInstruction>
    readonly addressTableLookups?: ReadonlyArray<{
      readonly accountKey: SolanaAddress
      readonly writableIndexes: ReadonlyArray<number>
      readonly readonlyIndexes: ReadonlyArray<number>
    }>
    readonly [field: string]: SolanaRpcJson | undefined
  }
}

/**
 * The `transaction` of a `getTransaction` result, by encoding: the base64 wire transaction or a
 * {@link SolanaJsonTransaction}.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaEncodedTransaction {
  readonly base64: string
  readonly json: SolanaJsonTransaction
}

/**
 * JSON as the node writes it, with every integer read as a `bigint` so that u64 values stay exact.
 *
 * @since 0.3.0
 * @category models
 */
export type SolanaRpcJson =
  | null
  | boolean
  | string
  | number
  | bigint
  | ReadonlyArray<SolanaRpcJson>
  | { readonly [key: string]: SolanaRpcJson }

/**
 * An instruction a program invoked through a cross-program invocation, compiled like a {@link SolanaCompiledInstruction}.
 * `stackHeight` is 2 for an instruction invoked by a top-level one, and so on, `null` on transactions recorded before the
 * node tracked it.
 *
 * @since 0.3.0
 * @category models
 */
export type SolanaInnerInstruction = {
  readonly programIdIndex: number
  readonly accounts: ReadonlyArray<number>
  readonly data: string
  readonly stackHeight: number | null
}

/**
 * The token balance of an account in a transaction: `accountIndex` follows the account keys, then the loaded addresses.
 * `uiTokenAmount` types the exact `amount` in base units and the mint's `decimals`, and keeps its other fields
 * (`uiAmount`, `uiAmountString`) as raw JSON.
 *
 * @since 0.3.0
 * @category models
 */
export type SolanaTokenBalance = {
  readonly accountIndex: number
  readonly mint: SolanaAddress
  readonly owner?: SolanaAddress
  readonly programId?: SolanaAddress
  readonly uiTokenAmount: SolanaTokenAmount
}

/**
 * The status meta of a transaction. `err` is the raw transaction error as JSON (integers as decimal strings), `null`
 * when it succeeded. `preBalances` and `postBalances` follow the account keys, then `loadedAddresses` (absent from
 * transactions older than versioned transactions). `innerInstructions`, `preTokenBalances` and `postTokenBalances`
 * are absent or `null` when the node did not record them. Every other field (`logMessages`, `computeUnitsConsumed`,
 * `rewards`...) is kept as raw JSON, integers as decimal strings.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaTransactionMeta {
  readonly err: Schema.Json
  readonly fee: bigint
  readonly preBalances: ReadonlyArray<bigint>
  readonly postBalances: ReadonlyArray<bigint>
  readonly loadedAddresses?: {
    readonly writable: ReadonlyArray<SolanaAddress>
    readonly readonly: ReadonlyArray<SolanaAddress>
  }
  readonly innerInstructions?:
    | ReadonlyArray<{
      readonly index: number
      readonly instructions: ReadonlyArray<SolanaInnerInstruction>
    }>
    | null
  readonly preTokenBalances?: ReadonlyArray<SolanaTokenBalance> | null
  readonly postTokenBalances?: ReadonlyArray<SolanaTokenBalance> | null
  readonly [field: string]: SolanaRpcJson | undefined
}

/**
 * A `getTransaction` result. `transaction` follows the requested encoding (see {@link SolanaEncodedTransaction}).
 * `meta` is `null` when the node does not have it.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaTransactionInfo<Encoding extends SolanaTransactionEncoding = "base64"> {
  readonly slot: bigint
  readonly blockTime: bigint | null
  readonly transaction: SolanaEncodedTransaction[Encoding]
  readonly meta: SolanaTransactionMeta | null
}

/**
 * A `getBalance` result: the lamports of the account (`value`) at the context `slot`.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaBalance {
  readonly slot: bigint
  readonly value: bigint
}

/**
 * A `getTokenAccountsByOwner` entry: the token account at `pubkey`, without its data. `owner` is its token program and
 * `lamports` its balance, every other field (`executable`, `rentEpoch`, `space`...) is kept as raw JSON, integers as
 * decimal strings.
 *
 * @since 0.4.0
 * @category models
 */
export interface SolanaTokenAccount {
  readonly pubkey: SolanaAddress
  readonly account: {
    readonly owner: SolanaAddress
    readonly lamports: bigint
    readonly [field: string]: SolanaRpcJson
  }
}

/**
 * A `getTokenAccountsByOwner` result: the token accounts (`value`) at the context `slot`.
 *
 * @since 0.4.0
 * @category models
 */
export interface SolanaTokenAccounts {
  readonly slot: bigint
  readonly value: ReadonlyArray<SolanaTokenAccount>
}

/**
 * The `getAccountInfo` encodings of the account data.
 *
 * @since 0.5.0
 * @category models
 */
export type SolanaAccountEncoding = "base64" | "jsonParsed"

/**
 * The `data` of an account, by encoding: the `[data, "base64"]` tuple, or the node's parsed account as raw JSON
 * (integers as decimal strings). With `jsonParsed`, a node without a parser for the owner program answers the base64
 * tuple, see `encode_ui_account` in https://github.com/anza-xyz/agave/blob/master/account-decoder/src/lib.rs.
 *
 * @since 0.5.0
 * @category models
 */
export interface SolanaAccountData {
  readonly base64: readonly [data: string, encoding: "base64"]
  readonly jsonParsed: Schema.Json
}

/**
 * An account: its owner program, its balance in lamports, whether it holds a program, and its `data` in the requested
 * encoding. Every other field (`rentEpoch`, `space`...) is kept as raw JSON, integers as decimal strings.
 *
 * @since 0.5.0
 * @category models
 */
export interface SolanaAccount<Encoding extends SolanaAccountEncoding = SolanaAccountEncoding> {
  readonly owner: SolanaAddress
  readonly lamports: bigint
  readonly executable: boolean
  readonly data: SolanaAccountData[Encoding]
  readonly [field: string]: SolanaRpcJson
}

/**
 * A `getAccountInfo` result: the account (`value`) at the context `slot`, `null` when the address holds none.
 *
 * @since 0.5.0
 * @category models
 */
export interface SolanaAccountInfo<Encoding extends SolanaAccountEncoding = SolanaAccountEncoding> {
  readonly slot: bigint
  readonly value: SolanaAccount<Encoding> | null
}

/**
 * A `getEpochInfo` result: the `absoluteSlot` and `blockHeight` of one bank of the answering endpoint, and where that
 * slot stands in its `epoch` (`slotIndex` of `slotsInEpoch`).
 *
 * @since 0.3.0
 * @category models
 */
export interface SolanaEpochInfo {
  readonly epoch: bigint
  readonly slotIndex: bigint
  readonly slotsInEpoch: bigint
  readonly absoluteSlot: bigint
  readonly blockHeight: bigint
}

/**
 * Why an instruction failed, as the node returns it: the variant's name (`"ProgramFailedToComplete"`), the program's
 * own error code (`{ Custom: 6001 }`), or any other variant carrying data as raw JSON (integers as decimal strings).
 *
 * @since 0.2.0
 * @category models
 */
export type SolanaInstructionError =
  | string
  | { readonly Custom: number }
  | { readonly [variant: string]: Schema.Json }

/**
 * Why a transaction failed, as the node returns it: the variant's name (`"BlockhashNotFound"`), the failing
 * instruction's index and error (`{ InstructionError: [2, { Custom: 6001 }] }`), or any other variant carrying data
 * as raw JSON (integers as decimal strings).
 *
 * @since 0.2.0
 * @category models
 */
export type SolanaTransactionError =
  | string
  | { readonly InstructionError: readonly [index: number, error: SolanaInstructionError] }
  | { readonly [variant: string]: Schema.Json }

/**
 * A `getSignatureStatuses` entry: the `slot` holding the transaction, its `err` (`null` when it succeeded) and the
 * commitment its block has reached. `confirmations` counts the blocks built on it, `null` once it is finalized.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaSignatureStatus {
  readonly slot: bigint
  readonly confirmations: number | null
  readonly err: SolanaTransactionError | null
  readonly confirmationStatus: "processed" | "confirmed" | "finalized" | null
}

/**
 * A `getSignatureStatuses` result: one entry of `value` per signature, in order, `null` for a signature the endpoint
 * does not know, as seen at the context `slot`.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaSignatureStatuses {
  readonly slot: bigint
  readonly value: ReadonlyArray<SolanaSignatureStatus | null>
}

/**
 * What one endpoint knows of a signature at the context `slot`. `value` is its status, `null` when the endpoint does
 * not know it. `lowestSlot` is then the highest of `getFirstAvailableBlock` and `minimumLedgerSlot`, both read after
 * the status: the endpoint's own ledger held every slot from `lowestSlot` to `slot` when it answered `null`. It is
 * `undefined` with a status.
 *
 * `finalizedSlot` is the endpoint's finalized slot, read before the status. `slot` is the slot of a processed bank,
 * which can sit on a fork that is later dropped: only `finalizedSlot` proves which blocks the endpoint had searched
 * on the chain that stays.
 *
 * Agave searches a signature from its first available block on (`get_transaction_status_with_counter` in
 * https://github.com/anza-xyz/agave/blob/v3.1.10/ledger/src/blockstore.rs). `getFirstAvailableBlock` alone can be
 * the first block of a long-term storage, whose failed lookup reads as an unknown signature (`get_signature_statuses`
 * in https://github.com/anza-xyz/agave/blob/v3.1.10/rpc/src/rpc.rs), so `minimumLedgerSlot` bounds it to the ledger.
 *
 * @since 0.14.0
 * @category models
 */
export interface SolanaRetainedSignatureStatus {
  readonly slot: bigint
  readonly finalizedSlot: bigint
  readonly value: SolanaSignatureStatus | null
  readonly lowestSlot: bigint | undefined
}

/**
 * A `getLatestBlockhash` result at the context `slot`: a transaction signed with `blockhash` can land while the block
 * height is at most `lastValidBlockHeight`.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaLatestBlockhash {
  readonly slot: bigint
  readonly blockhash: string
  readonly lastValidBlockHeight: bigint
}

/**
 * A `simulateTransaction` result at the context `slot`: `err` is `null` when the transaction would succeed, `logs` the
 * program logs and `unitsConsumed` the compute units used, both `null` when the simulation did not run.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaSimulation {
  readonly slot: bigint
  readonly err: SolanaTransactionError | null
  readonly logs: ReadonlyArray<string> | null
  readonly unitsConsumed: bigint | null
}

/**
 * A `getRecentPrioritizationFees` entry: the lowest compute unit price, in micro-lamports, of a transaction that
 * landed in `slot` and locked the queried accounts. It is 0 for a slot where such a transaction paid none.
 *
 * @since 0.2.0
 * @category models
 */
export interface SolanaPrioritizationFee {
  readonly slot: bigint
  readonly prioritizationFee: bigint
}

/**
 * A reply read at a context slot: the `value` the node had at `slot`.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaAtSlot<A> {
  readonly slot: bigint
  readonly value: A
}

/**
 * An amount of a token: the exact `amount` in base units and the mint's `decimals`. Every other field (`uiAmount`,
 * `uiAmountString`) is kept as raw JSON.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaTokenAmount {
  readonly amount: bigint
  readonly decimals: number
  readonly [field: string]: SolanaRpcJson
}

/**
 * What a `getBlock` reply lists: every transaction with its meta, their signatures only, or neither.
 *
 * @since 0.11.0
 * @category models
 */
export type SolanaTransactionDetails = "full" | "signatures" | "none"

/**
 * A reward credited by a block: `lamports` is the change of the balance (negative for a burnt fee), `postBalance` the
 * balance after it. `rewardType` is `Fee`, `Rent`, `Staking` or `Voting`, `commission` is set on vote and staking
 * rewards.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaReward {
  readonly pubkey: SolanaAddress
  readonly lamports: bigint
  readonly postBalance: bigint
  readonly rewardType: string | null
  readonly commission?: number | null
}

/**
 * A transaction of a `getBlock` reply: the base64 wire `transaction`, its meta (`null` when the node does not have it)
 * and its `version`, `legacy` or a number.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaBlockTransaction {
  readonly transaction: string
  readonly meta: SolanaTransactionMeta | null
  readonly version?: "legacy" | number
}

/**
 * A `getBlock` result. `transactions` is set with `transactionDetails: "full"`, `signatures` with `"signatures"`, and
 * `rewards` unless they were left out. `blockTime` and `blockHeight` are `null` when the node does not know them.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaBlock {
  readonly blockhash: string
  readonly previousBlockhash: string
  readonly parentSlot: bigint
  readonly blockTime: bigint | null
  readonly blockHeight: bigint | null
  readonly transactions?: ReadonlyArray<SolanaBlockTransaction>
  readonly signatures?: ReadonlyArray<SolanaTransactionHash>
  readonly rewards?: ReadonlyArray<SolanaReward>
}

/**
 * A `getBlockCommitment` result: the stake, in lamports, that voted on the block at each depth of the lockout tower
 * (`null` for a block the node does not know), out of the `totalStake` of the current epoch.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaBlockCommitment {
  readonly commitment: ReadonlyArray<bigint> | null
  readonly totalStake: bigint
}

/**
 * A `getBlockProduction` value: for each validator identity, its `[leaderSlots, blocksProduced]` over `range`.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaBlockProduction {
  readonly byIdentity: { readonly [identity: SolanaAddress]: readonly [leaderSlots: bigint, blocksProduced: bigint] }
  readonly range: { readonly firstSlot: bigint; readonly lastSlot: bigint }
}

/**
 * A `getHighestSnapshotSlot` result: the slot of the node's highest full snapshot, and of its highest incremental one
 * on top of it when it has one.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaSnapshotSlots {
  readonly full: bigint
  readonly incremental?: bigint | null
}

/**
 * A `getRecentPerformanceSamples` entry: the transactions and slots processed in the `samplePeriodSecs` seconds
 * before `slot`.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaPerformanceSample {
  readonly slot: bigint
  readonly numTransactions: bigint
  readonly numNonVoteTransactions: bigint
  readonly numSlots: bigint
  readonly samplePeriodSecs: number
}

/**
 * A `getLeaderSchedule` result: for each validator identity, the slots it leads, as indexes in the epoch.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaLeaderSchedule {
  readonly [identity: SolanaAddress]: ReadonlyArray<number>
}

/**
 * A `getProgramAccounts` filter: the account data is `dataSize` bytes long, holds `bytes` (base58 by default) at
 * `offset`, or is a valid token account (`tokenAccountState`). An account is returned when it passes every filter.
 *
 * @since 0.11.0
 * @category models
 */
export type SolanaAccountFilter =
  | { readonly dataSize: number }
  | {
    readonly memcmp: {
      readonly offset: number
      readonly bytes: string
      readonly encoding?: "base58" | "base64" | undefined
    }
  }
  | "tokenAccountState"

/**
 * A `getProgramAccounts` entry: the account at `pubkey`.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaProgramAccount<Encoding extends SolanaAccountEncoding = SolanaAccountEncoding> {
  readonly pubkey: SolanaAddress
  readonly account: SolanaAccount<Encoding>
}

/**
 * A `getLargestAccounts` entry: the account at `address` and its lamports.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaAccountBalance {
  readonly address: SolanaAddress
  readonly lamports: bigint
}

/**
 * A `getTokenLargestAccounts` entry: the token account at `address` and its balance.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaTokenAccountBalance extends SolanaTokenAmount {
  readonly address: SolanaAddress
}

/**
 * A `getVersion` result: the node's software version and the identifier of its feature set, `null` when it gives none.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaVersion {
  readonly solanaCore: string
  readonly featureSet: number | null
}

/**
 * A `getClusterNodes` entry: a node of the cluster by its identity `pubkey`. Every other field (its gossip, TPU and
 * RPC addresses, `version`, `featureSet`, `shredVersion`...) is kept as raw JSON.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaClusterNode {
  readonly pubkey: SolanaAddress
  readonly [field: string]: SolanaRpcJson
}

/**
 * A `getEpochSchedule` result, from the genesis config: epochs grow from `MINIMUM_SLOTS_PER_EPOCH` up to
 * `slotsPerEpoch` while `warmup` lasts, until `firstNormalEpoch` at `firstNormalSlot`.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaEpochSchedule {
  readonly slotsPerEpoch: bigint
  readonly leaderScheduleSlotOffset: bigint
  readonly warmup: boolean
  readonly firstNormalEpoch: bigint
  readonly firstNormalSlot: bigint
}

/**
 * A `getSupply` value, in lamports. `nonCirculatingAccounts` is empty with `excludeNonCirculatingAccountsList`.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaSupply {
  readonly total: bigint
  readonly circulating: bigint
  readonly nonCirculating: bigint
  readonly nonCirculatingAccounts: ReadonlyArray<SolanaAddress>
}

/**
 * A vote account of `getVoteAccounts`. `activatedStake` is in lamports, `epochCredits` lists
 * `[epoch, credits, previousCredits]` for its latest epochs, and `epochVoteAccount` says whether it is staked for the
 * current epoch.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaVoteAccount {
  readonly votePubkey: SolanaAddress
  readonly nodePubkey: SolanaAddress
  readonly activatedStake: bigint
  readonly epochVoteAccount: boolean
  readonly commission: number
  readonly lastVote: bigint
  readonly epochCredits: ReadonlyArray<readonly [epoch: bigint, credits: bigint, previousCredits: bigint]>
  readonly rootSlot: bigint
}

/**
 * A `getVoteAccounts` result: the vote accounts voting, and those behind by more than the delinquent slot distance.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaVoteAccounts {
  readonly current: ReadonlyArray<SolanaVoteAccount>
  readonly delinquent: ReadonlyArray<SolanaVoteAccount>
}

/**
 * A `getInflationGovernor` result: the yearly inflation starts at `initial`, falls by `taper` each year down to
 * `terminal`, and gives `foundation` of it to the foundation for `foundationTerm` years.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaInflationGovernor {
  readonly initial: number
  readonly terminal: number
  readonly taper: number
  readonly foundation: number
  readonly foundationTerm: number
}

/**
 * A `getInflationRate` result: the yearly inflation of `epoch`, `total` split between validators and the foundation.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaInflationRate {
  readonly total: number
  readonly validator: number
  readonly foundation: number
  readonly epoch: bigint
}

/**
 * A `getInflationReward` entry: the staking or voting reward of `epoch` credited at `effectiveSlot`, in lamports, and
 * the balance after it.
 *
 * @since 0.11.0
 * @category models
 */
export interface SolanaInflationReward {
  readonly epoch: bigint
  readonly effectiveSlot: bigint
  readonly amount: bigint
  readonly postBalance: bigint
  readonly commission?: number | null
}

/**
 * The `getTransaction` options.
 *
 * @since 0.1.0
 * @category models
 */
export interface SolanaTransactionQuery {
  readonly signature: SolanaTransactionHash
  readonly commitment: SolanaCommitment
}

/**
 * @since 0.1.0
 * @category services
 */
export class SolanaRpc extends Context.Service<SolanaRpc, {
  /** The network resolved from the `network` option of {@link layer}. */
  readonly network: SolanaNetwork.SolanaNetwork
  /** `getGenesisHash`, verified against `network` once per endpoint then served from that check. */
  readonly getGenesisHash: Effect.Effect<SolanaGenesisHash, SolanaRpcError>
  /**
   * Sends `method`, a JSON-RPC method this service does not wrap, with fallback, and decodes its result. See
   * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#methods-the-library-does-not-wrap).
   *
   * @since 0.12.0
   */
  readonly request: <Params, A>(method: JsonRpc.Method<Params, A>, params: Params) => Effect.Effect<A, SolanaRpcError>
  /** `getSlot` */
  readonly getSlot: (options: {
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<bigint, SolanaRpcError>
  /** `getBlockHeight`: the number of blocks below the head, lower than its slot as skipped slots hold no block. */
  readonly getBlockHeight: (options: {
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<bigint, SolanaRpcError>
  /** `getEpochInfo`: unlike `getSlot` and `getBlockHeight`, the slot and the block height come from one bank. */
  readonly getEpochInfo: (options: {
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<SolanaEpochInfo, SolanaRpcError>
  /**
   * `getBlockTime`: the estimated production time of the block at `slot` in Unix seconds, `null` when the node has no
   * time for it. A skipped slot fails `Pruned` (`-32007`, or `-32009` from long-term storage, where some providers
   * answer `null` instead), and a slot not produced yet fails `Lagging` (`-32004`).
   */
  readonly getBlockTime: (options: {
    readonly slot: bigint
  }) => Effect.Effect<bigint | null, SolanaRpcError>
  /**
   * `getBlocksWithLimit`: the produced slots from `startSlot` on, ascending, at most `limit`. A `limit` above the
   * node's maximum of 500,000 fails `Rejected` before any request.
   */
  readonly getBlocksWithLimit: (options: {
    readonly startSlot: bigint
    readonly limit: number
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<ReadonlyArray<bigint>, SolanaRpcError>
  /**
   * `getTokenAccountsByOwner`: the token accounts of `owner` holding `mint`, or owned by the token program
   * `programId`, without their data. `minContextSlot` works as in {@link SolanaSignaturesQuery}.
   */
  readonly getTokenAccountsByOwner: (options: {
    readonly owner: SolanaAddress
    readonly filter: { readonly mint: SolanaAddress } | { readonly programId: SolanaAddress }
    readonly commitment: SolanaCommitment
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<SolanaTokenAccounts, SolanaRpcError>
  /**
   * `getSignatureStatuses` of at most 256 `signatures`, read from the blocks the node has processed, whatever their
   * commitment. Without `searchTransactionHistory` (sent as `false`), only the node's cache of recent slots is
   * searched: an older transaction is `null`.
   */
  readonly getSignatureStatuses: (options: {
    readonly signatures: ReadonlyArray<SolanaTransactionHash>
    readonly searchTransactionHistory?: boolean | undefined
  }) => Effect.Effect<SolanaSignatureStatuses, SolanaRpcError>
  /**
   * The status of `signature` over the transaction history and, when it is unknown, the lowest slot the answering
   * endpoint searched from, all read on one endpoint: `getSlot` at the finalized commitment, `getSignatureStatuses`,
   * then `getFirstAvailableBlock` and `minimumLedgerSlot`. An endpoint failing one of them is left for the next one. See
   * {@link SolanaRetainedSignatureStatus}.
   *
   * @since 0.14.0
   */
  readonly getRetainedSignatureStatus: (options: {
    readonly signature: SolanaTransactionHash
  }) => Effect.Effect<SolanaRetainedSignatureStatus, SolanaRpcError>
  /**
   * `getAccountInfo`: the account at `address` with its data in `encoding`. `minContextSlot` works as in
   * {@link SolanaSignaturesQuery}.
   */
  readonly getAccountInfo: <Encoding extends SolanaAccountEncoding>(options: {
    readonly address: SolanaAddress
    readonly commitment: SolanaCommitment
    readonly encoding: Encoding
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<SolanaAccountInfo<Encoding>, SolanaRpcError>
  /** `getBalance` at `finalized` commitment. */
  readonly getBalance: (options: {
    readonly address: SolanaAddress
  }) => Effect.Effect<SolanaBalance, SolanaRpcError>
  /** `getSignaturesForAddress`, one page. */
  readonly getSignaturesForAddress: (
    query: SolanaSignaturesQuery
  ) => Effect.Effect<ReadonlyArray<SolanaSignatureInfo>, SolanaRpcError>
  /**
   * `getTransaction` in `encoding`, `base64` by default, for legacy, version 0 and version 1 transactions. A
   * transaction the endpoint lacks fails `Pruned`.
   */
  readonly getTransaction: {
    (
      options: SolanaTransactionQuery & { readonly encoding?: "base64" | undefined }
    ): Effect.Effect<SolanaTransactionInfo, SolanaRpcError>
    <Encoding extends SolanaTransactionEncoding>(
      options: SolanaTransactionQuery & { readonly encoding: Encoding }
    ): Effect.Effect<SolanaTransactionInfo<Encoding>, SolanaRpcError>
  }
  /** `getLatestBlockhash` */
  readonly getLatestBlockhash: (options: {
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<SolanaLatestBlockhash, SolanaRpcError>
  /**
   * `simulateTransaction` of a base64 wire `transaction`, run against the bank at `commitment` without being sent. A
   * transaction that would fail is a success whose `err` says why. `sigVerify` checks the signatures, and
   * `replaceRecentBlockhash` swaps the blockhash for the latest one, which unsigned transactions need: the node
   * refuses both together.
   */
  readonly simulateTransaction: (options: {
    readonly transaction: SolanaWireTransaction
    readonly commitment: SolanaCommitment
    readonly sigVerify?: boolean | undefined
    readonly replaceRecentBlockhash?: boolean | undefined
  }) => Effect.Effect<SolanaSimulation, SolanaRpcError>
  /**
   * `getRecentPrioritizationFees` over the node's cache of recent slots (up to 150) for the transactions locking every
   * one of `addresses` as writable, at most 128 of them. Without `addresses`, any transaction counts.
   */
  readonly getRecentPrioritizationFees: (options: {
    readonly addresses: ReadonlyArray<SolanaAddress>
  }) => Effect.Effect<ReadonlyArray<SolanaPrioritizationFee>, SolanaRpcError>
  /**
   * `sendTransaction`: submits a signed base64 wire `transaction` and returns its first signature. The node simulates
   * it first at `preflightCommitment` (`finalized` by default) unless `skipPreflight`, then forwards it to the leader
   * and rebroadcasts it `maxRetries` times, or until its blockhash expires when left out. A retry or a fallback sends
   * the same bytes, so it never creates a second transaction, but a node that has processed them refuses the second
   * copy. A refusal (a failed preflight, `BlockhashNotFound`, `AlreadyProcessed`...) is `Rejected`, with the node's
   * message in `cause`. A `transaction` that is not base64 fails `Rejected` without a request.
   */
  readonly sendTransaction: (options: {
    readonly transaction: SolanaWireTransaction
    readonly skipPreflight?: boolean | undefined
    readonly preflightCommitment?: SolanaCommitment | undefined
    readonly maxRetries?: number | undefined
  }) => Effect.Effect<SolanaTransactionHash, SolanaRpcError>
  /**
   * `getBlock` at `slot`, its transactions as base64 wire transactions, listing `transactionDetails` (`full` by
   * default) and the rewards unless `rewards` is `false`. A skipped or cleaned-up slot fails `Pruned`, a slot not
   * produced yet `Lagging`, and a block the node answers `null` for `Pruned`.
   */
  readonly getBlock: (options: {
    readonly slot: bigint
    readonly commitment: SolanaCommitment
    readonly transactionDetails?: SolanaTransactionDetails | undefined
    readonly rewards?: boolean | undefined
  }) => Effect.Effect<SolanaBlock, SolanaRpcError>
  /** `getBlockCommitment` of the block at `slot`. */
  readonly getBlockCommitment: (options: {
    readonly slot: bigint
  }) => Effect.Effect<SolanaBlockCommitment, SolanaRpcError>
  /**
   * `getBlockProduction` of the validators, or of `identity` only, over the slots from `firstSlot` to `lastSlot` (the
   * current epoch by default, up to the head when `lastSlot` is left out).
   */
  readonly getBlockProduction: (options: {
    readonly commitment: SolanaCommitment
    readonly identity?: SolanaAddress | undefined
    readonly range?: { readonly firstSlot: bigint; readonly lastSlot?: bigint | undefined } | undefined
  }) => Effect.Effect<SolanaAtSlot<SolanaBlockProduction>, SolanaRpcError>
  /**
   * `getBlocks`: the produced slots from `startSlot` to `endSlot` (the head when left out), ascending. The node refuses
   * a range above 500,000 slots, which fails `Rejected`.
   */
  readonly getBlocks: (options: {
    readonly startSlot: bigint
    readonly endSlot?: bigint | undefined
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<ReadonlyArray<bigint>, SolanaRpcError>
  /** `getFirstAvailableBlock`: the lowest slot whose block the node can serve, from its ledger or long-term storage. */
  readonly getFirstAvailableBlock: Effect.Effect<bigint, SolanaRpcError>
  /** `minimumLedgerSlot`: the lowest slot the node's own ledger holds. */
  readonly minimumLedgerSlot: Effect.Effect<bigint, SolanaRpcError>
  /** `getHighestSnapshotSlot` of the node. A node without a snapshot fails `Rejected`. */
  readonly getHighestSnapshotSlot: Effect.Effect<SolanaSnapshotSlots, SolanaRpcError>
  /** `getMaxRetransmitSlot`: the highest slot the node has seen in its retransmit stage. */
  readonly getMaxRetransmitSlot: Effect.Effect<bigint, SolanaRpcError>
  /** `getMaxShredInsertSlot`: the highest slot the node has inserted shreds for. */
  readonly getMaxShredInsertSlot: Effect.Effect<bigint, SolanaRpcError>
  /** `getSlotLeader`: the identity of the current slot's leader. `minContextSlot` works as in {@link SolanaSignaturesQuery}. */
  readonly getSlotLeader: (options: {
    readonly commitment: SolanaCommitment
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<SolanaAddress, SolanaRpcError>
  /**
   * `getSlotLeaders`: the leaders of the `limit` slots from `startSlot` on, in order. A `limit` above the node's maximum
   * of 5,000 fails `Rejected` before any request.
   */
  readonly getSlotLeaders: (options: {
    readonly startSlot: bigint
    readonly limit: number
  }) => Effect.Effect<ReadonlyArray<SolanaAddress>, SolanaRpcError>
  /**
   * `getLeaderSchedule` of the epoch holding `slot` (the current epoch by default), for every validator or `identity`
   * only. `null` for an epoch the node has no schedule for.
   */
  readonly getLeaderSchedule: (options: {
    readonly slot?: bigint | undefined
    readonly commitment: SolanaCommitment
    readonly identity?: SolanaAddress | undefined
  }) => Effect.Effect<SolanaLeaderSchedule | null, SolanaRpcError>
  /** `getRecentPerformanceSamples`: the latest `limit` samples (at most 720, all by default), newest first, one a minute. */
  readonly getRecentPerformanceSamples: (options?: {
    readonly limit?: number | undefined
  }) => Effect.Effect<ReadonlyArray<SolanaPerformanceSample>, SolanaRpcError>
  /**
   * `getMultipleAccounts`: the accounts at `addresses` (at most 100), in order, `null` for an address that holds none.
   * `minContextSlot` works as in {@link SolanaSignaturesQuery}.
   */
  readonly getMultipleAccounts: <Encoding extends SolanaAccountEncoding>(options: {
    readonly addresses: ReadonlyArray<SolanaAddress>
    readonly commitment: SolanaCommitment
    readonly encoding: Encoding
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<SolanaAtSlot<ReadonlyArray<SolanaAccount<Encoding> | null>>, SolanaRpcError>
  /**
   * `getProgramAccounts`: the accounts owned by `program` that pass every one of `filters`. Many providers refuse it on
   * the large programs, or without filters. `minContextSlot` works as in {@link SolanaSignaturesQuery}.
   */
  readonly getProgramAccounts: <Encoding extends SolanaAccountEncoding>(options: {
    readonly program: SolanaAddress
    readonly commitment: SolanaCommitment
    readonly encoding: Encoding
    readonly filters?: ReadonlyArray<SolanaAccountFilter> | undefined
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<SolanaAtSlot<ReadonlyArray<SolanaProgramAccount<Encoding>>>, SolanaRpcError>
  /** `getLargestAccounts`: the 20 accounts holding the most lamports, among the circulating or non-circulating ones. */
  readonly getLargestAccounts: (options: {
    readonly commitment: SolanaCommitment
    readonly filter?: "circulating" | "nonCirculating" | undefined
  }) => Effect.Effect<SolanaAtSlot<ReadonlyArray<SolanaAccountBalance>>, SolanaRpcError>
  /** `getMinimumBalanceForRentExemption`: the lamports an account of `dataLength` bytes needs to be rent exempt. */
  readonly getMinimumBalanceForRentExemption: (options: {
    readonly dataLength: number
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<bigint, SolanaRpcError>
  /** `getTokenAccountBalance` of the token account at `account`. An account that is not one fails `Rejected`. */
  readonly getTokenAccountBalance: (options: {
    readonly account: SolanaAddress
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<SolanaAtSlot<SolanaTokenAmount>, SolanaRpcError>
  /**
   * `getTokenAccountsByDelegate`: the token accounts approving `delegate`, holding `mint` or owned by the token program
   * `programId`, like `getTokenAccountsByOwner`.
   */
  readonly getTokenAccountsByDelegate: (options: {
    readonly delegate: SolanaAddress
    readonly filter: { readonly mint: SolanaAddress } | { readonly programId: SolanaAddress }
    readonly commitment: SolanaCommitment
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<SolanaTokenAccounts, SolanaRpcError>
  /** `getTokenLargestAccounts`: the 20 token accounts of `mint` holding the most. */
  readonly getTokenLargestAccounts: (options: {
    readonly mint: SolanaAddress
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<SolanaAtSlot<ReadonlyArray<SolanaTokenAccountBalance>>, SolanaRpcError>
  /** `getTokenSupply` of `mint`. */
  readonly getTokenSupply: (options: {
    readonly mint: SolanaAddress
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<SolanaAtSlot<SolanaTokenAmount>, SolanaRpcError>
  /**
   * `getFeeForMessage`: the fee in lamports the network charges for the base64 compiled `message`, `null` once its
   * blockhash has expired. `minContextSlot` works as in {@link SolanaSignaturesQuery}.
   */
  readonly getFeeForMessage: (options: {
    readonly message: string
    readonly commitment: SolanaCommitment
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<SolanaAtSlot<bigint | null>, SolanaRpcError>
  /** `getTransactionCount`: the transactions processed since genesis. */
  readonly getTransactionCount: (options: {
    readonly commitment: SolanaCommitment
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<bigint, SolanaRpcError>
  /** `isBlockhashValid`: whether a transaction signed with `blockhash` can still land. */
  readonly isBlockhashValid: (options: {
    readonly blockhash: string
    readonly commitment: SolanaCommitment
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<SolanaAtSlot<boolean>, SolanaRpcError>
  /**
   * `requestAirdrop` of `lamports` to `address`, on a test validator, devnet or testnet, and returns the signature of
   * the transfer. Mainnet and a faucet out of funds or rate limited fail `Rejected`.
   */
  readonly requestAirdrop: (options: {
    readonly address: SolanaAddress
    readonly lamports: bigint
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<SolanaTransactionHash, SolanaRpcError>
  /**
   * `getHealth`: succeeds when an endpoint is within the health check slot distance of the cluster. An unhealthy
   * endpoint fails `Unavailable` (`-32005`), so this falls back until one is healthy.
   */
  readonly getHealth: Effect.Effect<void, SolanaRpcError>
  /** `getVersion` of the node software. */
  readonly getVersion: Effect.Effect<SolanaVersion, SolanaRpcError>
  /** `getIdentity`: the identity of the answering node. */
  readonly getIdentity: Effect.Effect<SolanaAddress, SolanaRpcError>
  /** `getClusterNodes`: the nodes of the cluster, as the answering node sees them through gossip. */
  readonly getClusterNodes: Effect.Effect<ReadonlyArray<SolanaClusterNode>, SolanaRpcError>
  /** `getEpochSchedule` of the cluster. */
  readonly getEpochSchedule: Effect.Effect<SolanaEpochSchedule, SolanaRpcError>
  /** `getSupply` of SOL. */
  readonly getSupply: (options: {
    readonly commitment: SolanaCommitment
    readonly excludeNonCirculatingAccountsList?: boolean | undefined
  }) => Effect.Effect<SolanaAtSlot<SolanaSupply>, SolanaRpcError>
  /**
   * `getVoteAccounts`, or `votePubkey` only. `delinquentSlotDistance` overrides the node's slot distance for a
   * delinquent validator, and `keepUnstakedDelinquents` keeps the delinquent ones without stake.
   */
  readonly getVoteAccounts: (options: {
    readonly commitment: SolanaCommitment
    readonly votePubkey?: SolanaAddress | undefined
    readonly keepUnstakedDelinquents?: boolean | undefined
    readonly delinquentSlotDistance?: number | undefined
  }) => Effect.Effect<SolanaVoteAccounts, SolanaRpcError>
  /** `getStakeMinimumDelegation`: the smallest stake delegation, in lamports. */
  readonly getStakeMinimumDelegation: (options: {
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<SolanaAtSlot<bigint>, SolanaRpcError>
  /** `getInflationGovernor` of the cluster. */
  readonly getInflationGovernor: (options: {
    readonly commitment: SolanaCommitment
  }) => Effect.Effect<SolanaInflationGovernor, SolanaRpcError>
  /** `getInflationRate` of the current epoch. */
  readonly getInflationRate: Effect.Effect<SolanaInflationRate, SolanaRpcError>
  /**
   * `getInflationReward` of `addresses` for `epoch` (the previous one by default), in order, `null` for an address
   * without a reward. `minContextSlot` works as in {@link SolanaSignaturesQuery}.
   */
  readonly getInflationReward: (options: {
    readonly addresses: ReadonlyArray<SolanaAddress>
    readonly commitment: SolanaCommitment
    readonly epoch?: bigint | undefined
    readonly minContextSlot?: bigint | undefined
  }) => Effect.Effect<ReadonlyArray<SolanaInflationReward | null>, SolanaRpcError>
}>()("@effect-blockchain/solana/SolanaRpc") {}

// JSON-RPC codes from @solana/errors, any other code is `Rejected`
const codes: ReadonlyMap<number, JsonRpc.CodeReason> = new Map([
  [429, "Unavailable"],
  [SOLANA_ERROR__JSON_RPC__INTERNAL_ERROR, "Unavailable"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY, "Unavailable"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_UNREACHABLE, "Unavailable"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED, "Lagging"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_NOT_AVAILABLE, "Lagging"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_STATUS_NOT_AVAILABLE_YET, "Lagging"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_CLEANED_UP, "Pruned"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED, "Pruned"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_SLOT_SKIPPED, "Pruned"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE, "Pruned"],
  [SOLANA_ERROR__JSON_RPC__SERVER_ERROR_KEY_EXCLUDED_FROM_SECONDARY_INDEX, "Pruned"]
])

/**
 * Builds a {@link SolanaRpc} over `endpoints`, tried in order, sending requests with the provided `HttpClient`
 * (e.g. `FetchHttpClient.layer`). `timeout` (default 30 seconds) bounds each attempt, `retries` (default 3) and
 * `retryDelay` (default 500 millis) set the backoff before falling back: see {@link JsonRpc.Unavailable}.
 * `network` is a preset name or a custom network: see
 * [Networks](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#networks).
 *
 * Fails with a `Config.ConfigError` naming the option when `timeout` is not positive, `retries` is not an integer of at
 * least 0 or `retryDelay` is negative.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: {
  readonly network: SolanaNetwork.SolanaNetworkInput
  readonly endpoints: Arr.NonEmptyReadonlyArray<SolanaRpcEndpoint>
  readonly timeout?: Duration.Input | undefined
  readonly retries?: number | undefined
  readonly retryDelay?: Duration.Input | undefined
}): Layer.Layer<SolanaRpc, Config.ConfigError, HttpClient.HttpClient> =>
  Layer.effect(
    SolanaRpc,
    Effect.gen(function*() {
      const network = SolanaNetwork.make(options.network)
      const expectedGenesisHash = network.genesisHash
      const rpc = yield* JsonRpc.make({
        spanPrefix: "SolanaRpc",
        network: network.name,
        endpoints: options.endpoints,
        timeout: options.timeout,
        retries: options.retries,
        retryDelay: options.retryDelay,
        codes,
        parseBody: BigIntJson.parse,
        checkNetwork: (send, endpoint) =>
          send(RpcMethods.getGenesisHash, []).pipe(
            Effect.flatMap((genesisHash) =>
              genesisHash === expectedGenesisHash
                ? Effect.succeed(expectedGenesisHash)
                : Effect.fail(
                  new SolanaRpcError({
                    reason: new JsonRpc.WrongNetwork({ expected: expectedGenesisHash, actual: genesisHash }),
                    method: RpcMethods.getGenesisHash.name,
                    endpoint,
                    cause: new Error(
                      `expected genesis hash ${expectedGenesisHash} for ${network.name}, got ${genesisHash}`
                    )
                  })
                )
            )
          ),
        makeError: (fields: JsonRpc.ErrorFields) => new SolanaRpcError(fields)
      })
      type Endpoint = JsonRpc.Endpoint<SolanaGenesisHash, SolanaRpcError>

      const getTransactionOn = (
        endpoint: Endpoint,
        { commitment, encoding, signature }: SolanaTransactionQuery & { readonly encoding: SolanaTransactionEncoding }
      ) =>
        rpc.call(endpoint, RpcMethods.getTransaction(encoding), [signature, {
          commitment,
          encoding,
          maxSupportedTransactionVersion: RpcMethods.maxSupportedTransactionVersion
        }]).pipe(
          Effect.flatMap((tx) =>
            tx === null
              ? Effect.fail(
                rpc.fail(
                  endpoint,
                  RpcMethods.getTransaction.name,
                  new JsonRpc.Pruned(),
                  new Error(`transaction ${signature} not found`)
                )
              )
              : Effect.succeed(tx)
          )
        )
      function getTransaction(
        options: SolanaTransactionQuery & { readonly encoding?: "base64" | undefined }
      ): Effect.Effect<SolanaTransactionInfo, SolanaRpcError>
      function getTransaction<Encoding extends SolanaTransactionEncoding>(
        options: SolanaTransactionQuery & { readonly encoding: Encoding }
      ): Effect.Effect<SolanaTransactionInfo<Encoding>, SolanaRpcError>
      function getTransaction(
        { encoding = "base64", ...options }: SolanaTransactionQuery & {
          readonly encoding?: SolanaTransactionEncoding | undefined
        }
      ): Effect.Effect<SolanaTransactionInfo<SolanaTransactionEncoding>, SolanaRpcError> {
        return rpc.withFallback((endpoint) => getTransactionOn(endpoint, { ...options, encoding }))
      }

      function getAccountInfo<Encoding extends SolanaAccountEncoding>(options: {
        readonly address: SolanaAddress
        readonly commitment: SolanaCommitment
        readonly encoding: Encoding
        readonly minContextSlot?: bigint | undefined
      }): Effect.Effect<SolanaAccountInfo<Encoding>, SolanaRpcError>
      function getAccountInfo(
        { address, ...config }: {
          readonly address: SolanaAddress
          readonly commitment: SolanaCommitment
          readonly encoding: SolanaAccountEncoding
          readonly minContextSlot?: bigint | undefined
        }
      ): Effect.Effect<SolanaAccountInfo, SolanaRpcError> {
        return rpc.request(RpcMethods.getAccountInfo(config.encoding), [address, config]).pipe(
          Effect.map(({ context, value }) => ({ slot: context.slot, value }))
        )
      }

      const flatten = <A>({ context, value }: { readonly context: { readonly slot: bigint }; readonly value: A }) => ({
        slot: context.slot,
        value
      })

      function getMultipleAccounts<Encoding extends SolanaAccountEncoding>(options: {
        readonly addresses: ReadonlyArray<SolanaAddress>
        readonly commitment: SolanaCommitment
        readonly encoding: Encoding
        readonly minContextSlot?: bigint | undefined
      }): Effect.Effect<SolanaAtSlot<ReadonlyArray<SolanaAccount<Encoding> | null>>, SolanaRpcError>
      function getMultipleAccounts(
        { addresses, ...config }: {
          readonly addresses: ReadonlyArray<SolanaAddress>
          readonly commitment: SolanaCommitment
          readonly encoding: SolanaAccountEncoding
          readonly minContextSlot?: bigint | undefined
        }
      ): Effect.Effect<SolanaAtSlot<ReadonlyArray<SolanaAccount | null>>, SolanaRpcError> {
        return rpc.request(RpcMethods.getMultipleAccounts(config.encoding), [addresses, config]).pipe(
          Effect.map(flatten)
        )
      }

      function getProgramAccounts<Encoding extends SolanaAccountEncoding>(options: {
        readonly program: SolanaAddress
        readonly commitment: SolanaCommitment
        readonly encoding: Encoding
        readonly filters?: ReadonlyArray<SolanaAccountFilter> | undefined
        readonly minContextSlot?: bigint | undefined
      }): Effect.Effect<SolanaAtSlot<ReadonlyArray<SolanaProgramAccount<Encoding>>>, SolanaRpcError>
      function getProgramAccounts(
        { program, ...config }: {
          readonly program: SolanaAddress
          readonly commitment: SolanaCommitment
          readonly encoding: SolanaAccountEncoding
          readonly filters?: ReadonlyArray<SolanaAccountFilter> | undefined
          readonly minContextSlot?: bigint | undefined
        }
      ): Effect.Effect<SolanaAtSlot<ReadonlyArray<SolanaProgramAccount>>, SolanaRpcError> {
        return rpc.request(RpcMethods.getProgramAccounts(config.encoding), [program, { ...config, withContext: true }])
          .pipe(Effect.map(flatten))
      }

      const tooMany = (method: string, limit: number, max: number) =>
        Effect.fail(
          new SolanaRpcError({
            reason: new JsonRpc.Rejected(),
            method,
            endpoint: "none",
            cause: new Error(`limit ${limit} is above the maximum of ${max}`)
          })
        )

      return SolanaRpc.of({
        network,
        getGenesisHash: rpc.withFallback(rpc.checkNetwork),
        request: (method, params) =>
          rpc.request(
            JsonRpc.bodyMethod({
              name: method.name,
              params: method.params,
              result: RpcMethods.JsonFromRpcJson.pipe(Schema.decodeTo(method.result))
            }),
            params
          ),
        getSlot: ({ commitment }) => rpc.request(RpcMethods.getSlot, [{ commitment }]),
        getBlockHeight: ({ commitment }) => rpc.request(RpcMethods.getBlockHeight, [{ commitment }]),
        getEpochInfo: ({ commitment }) => rpc.request(RpcMethods.getEpochInfo, [{ commitment }]),
        getBlockTime: ({ slot }) => rpc.request(RpcMethods.getBlockTime, [slot]),
        getBlocksWithLimit: ({ commitment, limit, startSlot }) =>
          limit > RpcMethods.maxBlocksLimit
            ? tooMany(RpcMethods.getBlocksWithLimit.name, limit, RpcMethods.maxBlocksLimit)
            : rpc.request(RpcMethods.getBlocksWithLimit, [startSlot, limit, { commitment }]),
        getTokenAccountsByOwner: ({ filter, owner, ...config }) =>
          rpc.request(RpcMethods.getTokenAccountsByOwner, [owner, filter, {
            ...config,
            encoding: "base64",
            dataSlice: { offset: 0, length: 0 }
          }]).pipe(Effect.map(({ context, value }) => ({ slot: context.slot, value }))),
        // Agave refuses a config without `searchTransactionHistory`
        getSignatureStatuses: ({ searchTransactionHistory = false, signatures }) =>
          rpc.request(RpcMethods.getSignatureStatuses, [signatures, { searchTransactionHistory }]).pipe(
            Effect.map(({ context, value }) => ({ slot: context.slot, value }))
          ),
        getRetainedSignatureStatus: ({ signature }) =>
          rpc.withFallback(Effect.fnUntraced(function*(endpoint) {
            // read before the status: the finalized slot only rises, so the status covers every block up to it
            const finalizedSlot = yield* rpc.call(endpoint, RpcMethods.getSlot, [{ commitment: "finalized" }])
            const { context, value } = yield* rpc.call(endpoint, RpcMethods.getSignatureStatuses, [[signature], {
              searchTransactionHistory: true
            }])
            const status = value[0] ?? null
            if (status !== null) return { slot: context.slot, finalizedSlot, value: status, lowestSlot: undefined }
            // read after the status: both slots only rise, so the ledger held them when the status was answered
            const [firstAvailableBlock, minimumLedgerSlot] = yield* Effect.all([
              rpc.call(endpoint, RpcMethods.getFirstAvailableBlock, []),
              rpc.call(endpoint, RpcMethods.minimumLedgerSlot, [])
            ], { concurrency: "unbounded" })
            return {
              slot: context.slot,
              finalizedSlot,
              value: null,
              lowestSlot: BigInt_.max(firstAvailableBlock, minimumLedgerSlot)
            }
          })),
        getAccountInfo,
        getBalance: ({ address }) =>
          rpc.request(RpcMethods.getBalance, [address, { commitment: "finalized" }]).pipe(
            Effect.map(({ context, value }) => ({ slot: context.slot, value }))
          ),
        getSignaturesForAddress: ({ address, ...config }) =>
          rpc.request(RpcMethods.getSignaturesForAddress, [address, config]),
        getTransaction,
        getLatestBlockhash: ({ commitment }) =>
          rpc.request(RpcMethods.getLatestBlockhash, [{ commitment }]).pipe(
            Effect.map(({ context, value }) => ({ slot: context.slot, ...value }))
          ),
        simulateTransaction: ({ transaction, ...config }) =>
          rpc.request(RpcMethods.simulateTransaction, [transaction, { encoding: "base64", ...config }]).pipe(
            Effect.map(({ context, value }) => ({ slot: context.slot, ...value }))
          ),
        getRecentPrioritizationFees: ({ addresses }) =>
          rpc.request(RpcMethods.getRecentPrioritizationFees, [addresses]),
        sendTransaction: ({ transaction, ...config }) =>
          rpc.request(RpcMethods.sendTransaction, [transaction, { encoding: "base64", ...config }]),
        getBlock: ({ commitment, rewards = true, slot, transactionDetails = "full" }) =>
          rpc.withFallback((endpoint) =>
            rpc.call(endpoint, RpcMethods.getBlock, [slot, {
              commitment,
              encoding: "base64",
              transactionDetails,
              rewards,
              maxSupportedTransactionVersion: RpcMethods.maxSupportedTransactionVersion
            }]).pipe(
              Effect.flatMap((block) =>
                block === null
                  ? Effect.fail(
                    rpc.fail(
                      endpoint,
                      RpcMethods.getBlock.name,
                      new JsonRpc.Pruned(),
                      new Error(`block ${slot} not found`)
                    )
                  )
                  : Effect.succeed(block)
              )
            )
          ),
        getBlockCommitment: ({ slot }) => rpc.request(RpcMethods.getBlockCommitment, [slot]),
        getBlockProduction: (config) => rpc.request(RpcMethods.getBlockProduction, [config]).pipe(Effect.map(flatten)),
        getBlocks: ({ commitment, endSlot, startSlot }) =>
          rpc.request(
            RpcMethods.getBlocks,
            endSlot === undefined ? [startSlot, { commitment }] : [startSlot, endSlot, { commitment }]
          ),
        getFirstAvailableBlock: rpc.request(RpcMethods.getFirstAvailableBlock, []),
        minimumLedgerSlot: rpc.request(RpcMethods.minimumLedgerSlot, []),
        getHighestSnapshotSlot: rpc.request(RpcMethods.getHighestSnapshotSlot, []),
        getMaxRetransmitSlot: rpc.request(RpcMethods.getMaxRetransmitSlot, []),
        getMaxShredInsertSlot: rpc.request(RpcMethods.getMaxShredInsertSlot, []),
        getSlotLeader: (config) => rpc.request(RpcMethods.getSlotLeader, [config]),
        getSlotLeaders: ({ limit, startSlot }) =>
          limit > RpcMethods.maxSlotLeadersLimit
            ? tooMany(RpcMethods.getSlotLeaders.name, limit, RpcMethods.maxSlotLeadersLimit)
            : rpc.request(RpcMethods.getSlotLeaders, [startSlot, limit]),
        getLeaderSchedule: ({ slot, ...config }) => rpc.request(RpcMethods.getLeaderSchedule, [slot ?? null, config]),
        getRecentPerformanceSamples: (options) =>
          rpc.request(RpcMethods.getRecentPerformanceSamples, options?.limit === undefined ? [] : [options.limit]),
        getMultipleAccounts,
        getProgramAccounts,
        getLargestAccounts: (config) => rpc.request(RpcMethods.getLargestAccounts, [config]).pipe(Effect.map(flatten)),
        getMinimumBalanceForRentExemption: ({ commitment, dataLength }) =>
          rpc.request(RpcMethods.getMinimumBalanceForRentExemption, [dataLength, { commitment }]),
        getTokenAccountBalance: ({ account, commitment }) =>
          rpc.request(RpcMethods.getTokenAccountBalance, [account, { commitment }]).pipe(Effect.map(flatten)),
        getTokenAccountsByDelegate: ({ delegate, filter, ...config }) =>
          rpc.request(RpcMethods.getTokenAccountsByDelegate, [delegate, filter, {
            ...config,
            encoding: "base64",
            dataSlice: { offset: 0, length: 0 }
          }]).pipe(Effect.map(flatten)),
        getTokenLargestAccounts: ({ commitment, mint }) =>
          rpc.request(RpcMethods.getTokenLargestAccounts, [mint, { commitment }]).pipe(Effect.map(flatten)),
        getTokenSupply: ({ commitment, mint }) =>
          rpc.request(RpcMethods.getTokenSupply, [mint, { commitment }]).pipe(Effect.map(flatten)),
        getFeeForMessage: ({ message, ...config }) =>
          rpc.request(RpcMethods.getFeeForMessage, [message, config]).pipe(Effect.map(flatten)),
        getTransactionCount: (config) => rpc.request(RpcMethods.getTransactionCount, [config]),
        isBlockhashValid: ({ blockhash, ...config }) =>
          rpc.request(RpcMethods.isBlockhashValid, [blockhash, config]).pipe(Effect.map(flatten)),
        requestAirdrop: ({ address, commitment, lamports }) =>
          rpc.request(RpcMethods.requestAirdrop, [address, lamports, { commitment }]),
        getHealth: Effect.asVoid(rpc.request(RpcMethods.getHealth, [])),
        getVersion: rpc.request(RpcMethods.getVersion, []).pipe(
          Effect.map((version) => ({
            solanaCore: version["solana-core"],
            featureSet: version["feature-set"] ?? null
          }))
        ),
        getIdentity: rpc.request(RpcMethods.getIdentity, []).pipe(Effect.map(({ identity }) => identity)),
        getClusterNodes: rpc.request(RpcMethods.getClusterNodes, []),
        getEpochSchedule: rpc.request(RpcMethods.getEpochSchedule, []),
        getSupply: (config) => rpc.request(RpcMethods.getSupply, [config]).pipe(Effect.map(flatten)),
        getVoteAccounts: (config) => rpc.request(RpcMethods.getVoteAccounts, [config]),
        getStakeMinimumDelegation: ({ commitment }) =>
          rpc.request(RpcMethods.getStakeMinimumDelegation, [{ commitment }]).pipe(Effect.map(flatten)),
        getInflationGovernor: ({ commitment }) => rpc.request(RpcMethods.getInflationGovernor, [{ commitment }]),
        getInflationRate: rpc.request(RpcMethods.getInflationRate, []),
        getInflationReward: ({ addresses, ...config }) =>
          rpc.request(RpcMethods.getInflationReward, [addresses, config])
      })
    })
  )

/**
 * Builds a {@link SolanaRpc} like {@link layer}, reading the options from `Config`. Endpoint URLs stay `Redacted`.
 *
 * @example
 * ```ts
 * import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
 * import * as Config from "effect/Config"
 *
 * const RpcLive = SolanaRpc.layerConfig({
 *   network: Config.succeed("Solana"),
 *   endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("SOLANA_RPC_URL") })])
 * })
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerConfig = (
  options: Config.Wrap<Parameters<typeof layer>[0]>
): Layer.Layer<SolanaRpc, Config.ConfigError, HttpClient.HttpClient> =>
  Layer.unwrap(Effect.map(Config.unwrap(options), layer))
