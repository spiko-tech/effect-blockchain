import * as Replay from "@effect-blockchain/core/test/utils/replay"
import { SolanaAddress } from "@effect-blockchain/solana/SolanaAddress"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import { SolanaWireTransaction } from "@effect-blockchain/solana/SolanaWireTransaction"
import { describe, expect, it } from "@effect/vitest"
import {
  getBase58Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  isBlockhash
} from "@solana/kit"
import type * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"

// real replies recorded by `scripts/record-fixtures.ts`, replayed through the real layer
const replay = (endpoints: Arr.NonEmptyReadonlyArray<Replay.Endpoint>) => {
  const { check, endpoints: urls, fetch, served } = Replay.replay(new URL("fixtures/", import.meta.url), endpoints)
  const layer = SolanaRpc.layer({ network: "Solana", endpoints: urls, retries: 0 }).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
  )
  const run = <A, E>(f: (rpc: SolanaRpc.SolanaRpc["Service"]) => Effect.Effect<A, E>) =>
    check(
      Effect.gen(function*() {
        return yield* f(yield* SolanaRpc.SolanaRpc)
      }).pipe(Effect.provide(layer))
    )
  return { served, run }
}

const alchemy = (...cases: ReadonlyArray<string>) => replay([{ name: "alchemy", cases: ["getGenesisHash", ...cases] }])

