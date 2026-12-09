import * as Replay from "@effect-blockchain/core/test/utils/replay"
import { SolanaAddress, SYSTEM_PROGRAM_ADDRESS } from "@effect-blockchain/solana/SolanaAddress"
import { nativeChange } from "@effect-blockchain/solana/SolanaIndexer"
import type {
  SolanaCompiledInstruction as Instruction,
  SolanaTransactionInfo
} from "@effect-blockchain/solana/SolanaRpc"
import { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import { getBase58Decoder } from "@solana/kit"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { parse } from "../src/internal/bigIntJson.ts"
import { nativeTransfers, type Transfer } from "../src/internal/nativeTransfers.ts"
import * as RpcMethods from "../src/internal/rpcMethods.ts"

const fixtures = new URL("fixtures/", import.meta.url)
const Reply = Schema.Struct({ result: Schema.NullOr(RpcMethods.getTransaction("json").result) })

const recorded = (name: string): SolanaTransactionInfo<"json"> => {
  const { result } = Schema.decodeUnknownSync(Reply)(parse(Replay.load(fixtures, "alchemy", name).body))
  if (result === null || typeof result.transaction === "string") throw new Error(`${name} has no json transaction`)
  return { ...result, transaction: result.transaction }
}

// the net change of the balance of `address` with the fee excluded, as `fetchNativeMovements` computes it
const changeOf = (transaction: SolanaTransactionInfo<"json">, address: SolanaAddress) =>
  Option.getOrThrow(nativeChange(transaction, address)) +
  (transaction.transaction.message.accountKeys[0] === address ? transaction.meta?.fee ?? BigInt(0) : BigInt(0))

const transfer = (
  from: string | null,
  to: string | null,
  value: number,
  instructionIndex: number,
  innerIndex: number | null = null
): Transfer => ({
  from: from === null ? null : SolanaAddress.make(from),
  to: to === null ? null : SolanaAddress.make(to),
  value: BigInt(value),
  instructionIndex,
  innerIndex
})

describe("nativeTransfers on recorded mainnet transactions", () => {
  const cases: ReadonlyArray<{
    readonly name: string
    readonly fixture: string
    readonly address: string
    readonly transfers: ReadonlyArray<Transfer>
  }> = [
    {
      name: "a Stake Withdraw invoked by a stake pool, forwarded, then a tip, in execution order",
      fixture: "getTransaction-transfers-stake-withdraw-json",
      address: "LionX7R69tL1EEcpRkJ9jRuwV7bi4jFoKmZZnxiVK6y",
      transfers: [
        transfer(
          "BgKUXdS29YcHCFrPm5M8oLHiTzZaMDjsebggjoaQ6KFL",
          "LionX7R69tL1EEcpRkJ9jRuwV7bi4jFoKmZZnxiVK6y",
          187601214,
          0,
          6
        ),
        transfer(
          "LionX7R69tL1EEcpRkJ9jRuwV7bi4jFoKmZZnxiVK6y",
          "CADrpJfQsBMpJeEPLLZKTJ5TRDyKGmL3U2EX726NjANi",
          187601214,
          0,
          7
        ),
        transfer("LionX7R69tL1EEcpRkJ9jRuwV7bi4jFoKmZZnxiVK6y", "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY", 1000, 1)
      ]
    },
    {
      name: "a System Transfer invoked from a program address loaded from a lookup table",
      fixture: "getTransaction-transfers-cpi-json",
      address: "CyFyS9tGZXcbZV2SDN8xU1aUqsbrbz65hvb1tnAcjdmG",
      transfers: [
        transfer(
          "BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s",
          "CyFyS9tGZXcbZV2SDN8xU1aUqsbrbz65hvb1tnAcjdmG",
          33910094,
          2,
          3
        )
      ]
    },
    {
      name: "a System Transfer to an address loaded from a lookup table",
      fixture: "getTransaction-transfers-lookup-table-json",
      address: "Gx4MBPb1vqZLJajZmsKLg8fGw9ErhoKsR8LeKcCKFyak",
      transfers: [
        transfer(
          "DFZcDnmEYNUK1khquZzx5dQYiEyjJ3N5STqaDVLZ88ZU",
          "Gx4MBPb1vqZLJajZmsKLg8fGw9ErhoKsR8LeKcCKFyak",
          1,
          2,
          1
        )
      ]
    },
    {
      // the swap output reaches the closed account by a token transfer, which is not decoded
      name: "a token account created, then closed back, a transfer out, and a remainder",
      fixture: "getTransaction-transfers-close-account-json",
      address: "HrS5Hq8sh13ZgVA8CZ2jsCBreoCtPcuTKjHMhpBpT3Uv",
      transfers: [
        transfer(
          "HrS5Hq8sh13ZgVA8CZ2jsCBreoCtPcuTKjHMhpBpT3Uv",
          "upz1JT4cQiXpHd8gFk9vF6mRBZBEaQjFKzT1hGSNZx3",
          1488440,
          0,
          1
        ),
        transfer(
          "upz1JT4cQiXpHd8gFk9vF6mRBZBEaQjFKzT1hGSNZx3",
          "HrS5Hq8sh13ZgVA8CZ2jsCBreoCtPcuTKjHMhpBpT3Uv",
          1488440,
          2
        ),
        transfer(
          "HrS5Hq8sh13ZgVA8CZ2jsCBreoCtPcuTKjHMhpBpT3Uv",
          "95cfoy472fcQHaw4tPGBTKpn6ZQnfEPfBgDQx6gcRmRg",
          1000000,
          3
        ),
        transfer(null, "HrS5Hq8sh13ZgVA8CZ2jsCBreoCtPcuTKjHMhpBpT3Uv", 6309433776, 5)
      ]
    },
    {
      name: "lamports a program credits from an account it owns, as a remainder",
      fixture: "getTransaction-v0-json",
      address: "7w9pci1q2pqtAGszPyR6Lz4Z6domPZD1xZzhmuwG9D9M",
      transfers: [transfer(null, "7w9pci1q2pqtAGszPyR6Lz4Z6domPZD1xZzhmuwG9D9M", 40647, 7)]
    },
    {
      name: "nothing for a failed transaction",
      fixture: "getTransaction-movements-1-json",
      address: "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9",
      transfers: []
    }
  ]

  it.each(cases)("$name", ({ address, fixture, transfers }) => {
    const transaction = recorded(fixture)
    const change = changeOf(transaction, SolanaAddress.make(address))
    const result = nativeTransfers(transaction, SolanaAddress.make(address), change)
    expect(result.transfers).toStrictEqual(transfers)
    expect(result.valueIn - result.valueOut).toBe(change)
  })
})

const key = (byte: number) => SolanaAddress.make(getBase58Decoder().decode(new Uint8Array(32).fill(byte)))
const A = key(1)
const B = key(2)
const C = key(3)
const STAKE = SolanaAddress.make("Stake11111111111111111111111111111111111111")
const TOKEN_2022 = SolanaAddress.make("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")
const OTHER_PROGRAM = key(9)
// account positions of the synthetic transactions
const KEYS = [A, B, C, SYSTEM_PROGRAM_ADDRESS, STAKE, TOKEN_2022, OTHER_PROGRAM]
const [a, b, c, system, stake, token2022, other] = KEYS.map((_, i) => i)

const u32 = (value: number) => {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, value, true)
  return bytes
}
const u64 = (value: number) => {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true)
  return bytes
}
const data = (...parts: ReadonlyArray<Uint8Array>) =>
  getBase58Decoder().decode(new Uint8Array(parts.flatMap((p) => [...p])))
