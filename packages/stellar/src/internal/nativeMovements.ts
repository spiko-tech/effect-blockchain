import { Address, scValToBigInt, scValToNative, xdr } from "@stellar/stellar-sdk"
import * as Option from "effect/Option"
import type { StellarAccountAddress } from "../StellarAddress.ts"
import type { StellarContractEvent } from "../StellarContractEvent.ts"
import type { StellarTransactionHash } from "../StellarTransactionHash.ts"

/**
 * The shape of `StellarNativeTransfer`, which this module cannot import from the module that imports it.
 *
 * @internal
 */
export interface Transfer {
  readonly kind: "transfer" | "mint" | "burn" | "clawback"
  readonly from?: string
  readonly to?: string
  readonly value: bigint
  readonly operationIndex: number
}

/**
 * A `fee` event: what `from` paid for a transaction, negative for a refund.
 *
 * @internal
 */
export interface Fee {
  readonly kind: "fee"
  readonly from: string
  readonly value: bigint
}

/**
 * The shape of `StellarNativeMovement`.
 *
 * @internal
 */
export interface Movement {
  readonly transactionHash: StellarTransactionHash
  readonly block: bigint
  readonly blockTimestamp: bigint
  readonly transactionIndex: number
  readonly valueIn: bigint
  readonly valueOut: bigint
  readonly fee: bigint
  readonly failed: boolean
  readonly transfers: ReadonlyArray<Transfer>
}

const symbol = (name: string) => xdr.ScVal.scvSymbol(name).toXdr("base64")

/**
 * The `getEvents` topic patterns of the events of the native asset contract that move the XLM of `address`, in the
 * layouts of CAP-67 (https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md): `transfer` from it
 * and to it, `mint` to it, `burn` and `clawback` from it, each ending with the asset, and the `fee` it paid.
 *
 * @internal
 */
export const topicsOf = (address: StellarAccountAddress): Array<Array<string>> => {
  const account = new Address(address).toScVal().toXdr("base64")
  return [
    [symbol("transfer"), account, "*", "*"],
    [symbol("transfer"), "*", account, "*"],
    [symbol("mint"), account, "*"],
    [symbol("burn"), account, "*"],
    [symbol("clawback"), account, "*"],
    [symbol("fee"), account]
  ]
}

// an amount is an i128, or the `amount` of a map when the destination of a `transfer` or `mint` is a muxed account
// (`to_muxed_id`, CAP-67)
const amountOf = (value: string): bigint => {
  const data = xdr.ScVal.fromXdr(value, "base64")
  const amount = data.type === "scvMap" ? data.value?.find((entry) => scValToNative(entry.key) === "amount")?.val : data
  return scValToBigInt(amount ?? data)
}

/**
 * The transfer or the fee an event of the native asset contract holds, if it is one. Throws on a malformed event.
 *
 * @internal
 */
export const decodeEvent = (
  event: Pick<StellarContractEvent, "topics" | "value" | "operationIndex">
): Option.Option<Transfer | Fee> => {
  const [name, ...rest] = event.topics.map((topic) => xdr.ScVal.fromXdr(topic, "base64"))
  if (name?.type !== "scvSymbol") return Option.none()
  const address = (index: number) => Address.fromScVal(rest[index]).toString()
  const amount = { value: amountOf(event.value), operationIndex: event.operationIndex }
  switch (scValToNative(name)) {
    case "transfer":
      return Option.some({ kind: "transfer", from: address(0), to: address(1), ...amount })
    case "mint":
      return Option.some({ kind: "mint", to: address(0), ...amount })
    case "burn":
      return Option.some({ kind: "burn", from: address(0), ...amount })
    case "clawback":
      return Option.some({ kind: "clawback", from: address(0), ...amount })
    case "fee":
      return Option.some({ kind: "fee", from: address(0), value: amount.value })
    default:
      return Option.none()
  }
}

const sum = (values: ReadonlyArray<{ readonly value: bigint }>) =>
  values.reduce((total, { value }) => total + value, BigInt(0))

/**
 * What a transaction moved of the XLM of `address` and the fee `address` paid for it, from `events`, the events of the
 * native asset contract in the transaction, in chain order.
 *
 * @internal
 */
export const movementOf = (
  address: StellarAccountAddress,
  transaction: Pick<Movement, "transactionHash" | "block" | "blockTimestamp" | "transactionIndex" | "failed">,
  events: ReadonlyArray<Pick<StellarContractEvent, "topics" | "value" | "operationIndex">>
): Movement => {
  const decoded = events.flatMap((event) => Option.toArray(decodeEvent(event)))
  const transfers = decoded.filter((each) => each.kind !== "fee").filter((each) =>
    each.from === address || each.to === address
  )
  return {
    ...transaction,
    valueIn: sum(transfers.filter((transfer) => transfer.to === address)),
    valueOut: sum(transfers.filter((transfer) => transfer.from === address)),
    fee: sum(decoded.filter((each) => each.kind === "fee" && each.from === address)),
    transfers
  }
}
