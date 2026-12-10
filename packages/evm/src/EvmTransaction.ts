/**
 * EVM transactions and their receipts, as returned by `eth_getTransactionByHash` and `eth_getTransactionReceipt`.
 *
 * @since 0.3.0
 */
import * as Schema from "effect/Schema"
import { EvmAddress } from "./EvmAddress.ts"
import { EvmHexData } from "./EvmHexData.ts"
import { EvmLog } from "./EvmLog.ts"
import { EvmTransactionHash } from "./EvmTransactionHash.ts"
import { IntFromHex, OptionalQuantityFromHex, QuantityFromHex } from "./internal/QuantityFromHex.ts"
import { Rest } from "./internal/rest.ts"

/**
 * A transaction known to a node, decoded from the raw JSON-RPC transaction. `blockNumber`, `blockHash` and
 * `transactionIndex` are `null` while it is pending, `to` is `null` for a contract creation. Every other field (the
 * fee fields, which depend on the transaction type, and the signature) is kept as the node returned it.
 *
 * @since 0.3.0
 * @category schemas
 */
export const EvmTransaction = Schema.StructWithRest(
  Schema.Struct({
    hash: EvmTransactionHash,
    from: EvmAddress,
    to: Schema.NullOr(EvmAddress),
    nonce: QuantityFromHex,
    value: QuantityFromHex,
    input: EvmHexData,
    gas: QuantityFromHex,
    blockNumber: Schema.NullOr(QuantityFromHex),
    blockHash: Schema.NullOr(EvmHexData),
    transactionIndex: Schema.NullOr(IntFromHex)
  }),
  [Rest]
).annotate({ identifier: "EvmTransaction", title: "EVM transaction" })

/**
 * @since 0.3.0
 * @category models
 */
export type EvmTransaction = typeof EvmTransaction.Type

/**
 * The receipt of a transaction included in a block. `status` is 1 for a success and 0 for a revert,
 * `effectiveGasPrice` is in wei per gas, and `contractAddress` is the contract a creation deployed. A receipt older
 * than the Byzantium fork has no `status` and does not decode. `l1Fee` is the OP Stack fee for L1 data in wei,
 * `blobGasUsed` and `blobGasPrice` are set on blob transactions (EIP-4844). These three decode `null` like a missing
 * key. Every other field is kept as the node returned it.
 *
 * @since 0.3.0
 * @category schemas
 */
export const EvmTransactionReceipt = Schema.StructWithRest(
  Schema.Struct({
    transactionHash: EvmTransactionHash,
    transactionIndex: IntFromHex,
    blockNumber: QuantityFromHex,
    blockHash: EvmHexData,
    from: EvmAddress,
    to: Schema.NullOr(EvmAddress),
    contractAddress: Schema.optionalKey(Schema.NullOr(EvmAddress)),
    status: IntFromHex.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    gasUsed: QuantityFromHex,
    effectiveGasPrice: QuantityFromHex,
    logs: Schema.Array(EvmLog),
    l1Fee: OptionalQuantityFromHex,
    blobGasUsed: OptionalQuantityFromHex,
    blobGasPrice: OptionalQuantityFromHex
  }),
  [Rest]
).annotate({ identifier: "EvmTransactionReceipt", title: "EVM transaction receipt" })

/**
 * @since 0.3.0
 * @category models
 */
export type EvmTransactionReceipt = typeof EvmTransactionReceipt.Type

const zero = BigInt(0)

/**
 * Computes the fee in wei the sender of `receipt` paid: `gasUsed * effectiveGasPrice`, plus the blob fee
 * `blobGasUsed * blobGasPrice` ([EIP-4844](https://eips.ethereum.org/EIPS/eip-4844#gas-accounting)) and the OP Stack
 * `l1Fee` ([L1-cost fees](https://specs.optimism.io/protocol/exec-engine.html#l1-cost-fees-l1-fee-vault)).
 *
 * Arbitrum charges its L1 cost as gas, inside `gasUsed`
 * ([Gas and fees](https://docs.arbitrum.io/how-arbitrum-works/gas-fees#total-and-gas-estimation)). The OP Stack
 * [operator fee](https://specs.optimism.io/protocol/isthmus/exec-engine.html#operator-fee) is left out: a receipt
 * holds its `operatorFeeScalar` and `operatorFeeConstant` when one is set, not the amount, whose formula depends on
 * the fork.
 *
 * @since 0.8.0
 * @category fees
 */
export const totalFee = (receipt: EvmTransactionReceipt): bigint =>
  receipt.gasUsed * receipt.effectiveGasPrice +
  (receipt.l1Fee ?? zero) +
  // an OP Stack receipt reuses `blobGasUsed` for its DA footprint, without a `blobGasPrice`:
  // https://specs.optimism.io/protocol/jovian/exec-engine.html#receipts
  (receipt.blobGasUsed ?? zero) * (receipt.blobGasPrice ?? zero)