const EUTBL = SolanaAddress.make("6rS8E5CQHLHmLenNNevUdJ9APzKNairr1kfWAM3EhDX3")
const BEFORE = SolanaTransactionHash.make(
  "4x5fSpdWHJPfbt7RWjFcqcNZ8iy31q5bfph7VgXY9oADn6q1a4zGUquoHFmJ9e6WXJ6ai5oLy54q5gyXs32mhZib"
)
const UNTIL = SolanaTransactionHash.make(
  "4HUA4Hbnr6hrEckfA9rzgfibnndv4v9tTvrKQWFtCKjcv8WZ1Co5HRHQCzZrsmfSUAw6uaXJSVYczKYT3F5D5sjR"
)
const TX_1 = SolanaTransactionHash.make(
  "2ijR446DGZ3zFMDdp5JrbonSpRwrvN4bGK7oGiLpn5DpR9eCFHZjMPh89feRiuygcVhhY6HxP64y5xtnVfKJutz1"
)
const TX_2 = SolanaTransactionHash.make(
  "2X2K6U3mUT7PFkcuh3N3u5T7ZaVdYKZh9eEHjfD4U92sYLqduHddwbCDDbZhyQbZZjMPdeKCzLEiNLR2LDWZzake"
)
const UNKNOWN_TX = SolanaTransactionHash.make(
  "5UfDuX7WXYZdgnWkLhKnga5PsaFdMNQdi5SBPYB4RY5UBbQDN3kQz3VEABDaGbNkYPhGMaFKaLwUMcnMnEHG77v"
)
const TX_V0 = SolanaTransactionHash.make(
  "4RDVWk5s7nJUceFyi9XivKi8BYgogvhqyGv3u4HPXiAHyq8Eu6o5QFTHUqrx48vRGfurA7J4yk1cZY4Ybs4J59NF"
)
const TX_V1 = SolanaTransactionHash.make(
  "5Z8AvFjGGhuHVN8DwFGY1Q5uYifPYfXAHYia2Bfx4WTzhr3XoGbpKKrmwHHRsoGcVST7sSAJ4itWwCmtkSuBcL5S"
)
const FAILED_CUSTOM = SolanaTransactionHash.make(
  "65AsgMptVkfYADN4Jv4Av1SJJAErag2FnDaYE8FJGzDAejiDyJr2JUawciHHUG5ApDX38U4w3kNW48cViH7sCWyd"
)
const FAILED_NAMED = SolanaTransactionHash.make(
  "57i2325snWTEZzhRwxfkePj15s5XTKZMEgNCaxzLzVWWjnP7soGfY66iPEm8QK5pkWSF4Y74eHsF6TwaB44ZUnDZ"
)
const BINANCE = SolanaAddress.make("5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9")
const USDC = SolanaAddress.make("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
const TOKEN_PROGRAM = SolanaAddress.make("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
// slots 400001264 to 400001267 were skipped
const SKIPPED_SLOT = 400_001_264
// unsigned v0 transfers of 1 lamport to EUTBL: from BINANCE, then from an address that holds no account
const TRANSFER = SolanaWireTransaction.make(
  "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQABA0jAG1BZAFRV2dywxrzs3LT7Wy6rwamoK1c5K6qkDwTmVvRNf1zV6IwhSfE1H6LSw93Y1mp8rd/3ORnMY9EIQE4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQICAAEMAgAAAAEAAAAAAAAAAA=="
)
const TRANSFER_UNFUNDED = SolanaWireTransaction.make(
  "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQABAzmZGF4hAZXnrjzCLzvpuAbmKzGFNed473dzSiOxrvGWVvRNf1zV6IwhSfE1H6LSw93Y1mp8rd/3ORnMY9EIQE4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQICAAEMAgAAAAEAAAAAAAAAAA=="
)
const finalized = { commitment: "finalized" } as const
const simulation = { ...finalized, sigVerify: false, replaceRecentBlockhash: true } as const
const page1 = { address: EUTBL, before: BEFORE, until: UNTIL, limit: 5, ...finalized }

describe("SolanaRpc fixtures", () => {
  it.effect("fixture: alchemy getGenesisHash", () =>
    alchemy().run((rpc) => rpc.getGenesisHash).pipe(
      Effect.map((hash) => expect(hash).toBe("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
    ))

  it.effect("fixture: alchemy getSlot", () =>
    alchemy("getSlot").run((rpc) => rpc.getSlot(finalized)).pipe(
      // the head moves on every recording: only check it is past the pinned transactions
      Effect.map((slot) => expect(slot > BigInt(443760316)).toBe(true))
    ))

  it.effect("fixture: alchemy getSignaturesForAddress-page-1 and -page-2", () =>
    alchemy("getSignaturesForAddress-page-1", "getSignaturesForAddress-page-2").run((rpc) =>
      Effect.gen(function*() {
        const first = yield* rpc.getSignaturesForAddress(page1)
        expect(first.map((s) => s.slot)).toStrictEqual(
          [443760316, 443117956, 442151719, 441936028, 441897517].map(BigInt)
        )
        expect(first[0]).toStrictEqual({
          signature: TX_1,
          slot: BigInt(443760316),
          blockTime: BigInt(1788372138),
          err: null,
          memo: null
        })
        const last = first[first.length - 1]
        const second = yield* rpc.getSignaturesForAddress({ ...page1, before: last?.signature })
        // the last page stops at `until`, short of `limit`
        expect(second.map((s) => s.slot)).toStrictEqual([441817387, 441419226, 435584879].map(BigInt))
      })
    ))

  it.effect("fixture: alchemy getTransaction-eutbl-1", () =>
    alchemy("getTransaction-eutbl-1").run((rpc) => rpc.getTransaction({ signature: TX_1, ...finalized })).pipe(
      Effect.map((tx) => {
        expect(tx.slot).toBe(BigInt(443760316))
        expect(tx.blockTime).toBe(BigInt(1788372138))
        expect(tx.transaction.startsWith("AVYBJWgkGJhjpWDnX/jt")).toBe(true)
        expect(tx.meta).toMatchObject({
          err: null,
          fee: BigInt(45000),
          preBalances: expect.arrayContaining([BigInt(5740466850), BigInt(3388612899)]),
          loadedAddresses: { writable: [], readonly: [] }
        })
      })
    ))

  it.effect("fixture: alchemy getTransaction-eutbl-2", () =>
    alchemy("getTransaction-eutbl-2").run((rpc) => rpc.getTransaction({ signature: TX_2, ...finalized })).pipe(
      Effect.map((tx) => {
        expect(tx.slot).toBe(BigInt(443117956))
        expect(tx.blockTime).toBe(BigInt(1788168720))
        expect(tx.meta).toMatchObject({
          err: null,
          fee: BigInt(11173),
          preBalances: expect.arrayContaining([BigInt(2485421211)])
        })
      })
    ))

  it.effect("fixture: alchemy getTransaction-eutbl-1-json and -2-json match their base64 recording", () =>
    alchemy(
      "getTransaction-eutbl-1",
      "getTransaction-eutbl-1-json",
      "getTransaction-eutbl-2",
      "getTransaction-eutbl-2-json"
    ).run((rpc) =>
      Effect.forEach([TX_1, TX_2], (signature) =>
        Effect.gen(function*() {
          const base64 = yield* rpc.getTransaction({ signature, ...finalized, encoding: "base64" })
          const json = yield* rpc.getTransaction({ signature, ...finalized, encoding: "json" })
          expect({ ...json, transaction: null }).toStrictEqual({ ...base64, transaction: null })
          // the json message is the base64 wire message, decoded by `@solana/kit`
          const wire = getTransactionDecoder().decode(getBase64Encoder().encode(base64.transaction))
          const message = getCompiledTransactionMessageDecoder().decode(wire.messageBytes)
          if (message.version === 1) throw new Error("v1 messages have no compiled instructions")
          expect(json.transaction).toStrictEqual({
            signatures: [signature],
            message: {
              accountKeys: message.staticAccounts,
              header: {
                numRequiredSignatures: message.header.numSignerAccounts,
                numReadonlySignedAccounts: message.header.numReadonlySignerAccounts,
                numReadonlyUnsignedAccounts: message.header.numReadonlyNonSignerAccounts
              },
              recentBlockhash: message.lifetimeToken,
              instructions: message.instructions.map((instruction) => ({
                programIdIndex: instruction.programAddressIndex,
                accounts: instruction.accountIndices ?? [],
                data: getBase58Decoder().decode(instruction.data ?? new Uint8Array())
              })),
              addressTableLookups: []
            }
          })
          expect(json.transaction.message.accountKeys).toContain(EUTBL)
        }))
    ))

  it.effect("fixture: alchemy getBalance", () =>
    alchemy("getBalance").run((rpc) => rpc.getBalance({ address: BINANCE })).pipe(
      // the balance and the slot move on every recording
      Effect.map(({ slot, value }) => {
        expect(slot > BigInt(466165683)).toBe(true)
        expect(value > BigInt(0)).toBe(true)
      })
    ))

  it.effect("fixture: alchemy getBlockHeight", () =>
    alchemy("getBlockHeight").run((rpc) => rpc.getBlockHeight(finalized)).pipe(
      // the head moves on every recording: only check it is past the first recorded height
      Effect.map((height) => expect(height >= BigInt(448153724)).toBe(true))
    ))

  it.effect("fixture: alchemy getEpochInfo", () =>
    alchemy("getEpochInfo").run((rpc) => rpc.getEpochInfo(finalized)).pipe(
      // the head moves on every recording: only check the slot and the height are one bank's
      Effect.map(({ absoluteSlot, blockHeight, epoch, slotIndex, slotsInEpoch }) => {
        expect(blockHeight >= BigInt(448153724)).toBe(true)
        expect(absoluteSlot > blockHeight).toBe(true)
        expect(absoluteSlot).toBe(epoch * slotsInEpoch + slotIndex)
      })
    ))

  it.effect("fixture: alchemy getSignatureStatuses and -recent", () =>
    alchemy("getSignatureStatuses", "getSignatureStatuses-recent").run((rpc) =>
      Effect.gen(function*() {
        const { slot, value } = yield* rpc.getSignatureStatuses({
          signatures: [TX_1, FAILED_CUSTOM, FAILED_NAMED, UNKNOWN_TX],
          searchTransactionHistory: true
        })
        expect(slot > BigInt(470138739)).toBe(true)
        const finalizedAt = (slot: number) => ({
          slot: BigInt(slot),
          confirmations: null,
          confirmationStatus: "finalized"
        })
        expect(value).toStrictEqual([
          { ...finalizedAt(443760316), err: null },
          { ...finalizedAt(470138739), err: { InstructionError: [1, { Custom: 30 }] } },
          { ...finalizedAt(464777808), err: { InstructionError: [0, "InvalidArgument"] } },
          null
        ])
        // without the history, a transaction older than the node's status cache is unknown
        expect((yield* rpc.getSignatureStatuses({ signatures: [TX_1] })).value).toStrictEqual([null])
      })
    ))

  it.effect("fixture: alchemy getTransaction-v0 and -v0-json decode the same meta, loaded addresses included", () =>
    alchemy("getTransaction-v0", "getTransaction-v0-json").run((rpc) =>
      Effect.gen(function*() {
        const base64 = yield* rpc.getTransaction({ signature: TX_V0, ...finalized })
        const json = yield* rpc.getTransaction({ signature: TX_V0, ...finalized, encoding: "json" })
        expect(json.meta).toStrictEqual(base64.meta)
        expect(json.meta?.loadedAddresses?.writable).toHaveLength(7)
        expect(json.meta?.loadedAddresses?.readonly).toHaveLength(13)
        expect(json.meta).toMatchObject({ err: null, fee: BigInt(9000) })
      })
    ))

  it.effect("fixture: alchemy getTransaction-v1 and -v1-json decode, the message config kept raw", () =>
    alchemy("getTransaction-v1", "getTransaction-v1-json").run((rpc) =>
      Effect.gen(function*() {
        const base64 = yield* rpc.getTransaction({ signature: TX_V1, ...finalized })
        const json = yield* rpc.getTransaction({ signature: TX_V1, ...finalized, encoding: "json" })
        expect({ ...json, transaction: null }).toStrictEqual({ ...base64, transaction: null })
        expect(json.slot).toBe(BigInt(471288908))
        expect(json.meta?.loadedAddresses).toStrictEqual({ writable: [], readonly: [] })
        // the json message is the base64 wire message, decoded by `@solana/kit`
        const wire = getTransactionDecoder().decode(getBase64Encoder().encode(base64.transaction))
        const message = getCompiledTransactionMessageDecoder().decode(wire.messageBytes)
        expect(message.version).toBe(1)
        const { accountKeys, addressTableLookups, header, instructions, recentBlockhash, transactionConfig } =
          json.transaction.message
        expect({ accountKeys, header, recentBlockhash, addressTableLookups }).toStrictEqual({
          accountKeys: message.staticAccounts,
          header: {
            numRequiredSignatures: message.header.numSignerAccounts,
            numReadonlySignedAccounts: message.header.numReadonlySignerAccounts,
            numReadonlyUnsignedAccounts: message.header.numReadonlyNonSignerAccounts
          },
          recentBlockhash: message.lifetimeToken,
          addressTableLookups: undefined
        })
        expect(instructions.length).toBeGreaterThan(0)
        expect(transactionConfig).toStrictEqual({
          computeUnitLimit: "100000",
          heapSize: "32768",
          loadedAccountsDataSizeLimit: "67108864",
          priorityFee: "3000"
        })
      })
    ))

  it.effect("fixture: alchemy getLatestBlockhash", () =>
    alchemy("getLatestBlockhash").run((rpc) => rpc.getLatestBlockhash(finalized)).pipe(
      // the head moves on every recording: only check it is past the first recording
      Effect.map(({ blockhash, lastValidBlockHeight, slot }) => {
        expect(isBlockhash(blockhash)).toBe(true)
        expect(slot >= BigInt(470175015)).toBe(true)
        expect(lastValidBlockHeight >= BigInt(448190049)).toBe(true)
      })
    ))

  it.effect("fixture: alchemy getRecentPrioritizationFees", () =>
    alchemy("getRecentPrioritizationFees").run((rpc) => rpc.getRecentPrioritizationFees({ addresses: [BINANCE] })).pipe(
      // one entry per slot of the node's cache, oldest first
      Effect.map((fees) => {
        expect(fees.length > 0 && fees.length <= 150).toBe(true)
        expect(fees.every(({ prioritizationFee }) => prioritizationFee >= BigInt(0))).toBe(true)
        expect(fees.every(({ slot }, index) => index === 0 || slot > (fees[index - 1]?.slot ?? slot))).toBe(true)
      })
    ))

  it.effect("fixture: alchemy simulateTransaction and -failed", () =>
    alchemy("simulateTransaction", "simulateTransaction-failed").run((rpc) =>
      Effect.gen(function*() {
        const { slot, ...transfer } = yield* rpc.simulateTransaction({ transaction: TRANSFER, ...simulation })
        expect(slot >= BigInt(470175015)).toBe(true)
        expect(transfer).toStrictEqual({
          err: null,
          logs: [
            "Program 11111111111111111111111111111111 invoke [1]",
            "Program 11111111111111111111111111111111 success"
          ],
          unitsConsumed: BigInt(150)
        })
        // the fee payer does not exist: the transaction is refused before it runs
        const unfunded = yield* rpc.simulateTransaction({ transaction: TRANSFER_UNFUNDED, ...simulation })
        expect(unfunded).toMatchObject({ err: "AccountNotFound", logs: [], unitsConsumed: BigInt(0) })
      })
    ))

  it.effect("fixture: alchemy getTransaction-unknown", () =>
    alchemy("getTransaction-unknown").run((rpc) =>
      Effect.flip(rpc.getTransaction({ signature: UNKNOWN_TX, ...finalized }))
    )
      .pipe(
        Effect.map((error) => {
          expect(error).toMatchObject({ reason: { _tag: "Pruned" }, method: "getTransaction", endpoint: "alchemy" })
          expect(error.code).toBeUndefined()
        })
      ))

  // Alchemy ignores `minContextSlot` on getSignaturesForAddress: it answers instead of failing -32016 (`Lagging`)
  it.effect("fixture: alchemy getSignaturesForAddress-min-context-slot", () =>
    alchemy("getSignaturesForAddress-min-context-slot").run((rpc) =>
      rpc.getSignaturesForAddress({ ...page1, minContextSlot: BigInt(999_999_999_999) })
    ).pipe(Effect.map((page) => expect(page.map((s) => s.signature)[0]).toBe(TX_1))))

  it.effect("fixture: alchemy getBlockTime, -skipped and -future", () =>
    alchemy("getBlockTime", "getBlockTime-skipped", "getBlockTime-future").run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getBlockTime({ slot: BigInt(SKIPPED_SLOT - 4) })).toBe(BigInt(1770992168))
        // the public endpoint fails -32009 (`Pruned`) on this skipped slot, Alchemy answers `null`
        expect(yield* rpc.getBlockTime({ slot: BigInt(SKIPPED_SLOT) })).toBeNull()
        const error = yield* Effect.flip(rpc.getBlockTime({ slot: BigInt(999_999_999_999) }))
        expect(error).toMatchObject({ reason: { _tag: "Lagging" }, code: -32004, method: "getBlockTime" })
      })
    ))

  it.effect("fixture: alchemy getBlocksWithLimit", () =>
    alchemy("getBlocksWithLimit").run((rpc) =>
      rpc.getBlocksWithLimit({ startSlot: BigInt(SKIPPED_SLOT - 4), limit: 10, ...finalized })
    ).pipe(
      Effect.map((slots) =>
        expect(slots).toStrictEqual(
          [400001260, 400001261, 400001262, 400001263, 400001268, 400001269, 400001270, 400001271, 400001272, 400001273]
            .map(BigInt)
        )
      )
    ))

  it.effect("fixture: alchemy getTokenAccountsByOwner", () =>
    alchemy("getTokenAccountsByOwner").run((rpc) =>
      rpc.getTokenAccountsByOwner({ owner: BINANCE, filter: { mint: USDC }, ...finalized })
    ).pipe(
      // the accounts and the slot move on every recording
      Effect.map(({ slot, value }) => {
        expect(slot >= BigInt(471326423)).toBe(true)
        expect(value.length).toBeGreaterThan(0)
        expect(value.every(({ account }) => account.owner === TOKEN_PROGRAM && account.lamports > BigInt(0))).toBe(true)
        // the fields the library does not type kept as JSON, the u64 `rentEpoch` exact
        expect(value[0]?.account).toMatchObject({
          data: ["", "base64"],
          executable: false,
          rentEpoch: "18446744073709551615",
          space: "165"
        })
      })
    ))

  it.effect("fixture: alchemy getTokenAccountsByOwner-min-context-slot", () =>
    alchemy("getTokenAccountsByOwner-min-context-slot").run((rpc) =>
      Effect.flip(
        rpc.getTokenAccountsByOwner({
          owner: BINANCE,
          filter: { mint: USDC },
          ...finalized,
          minContextSlot: BigInt(999_999_999_999)
        })
      )
    ).pipe(
      Effect.map((error) =>
        expect(error).toMatchObject({ reason: { _tag: "Lagging" }, code: -32016, method: "getTokenAccountsByOwner" })
      )
    ))

  // the supply, the balances and the slot move on every recording
  it.effect("fixture: alchemy getAccountInfo-mint", () =>
    alchemy("getAccountInfo-mint").run((rpc) => rpc.getAccountInfo({ address: USDC, encoding: "base64", ...finalized }))
      .pipe(
        Effect.map(({ slot, value }) => {
          expect(slot >= BigInt(471493779)).toBe(true)
          expect(value).toMatchObject({ owner: TOKEN_PROGRAM, executable: false, rentEpoch: "18446744073709551615" })
          expect(value?.data[1]).toBe("base64")
          // a token mint is 82 bytes
          expect(getBase64Encoder().encode(value?.data[0] ?? "").length).toBe(82)
        })
      ))

  it.effect("fixture: alchemy getAccountInfo-mint-json-parsed", () =>
    alchemy("getAccountInfo-mint-json-parsed").run((rpc) =>
      rpc.getAccountInfo({ address: USDC, encoding: "jsonParsed", ...finalized })
    ).pipe(
      Effect.map(({ value }) => {
        expect(value).toMatchObject({
          owner: TOKEN_PROGRAM,
          executable: false,
          space: "82",
          data: { program: "spl-token", space: "82", parsed: { type: "mint", info: { decimals: "6" } } }
        })
        expect(value?.lamports).toBeGreaterThan(BigInt(0))
      })
    ))

  it.effect("fixture: alchemy getAccountInfo-token-account", () =>
    alchemy("getAccountInfo-token-account").run((rpc) =>
      rpc.getAccountInfo({
        address: SolanaAddress.make("2ocS3orPq3jyszjsJ4NozKWyhdotr3csDjAizmkj65aH"),
        encoding: "jsonParsed",
        ...finalized
      })
    ).pipe(
      Effect.map(({ value }) =>
        expect(value).toMatchObject({
          owner: TOKEN_PROGRAM,
          lamports: BigInt(2500000),
          data: { program: "spl-token", parsed: { type: "account", info: { mint: USDC, owner: BINANCE } } }
        })
      )
    ))

  it.effect("fixture: alchemy getAccountInfo-missing", () =>
    alchemy("getAccountInfo-missing").run((rpc) =>
      rpc.getAccountInfo({
        address: SolanaAddress.make("A975p78TG57v2wg61tn1kfzFcCU7nU1K8V39wWqmfeWd"),
        encoding: "base64",
        ...finalized
      })
    ).pipe(Effect.map(({ value }) => expect(value).toBeNull())))

  it.effect("fixture: alchemy invalid-params", () =>
    alchemy("invalid-params").run((rpc) =>
      Effect.flip(rpc.getSignaturesForAddress({ address: EUTBL, limit: 0, ...finalized }))
    ).pipe(Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: -32602 }))))

  it.effect("fixture: alchemy invalid-key", () =>
    replay([{ name: "alchemy", cases: ["invalid-key"] }]).run((rpc) => Effect.flip(rpc.getSlot(finalized))).pipe(
      Effect.map((error) =>
        // HTTP 401 with a JSON-RPC -32600 body: Rejected by its code, another endpoint may hold a valid key
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: -32600, method: "getGenesisHash" })
      )
    ))

  it.effect("fixture: alchemy fallback from invalid-key", () => {
    const { run, served } = replay([
      { name: "alchemy-invalid-key", provider: "alchemy", cases: ["invalid-key"] },
      { name: "alchemy", cases: ["getGenesisHash", "getTransaction-eutbl-1"] }
    ])
    return run((rpc) => rpc.getTransaction({ signature: TX_1, ...finalized })).pipe(Effect.map((tx) => {
      expect(tx.slot).toBe(BigInt(443760316))
      expect(served).toStrictEqual([
        "alchemy-invalid-key invalid-key",
        "alchemy getGenesisHash",
        "alchemy getTransaction-eutbl-1"
      ])
    }))
  })
})
