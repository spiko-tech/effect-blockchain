import * as Arr from "effect/Array"
import * as Option from "effect/Option"
import { StarknetAddress } from "../StarknetAddress.ts"
import type { StarknetBlock } from "../StarknetBlock.ts"
import type { StarknetEvent } from "../StarknetEvent.ts"
import type { StarknetTransactionReceipt } from "../StarknetRpc.ts"
import type { StarknetTransactionHash } from "../StarknetTransactionHash.ts"

// sn_keccak("Transfer"), the ERC-20 event selector
/** @internal */
export const TRANSFER = "0x0099cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9"

/**
 * The shape of `StarknetNativeTransfer`, which this module cannot import from the module that imports it.
 *
 * @internal
 */
export interface Transfer {
  readonly from: StarknetAddress
  readonly to: StarknetAddress
  readonly value: bigint
}

/**
 * The shape of `StarknetNativeMovement`.
 *
 * @internal
 */
export interface Movement {
  readonly transactionHash: StarknetTransactionHash
  readonly block: bigint
  readonly valueIn: bigint
  readonly valueOut: bigint
  readonly fee: bigint
  readonly failed: boolean
  readonly transfers: ReadonlyArray<Transfer>
}

/**
 * The `Transfer` an event of `token` holds, if it is one.
 *
 * @internal
 */
export const decodeTransfer = (
  token: StarknetAddress,
  event: Pick<StarknetEvent, "fromAddress" | "keys" | "data">
): Option.Option<Transfer> => {
  // an event is its keys then its data: `from` and `to` are keys since the STRK class
  // 0x02e77ee61d4df3d988ee1f42ea5442e913862cc82c2584d212ecda76666498fc and data before it (as on starknet-devnet
  // 0.7.1), and the fields keep their order
  const [selector, ...fields] = [...event.keys, ...event.data]
  if (event.fromAddress !== token || selector !== TRANSFER || fields.length !== 4) return Option.none()
  const [from, to, low, high] = fields
  return Option.some({
    from: StarknetAddress.make(from),
    to: StarknetAddress.make(to),
    value: BigInt(low) + (BigInt(high) << BigInt(128))
  })
}

const involves = (address: StarknetAddress) => (transfer: Transfer) =>
  transfer.from === address || transfer.to === address

/**
 * A transaction of an address and what is known of its position in the chain.
 *
 * @internal
 */
export interface AddressTransaction {
  readonly transactionHash: StarknetTransactionHash
  readonly block: bigint
  // only returned by RPC 0.10 and later
  readonly transactionIndex: number | undefined
}

/**
 * The distinct transactions of the events that transfer `token` from or to `address`.
 *
 * @internal
 */
export const transactionsOf = (
  token: StarknetAddress,
  address: StarknetAddress,
  events: ReadonlyArray<StarknetEvent>
): Array<AddressTransaction> => {
  const transactions = new Map<StarknetTransactionHash, AddressTransaction>()
  for (const event of events) {
    if (Option.exists(decodeTransfer(token, event), involves(address))) {
      transactions.set(event.transactionHash, {
        transactionHash: event.transactionHash,
        block: event.blockNumber,
        transactionIndex: event.transactionIndex
      })
    }
  }
  return Array.from(transactions.values())
}

/**
 * The blocks whose transactions cannot be ordered without reading the block: it holds several of them, and one comes
 * without its index.
 *
 * @internal
 */
export const blocksToRead = (transactions: ReadonlyArray<AddressTransaction>): Array<bigint> =>
  Arr.dedupe(
    transactions.filter(({ transactionIndex }) => transactionIndex === undefined).map(({ block }) => block)
  ).filter((block) => transactions.filter((transaction) => transaction.block === block).length > 1)

/**
 * `transactions` by block, then by position in the block: their index, else their position in the hashes of `blocks`.
 *
 * @internal
 */
export const inChainOrder = (
  transactions: ReadonlyArray<AddressTransaction>,
  blocks: ReadonlyArray<Pick<StarknetBlock, "blockNumber" | "transactions">>
): Array<AddressTransaction> => {
  const hashes = new Map(blocks.map((block) => [block.blockNumber, block.transactions]))
  const position = ({ block, transactionHash, transactionIndex }: AddressTransaction) =>
    transactionIndex ?? hashes.get(block)?.indexOf(transactionHash) ?? 0
  return [...transactions].sort((a, b) => a.block === b.block ? position(a) - position(b) : a.block < b.block ? -1 : 1)
}

const sum = (transfers: ReadonlyArray<Transfer>) => transfers.reduce((total, { value }) => total + value, BigInt(0))

/**
 * What a transaction moved of `token` from and to `address`, and the fee `address` paid for it, from its receipt.
 *
 * @internal
 */
export const movementOf = (
  token: StarknetAddress,
  address: StarknetAddress,
  receipt: Pick<
    StarknetTransactionReceipt,
    "transactionHash" | "blockNumber" | "actualFee" | "executionStatus" | "events"
  >
): Movement => {
  const { amount, unit } = receipt.actualFee
  // the sequencer runs the fee transfer after the calls of the transaction, reverted or not, so its event is the last
  // one: `TransactionExecutionInfo::non_optional_call_infos` in
  // https://github.com/starkware-libs/sequencer/blob/main/crates/blockifier/src/transaction/objects.rs
  const paid = unit === "FRI" && amount > BigInt(0) && Arr.last(receipt.events).pipe(
    Option.flatMap((event) => decodeTransfer(token, event)),
    Option.exists((transfer) => transfer.from === address && transfer.value === amount)
  )
  const transfers = Arr.getSomes(
    (paid ? receipt.events.slice(0, -1) : receipt.events).map((event) => decodeTransfer(token, event))
  ).filter(involves(address))
  return {
    transactionHash: receipt.transactionHash,
    block: receipt.blockNumber,
    valueIn: sum(transfers.filter((transfer) => transfer.to === address)),
    valueOut: sum(transfers.filter((transfer) => transfer.from === address)),
    fee: paid ? amount : BigInt(0),
    failed: receipt.executionStatus === "REVERTED",
    transfers
  }
}
