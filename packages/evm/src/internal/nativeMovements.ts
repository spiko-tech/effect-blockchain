import * as Effect from "effect/Effect"
import type { EvmAddress } from "../EvmAddress.ts"
import type { EvmBlockWithTransactions } from "../EvmBlock.ts"
import type { EvmCallFrame, EvmTransactionTrace } from "../EvmTrace.ts"
import { type EvmTransactionReceipt, totalFee } from "../EvmTransaction.ts"
import type { EvmTransactionHash } from "../EvmTransactionHash.ts"

const zero = BigInt(0)

/**
 * The shape of `EvmNativeTransfer`, which this module cannot import from the module that imports it.
 *
 * @internal
 */
export interface Transfer {
  readonly from: EvmAddress
  readonly to: EvmAddress
  readonly value: bigint
  readonly internal: boolean
}

/**
 * The shape of `EvmNativeMovement`.
 *
 * @internal
 */
export interface Movement {
  readonly transactionHash: EvmTransactionHash
  readonly block: bigint
  readonly blockTimestamp: bigint
  readonly transactionIndex: number
  readonly valueIn: bigint
  readonly valueOut: bigint
  readonly fee: bigint
  readonly failed: boolean
  readonly transfers: ReadonlyArray<Transfer>
}

/**
 * The balance of an address at the end of `block`.
 *
 * @internal
 */
export interface BalanceState {
  readonly block: bigint
  readonly balance: bigint
}

/**
 * The balance and the transaction count of an address at the end of `block`.
 *
 * @internal
 */
export interface AccountState extends BalanceState {
  readonly transactionCount: bigint
}

/**
 * A block that changed the balance of an address by `change`, or only its transaction count when `change` is 0.
 *
 * @internal
 */
export interface BlockChange {
  readonly block: bigint
  readonly change: bigint
}

const bisect = <S extends BalanceState, E>(
  same: (before: S, after: S) => boolean,
  before: S,
  after: S,
  read: (block: bigint) => Effect.Effect<S, E>
): Effect.Effect<Array<BlockChange>, E> => {
  if (same(before, after)) return Effect.succeed([])
  if (after.block - before.block === BigInt(1)) {
    return Effect.succeed([{ block: after.block, change: after.balance - before.balance }])
  }
  return Effect.gen(function*() {
    const middle = yield* read((before.block + after.block) / BigInt(2))
    return [...(yield* bisect(same, before, middle, read)), ...(yield* bisect(same, middle, after, read))]
  })
}

/**
 * The blocks after `before.block`, up to `after.block`, that changed the balance or the transaction count of an
 * address, found by bisection with `read`. Between two states with the same transaction count the address sent
 * nothing, so its balance only grew and two equal states have no change between them: this holds for an address
 * that only spends in the transactions it sends, which an address with code does not.
 *
 * @internal
 */
export const changedBlocks = <E>(
  before: AccountState,
  after: AccountState,
  read: (block: bigint) => Effect.Effect<AccountState, E>
): Effect.Effect<Array<BlockChange>, E> =>
  bisect(
    (before, after) => before.balance === after.balance && before.transactionCount === after.transactionCount,
    before,
    after,
    read
  )

/**
 * The blocks after `before.block`, up to `after.block`, that changed the balance of an address, found by bisection
 * with `read` on the balance alone. A sub-range whose two ends have the same balance is not read, so transfers in and
 * out that cancel within it are missed.
 *
 * @internal
 */
export const changedBalances = <E>(
  before: BalanceState,
  after: BalanceState,
  read: (block: bigint) => Effect.Effect<BalanceState, E>
): Effect.Effect<Array<BlockChange>, E> =>
  bisect((before, after) => before.balance === after.balance, before, after, read)

/**
 * The blocks that changed a balance, from `balances`: the balance at the end of `before` and of each block after it.
 *
 * @internal
 */
