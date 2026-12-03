/**
 * Soroban contract events, as returned by Stellar RPC `getEvents`.
 *
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { LedgerFromNumber } from "./internal/LedgerFromNumber.ts"
import { StellarContractAddress } from "./StellarAddress.ts"
import { StellarTransactionHash } from "./StellarTransactionHash.ts"

// the RPC sends the hash without `0x`: encode back to that shape
const RpcTransactionHash = Schema.String.pipe(
  Schema.decodeTo(
    StellarTransactionHash,
    SchemaTransformation.transform({ decode: identity, encode: (hash: string) => hash.replace(/^0x/u, "") })
  )
)

/**
 * A contract event, decoded from the raw `getEvents` event. The encoded side is the RPC shape (`ledger`, `txHash`,
 * `topic`), the decoded side uses the names shared with the other chains (`blockNumber`, `transactionHash`, `topics`).
 *
 * - `id` is the RPC event id, a 19-digit TOID and a 10-digit event index: sorting ids as strings gives chain order.
 * - `topics` and `value` are base64 XDR `ScVal`s, left undecoded. The RPC omits `topic` when empty.
 * - `transactionIndex` and `operationIndex` are the transaction and operation fields of the TOID in `id`, sent since
 *   stellar-rpc v23.0.0: the application order of the transaction in its ledger, from 1, and the index of the
 *   operation in it. A transaction-level event (CAP-67, the `fee` events) takes the sentinels of `StageSentinels` in
 *   https://github.com/stellar/stellar-rpc/blob/main/cmd/stellar-rpc/internal/store/event.go instead: transaction 0
 *   before all transactions, 1048575 after all of them, and operation 4095 after its own transaction. `transactionHash`
 *   names its transaction in every case.
 * - `inSuccessfulContractCall` is whether the transaction of the event succeeded, kept raw. Since protocol 23 the
 *   events of a failed transaction are its `fee` events on the native asset contract (CAP-67), and they carry `false`.
 *   stellar-rpc v30.0.0 removed the field (https://github.com/stellar/stellar-rpc/pull/1050), so a missing field
 *   decodes to `true`, for a failed transaction too.
 *
 * @since 0.1.0
 * @category schemas
 */
export const StellarContractEvent = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^\d{19}-\d{10}$/u)),
  type: Schema.Literals(["contract", "system", "diagnostic"]),
  contractId: StellarContractAddress,
  topics: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  value: Schema.String,
  blockNumber: LedgerFromNumber,
  ledgerClosedAt: Schema.String,
  transactionHash: RpcTransactionHash,
  transactionIndex: Schema.Int,
  operationIndex: Schema.Int,
  inSuccessfulContractCall: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)))
}).pipe(
  Schema.encodeKeys({ topics: "topic", blockNumber: "ledger", transactionHash: "txHash" }),
  Schema.annotate({ identifier: "StellarContractEvent", title: "Stellar contract event" })
)

/**
 * @since 0.1.0
 * @category models
 */
export type StellarContractEvent = typeof StellarContractEvent.Type