const seed = (text: string) => [u64(text.length), new TextEncoder().encode(text)]
const pubkey = new Uint8Array(32).fill(7)

const instruction = (programIdIndex: number, accounts: ReadonlyArray<number>, bytes: string): Instruction => ({
  programIdIndex,
  accounts,
  data: bytes
})
const systemTransfer = (from: number, to: number, lamports: number) =>
  instruction(system, [from, to], data(u32(2), u64(lamports)))

const synthetic = (options: {
  readonly instructions: ReadonlyArray<Instruction>
  readonly inner?: ReadonlyArray<{ readonly index: number; readonly instructions: ReadonlyArray<Instruction> }>
  readonly preBalances?: ReadonlyArray<number>
  readonly err?: Schema.Json
}): SolanaTransactionInfo<"json"> => ({
  slot: BigInt(1),
  blockTime: null,
  transaction: {
    signatures: [SolanaTransactionHash.make(getBase58Decoder().decode(new Uint8Array(64).fill(5)))],
    message: {
      accountKeys: KEYS,
      header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 4 },
      recentBlockhash: getBase58Decoder().decode(new Uint8Array(32).fill(6)),
      instructions: options.instructions
    }
  },
  meta: {
    err: options.err ?? null,
    fee: BigInt(5000),
    preBalances: (options.preBalances ?? KEYS.map(() => 0)).map(BigInt),
    postBalances: KEYS.map(() => BigInt(0)),
    innerInstructions: options.inner?.map((group) => ({
      index: group.index,
      instructions: group.instructions.map((invoked) => ({ ...invoked, stackHeight: 2 }))
    })) ?? null
  }
})