export const balanceChanges = (before: bigint, balances: ReadonlyArray<bigint>): Array<BlockChange> =>
  balances.slice(1).flatMap((balance, index) =>
    balance === balances[index] ? [] : [{ block: before + BigInt(index + 1), change: balance - balances[index] }]
  )

// The frames whose `value` moves from `from` to `to`. A `DELEGATECALL` frame repeats the value of its parent and a
// `CALLCODE` frame only checks that its caller holds the value, without a transfer (`DelegateCall` and `CallCode` in
// https://github.com/ethereum/go-ethereum/blob/master/core/vm/evm.go), and a `STATICCALL` frame has no value. A
// `SELFDESTRUCT` frame is left out: not every client traces it.
const MOVING: ReadonlySet<string> = new Set(["CALL", "CREATE", "CREATE2"])

/**
 * The transfers from or to `address` in `frame` and the calls under it, in execution order. A frame with an `error`
 * reverted with every call under it, so the whole subtree is skipped.
 *
 * @internal
 */
export const transfersOf = (address: EvmAddress, frame: EvmCallFrame, internal = false): Array<Transfer> => {
  if (frame.error !== undefined) return []
  const { from, to, value = zero } = frame
  const moved = MOVING.has(frame.type) && to !== undefined && value > zero && (from === address || to === address)
  return [
    ...(moved ? [{ from, to, value, internal }] : []),
    ...(frame.calls ?? []).flatMap((call) => transfersOf(address, call, true))
  ]
}

/**
 * The sum of `valueIn - valueOut - fee` over `movements`: what they changed in the balance of their address.
 *
 * @internal
 */
export const netOf = (movements: ReadonlyArray<Movement>): bigint =>
  movements.reduce((total, movement) => total + movement.valueIn - movement.valueOut - movement.fee, zero)

const sum = (transfers: ReadonlyArray<Transfer>) => transfers.reduce((total, { value }) => total + value, zero)

const ownTransfer = (
  address: EvmAddress,
  { from, to: recipient, value }: EvmBlockWithTransactions["transactions"][number],
  receipt: EvmTransactionReceipt
): Array<Transfer> => {
  // a creation pays its value to the contract it deploys
  const to = recipient ?? receipt.contractAddress
  return to === null || to === undefined || value === zero || (from !== address && to !== address)
    ? []
    : [{ from, to, value, internal: false }]
}

/**
 * One movement per transaction of `block` that `address` sent or that moved value from or to it. The transfers of a
 * transaction come from its trace when `traces` holds one, else from its own `value`, which misses the internal ones.
 *
 * @internal
 */
export const movementsOf = (
  address: EvmAddress,
  block: Pick<EvmBlockWithTransactions, "number" | "timestamp" | "transactions">,
  receipts: ReadonlyArray<EvmTransactionReceipt>,
  traces: ReadonlyArray<EvmTransactionTrace> = []
): Array<Movement> => {
  const receiptOf = new Map(receipts.map((receipt) => [receipt.transactionHash, receipt]))
  const frameOf = new Map(traces.map((trace) => [trace.txHash, trace.result]))
  return block.transactions.flatMap((transaction) => {
    const receipt = receiptOf.get(transaction.hash)
    if (receipt === undefined) return []
    const sent = transaction.from === address
    const failed = receipt.status === 0
    const frame = frameOf.get(transaction.hash)
    const transfers = failed
      ? []
      : frame !== undefined
      ? transfersOf(address, frame)
      : ownTransfer(address, transaction, receipt)
    if (!sent && transfers.length === 0) return []
    return [{
      transactionHash: transaction.hash,
      block: block.number,
      blockTimestamp: block.timestamp,
      transactionIndex: receipt.transactionIndex,
      valueIn: sum(transfers.filter((transfer) => transfer.to === address)),
      valueOut: sum(transfers.filter((transfer) => transfer.from === address)),
      fee: sent ? totalFee(receipt) : zero,
      failed,
      transfers
    }]
  })
}
