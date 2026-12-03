/**
 * EVM blocks, as returned by `eth_getBlockByNumber`.
 *
 * @since 0.1.0
 */
import * as Schema from "effect/Schema"
import { EvmAddress } from "./EvmAddress.ts"
import { EvmHexData } from "./EvmHexData.ts"
import { EvmTransaction } from "./EvmTransaction.ts"
import { QuantityFromHex } from "./internal/QuantityFromHex.ts"
import { Rest } from "./internal/rest.ts"

/**
 * A validator withdrawal credited to `address` by its block, outside any transaction
 * ([EIP-4895](https://eips.ethereum.org/EIPS/eip-4895)). `amount` is in gwei, not in wei.
 *
 * @since 0.8.0
 * @category schemas
 */
export const EvmWithdrawal = Schema.Struct({
  index: QuantityFromHex,
  validatorIndex: QuantityFromHex,
  address: EvmAddress,
  amount: QuantityFromHex
}).annotate({ identifier: "EvmWithdrawal", title: "EVM withdrawal" })

/**
 * @since 0.8.0
 * @category models
 */
export type EvmWithdrawal = typeof EvmWithdrawal.Type

const fields = {
  number: QuantityFromHex,
  hash: EvmHexData,
  parentHash: EvmHexData,
  timestamp: QuantityFromHex,
  // absent before the Shanghai fork
  withdrawals: Schema.optionalKey(Schema.Array(EvmWithdrawal))
}

/**
 * A mined block, decoded from the raw JSON-RPC block with hex quantities (`"0x10"`) as `bigint`. `timestamp` is in
 * Unix seconds. Every other field, the `transactions` hashes included, is kept as the node returned it.
 *
 * @since 0.1.0
 * @category schemas
 */
export const EvmBlock = Schema.StructWithRest(Schema.Struct(fields), [Rest]).annotate({
  identifier: "EvmBlock",
  title: "EVM block"
})

/**
 * @since 0.1.0
 * @category models
 */
export type EvmBlock = typeof EvmBlock.Type

/**
 * An {@link EvmBlock} with its full `transactions`, in block order.
 *
 * @since 0.8.0
 * @category schemas
 */
export const EvmBlockWithTransactions = Schema.StructWithRest(
  Schema.Struct({ ...fields, transactions: Schema.Array(EvmTransaction) }),
  [Rest]
).annotate({ identifier: "EvmBlockWithTransactions", title: "EVM block with transactions" })

/**
 * @since 0.8.0
 * @category models
 */
export type EvmBlockWithTransactions = typeof EvmBlockWithTransactions.Type