describe("nativeTransfers", () => {
  const cases: ReadonlyArray<{
    readonly name: string
    readonly transaction: SolanaTransactionInfo<"json">
    readonly change: number
    readonly transfers: ReadonlyArray<Transfer>
  }> = [
    {
      name: "System CreateAccount",
      transaction: synthetic({ instructions: [instruction(system, [a, b], data(u32(0), u64(10), u64(165), pubkey))] }),
      change: -10,
      transfers: [transfer(A, B, 10, 0)]
    },
    {
      name: "System CreateAccountWithSeed, the lamports after the seed",
      transaction: synthetic({
        instructions: [instruction(system, [a, b, a], data(u32(3), pubkey, ...seed("vault"), u64(11), u64(0), pubkey))]
      }),
      change: -11,
      transfers: [transfer(A, B, 11, 0)]
    },
    {
      name: "System WithdrawNonceAccount",
      transaction: synthetic({ instructions: [instruction(system, [b, a, c, c, a], data(u32(5), u64(12)))] }),
      change: 12,
      transfers: [transfer(B, A, 12, 0)]
    },
    {
      name: "System TransferWithSeed, to its third account",
      transaction: synthetic({
        instructions: [instruction(system, [b, c, a], data(u32(11), u64(13), ...seed("s"), pubkey))]
      }),
      change: 13,
      transfers: [transfer(B, A, 13, 0)]
    },
    {
      name: "Stake Withdraw",
      transaction: synthetic({ instructions: [instruction(stake, [b, a, c, c, a], data(u32(4), u64(14)))] }),
      change: 14,
      transfers: [transfer(B, A, 14, 0)]
    },
    {
      name: "CloseAccount of the balance left by the earlier moves, after the inner ones of the previous instruction",
      transaction: synthetic({
        preBalances: [0, 0, 100, 0, 0, 0, 0],
        instructions: [systemTransfer(c, b, 30), instruction(token2022, [c, a, a], data(new Uint8Array([9])))],
        inner: [{ index: 0, instructions: [systemTransfer(a, c, 5), systemTransfer(b, c, 1)] }]
      }),
      change: 71,
      transfers: [transfer(A, C, 5, 0, 0), transfer(C, A, 76, 1)]
    },
    {
      name: "CloseAccount with bytes after its discriminator",
      transaction: synthetic({
        preBalances: [0, 0, 8, 0, 0, 0, 0],
        instructions: [instruction(token2022, [c, a, a], data(new Uint8Array([9, 0])))]
      }),
      change: 8,
      transfers: [transfer(C, A, 8, 0)]
    },
    {
      name: "a transfer to itself, once",
      transaction: synthetic({ instructions: [systemTransfer(a, a, 7)] }),
      change: 0,
      transfers: [transfer(A, A, 7, 0)]
    },
    {
      name: "nothing for zero lamports, other programs, other variants, short data or transfers between others",
      transaction: synthetic({
        instructions: [
          systemTransfer(a, b, 0),
          instruction(other, [a, b], data(u32(2), u64(1))),
          instruction(system, [a], data(u32(1), pubkey)),
          instruction(system, [a, b], data(u32(2), u32(1))),
          instruction(system, [a, b], data(u32(3), pubkey)),
          instruction(stake, [b, a], data(u32(3), u64(1))),
          instruction(token2022, [b, a, a], data(new Uint8Array([3]))),
          instruction(system, [a, 99], data(u32(2), u64(1))),
          systemTransfer(b, c, 1)
        ]
      }),
      change: 0,
      transfers: []
    },
    {
      name: "a remainder out, after the last instruction",
      transaction: synthetic({ instructions: [systemTransfer(b, a, 3)] }),
      change: -2,
      transfers: [transfer(B, A, 3, 0), transfer(A, null, 5, 1)]
    },
    {
      name: "nothing decoded for a failed transaction",
      transaction: synthetic({ instructions: [systemTransfer(a, b, 3)], err: { InstructionError: ["0", "Custom"] } }),
      change: 0,
      transfers: []
    }
  ]

  it.each(cases)("$name", ({ change, transaction, transfers }) => {
    const result = nativeTransfers(transaction, A, BigInt(change))
    expect(result.transfers).toStrictEqual(transfers)
    expect(result.valueIn - result.valueOut).toBe(BigInt(change))
  })

  it("counts a transfer to itself in both sums", () => {
    const result = nativeTransfers(synthetic({ instructions: [systemTransfer(a, a, 7)] }), A, BigInt(0))
    expect([result.valueIn, result.valueOut]).toStrictEqual([BigInt(7), BigInt(7)])
  })

  it("moves nothing without a meta", () => {
    const transaction = { ...synthetic({ instructions: [systemTransfer(a, b, 3)] }), meta: null }
    expect(nativeTransfers(transaction, A, BigInt(0))).toStrictEqual({
      transfers: [],
      valueIn: BigInt(0),
      valueOut: BigInt(0)
    })
  })
})
