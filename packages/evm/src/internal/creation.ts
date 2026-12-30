import type { EvmAddress } from "../EvmAddress.ts"
import type { EvmHexData } from "../EvmHexData.ts"

const EMPTY = "0x"

/**
 * Whether `data` holds no byte.
 *
 * @internal
 */
export const isEmpty = (data: string): boolean => data === EMPTY

/** @internal */
export const MISSING_INIT_CODE = "a transaction without `to` creates a contract, and needs its init code in `data`"

/**
 * Whether the transaction has neither `to` nor `data`. A node takes it: it creates an account without code and
 * leaves its `value` there. The library refuses it, as a `to` that was forgotten.
 *
 * @internal
 */
export const isCreationWithoutInitCode = (transaction: {
  readonly to?: EvmAddress | undefined
  readonly data?: EvmHexData | undefined
}): boolean => transaction.to === undefined && isEmpty(transaction.data ?? EMPTY)
