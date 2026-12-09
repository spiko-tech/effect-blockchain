/**
 * Decodes the lamport transfers of a `json` transaction from its instructions, for `SolanaIndexer`.
 *
 * @internal
 */
import { getBase58Encoder } from "@solana/kit"
import { type SolanaAddress, SYSTEM_PROGRAM_ADDRESS } from "../SolanaAddress.ts"
import type { SolanaCompiledInstruction, SolanaTransactionInfo } from "../SolanaRpc.ts"

const zero = BigInt(0)
const STAKE_PROGRAM = "Stake11111111111111111111111111111111111111"
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"

/**
 * The shape of `SolanaNativeTransfer`, which this module cannot import from the module that imports it.
 *
 * @internal
 */
export interface Transfer {
  readonly from: SolanaAddress | null
  readonly to: SolanaAddress | null
  readonly value: bigint
  readonly instructionIndex: number
  readonly innerIndex: number | null
}

/**
 * The transfers of a transaction from or to an address, and their sums.
 *
 * @internal
 */
export interface Transfers {
  readonly transfers: ReadonlyArray<Transfer>
  readonly valueIn: bigint
  readonly valueOut: bigint
}

// the account positions of a lamport move and its amount, `"balance"` for the whole balance of the source
interface Move {
  readonly from: number
  readonly to: number
  readonly lamports: bigint | "balance"
}

const u32 = (data: Uint8Array, offset: number): number | undefined =>
  data.length < offset + 4 ? undefined : new DataView(data.buffer, data.byteOffset).getUint32(offset, true)

const u64 = (data: Uint8Array, offset: number): bigint | undefined =>
  data.length < offset + 8 ? undefined : new DataView(data.buffer, data.byteOffset).getBigUint64(offset, true)

const move = (from: number, to: number, lamports: bigint | undefined): Move | undefined =>
  lamports === undefined ? undefined : { from, to, lamports }

// `SystemInstruction`, bincode with a u32 variant and a u64-prefixed `String`
// (https://github.com/anza-xyz/solana-sdk/blob/master/system-interface/src/instruction.rs)
const systemMove = (data: Uint8Array): Move | undefined => {
  switch (u32(data, 0)) {
    case 0: // CreateAccount { lamports, space, owner }
    case 2: // Transfer { lamports }
    case 5: // WithdrawNonceAccount(lamports)
      return move(0, 1, u64(data, 4))
    case 3: { // CreateAccountWithSeed { base, seed, lamports, space, owner }
      const seed = u64(data, 36)
      return seed === undefined ? undefined : move(0, 1, u64(data, 44 + Number(seed)))
    }
    case 11: // TransferWithSeed { lamports, from_seed, from_owner }, accounts [from, base, to]
      return move(0, 2, u64(data, 4))
  }
  return undefined
}

// `StakeInstruction::Withdraw(lamports)` is variant 4
// (https://github.com/solana-program/stake/blob/main/interface/src/instruction.rs)
const stakeMove = (data: Uint8Array): Move | undefined => u32(data, 0) === 4 ? move(0, 1, u64(data, 4)) : undefined

// `TokenInstruction::CloseAccount` is the u8 9 in both programs, whatever bytes follow, and moves every lamport of
// account 0 to account 1
// (https://github.com/solana-program/token/blob/main/interface/src/instruction.rs,
// https://github.com/solana-program/token-2022/blob/main/interface/src/instruction.rs)
const tokenMove = (data: Uint8Array): Move | undefined =>
  data[0] === 9 ? { from: 0, to: 1, lamports: "balance" } : undefined

const decoders = new Map<string, (data: Uint8Array) => Move | undefined>([
  [SYSTEM_PROGRAM_ADDRESS, systemMove],
  [STAKE_PROGRAM, stakeMove],
  [TOKEN_PROGRAM, tokenMove],
  [TOKEN_2022_PROGRAM, tokenMove]
])

const decode = (program: SolanaAddress | undefined, data: string): Move | undefined => {
  const decoder = program === undefined ? undefined : decoders.get(program)
  return decoder?.(new Uint8Array(getBase58Encoder().encode(data)))
}

/**
 * Returns the lamport transfers of `transaction` from or to `address`, in execution order: each top-level instruction
 * followed by its inner instructions, of the System, Stake, Token and Token-2022 instructions that move lamports. What
 * they do not explain of `change`, the net change of the balance of `address` with the fee excluded, comes last as one
 * transfer with a `null` counterparty. A failed transaction moved nothing but its fee.
 *
 * @internal
 */
export const nativeTransfers = (
  { meta, transaction }: SolanaTransactionInfo<"json">,
  address: SolanaAddress,
  change: bigint
): Transfers => {
  const transfers: Array<Transfer> = []
  const { instructions } = transaction.message
  if (meta !== null && meta.err === null) {
    // an account's index runs over the static account keys, then the addresses loaded from lookup tables, writable
    // then readonly (https://solana.com/docs/advanced/versions)
    const keys = [
      ...transaction.message.accountKeys,
      ...meta.loadedAddresses?.writable ?? [],
      ...meta.loadedAddresses?.readonly ?? []
    ]
    // the lamports of each account as the decoded moves leave them, for the amount of a `CloseAccount`
    const balances = [...meta.preBalances]
    const apply = (instruction: SolanaCompiledInstruction, instructionIndex: number, innerIndex: number | null) => {
      const decoded = decode(keys[instruction.programIdIndex], instruction.data)
      if (decoded === undefined) return
      const fromIndex = instruction.accounts[decoded.from]
      const toIndex = instruction.accounts[decoded.to]
      const from = keys[fromIndex]
      const to = keys[toIndex]
      if (from === undefined || to === undefined) return
      const value = decoded.lamports === "balance" ? balances[fromIndex] ?? zero : decoded.lamports
      if (value <= zero) return
      balances[fromIndex] = (balances[fromIndex] ?? zero) - value
      balances[toIndex] = (balances[toIndex] ?? zero) + value
      if (from === address || to === address) transfers.push({ from, to, value, instructionIndex, innerIndex })
    }
    const inner = new Map((meta.innerInstructions ?? []).map((group) => [group.index, group.instructions]))
    instructions.forEach((instruction, index) => {
      apply(instruction, index, null)
      inner.get(index)?.forEach((invoked, position) => apply(invoked, index, position))
    })
  }
  let valueIn = zero
  let valueOut = zero
  for (const { from, to, value } of transfers) {
    if (to === address) valueIn += value
    if (from === address) valueOut += value
  }
  // lamports moved by a program outside the decoded instructions
  const remainder = change - valueIn + valueOut
  const instructionIndex = instructions.length
  if (remainder > zero) {
    transfers.push({ from: null, to: address, value: remainder, instructionIndex, innerIndex: null })
    valueIn += remainder
  } else if (remainder < zero) {
    transfers.push({ from: address, to: null, value: -remainder, instructionIndex, innerIndex: null })
    valueOut -= remainder
  }
  return { transfers, valueIn, valueOut }
}
