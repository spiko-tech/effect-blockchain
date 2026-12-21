import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { SolanaAddress } from "@effect-blockchain/solana/SolanaAddress"
import * as SolanaIndexer from "@effect-blockchain/solana/SolanaIndexer"
import * as SolanaNetwork from "@effect-blockchain/solana/SolanaNetwork"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import { getBase58Decoder } from "@solana/kit"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"

// the `SolanaRpc` members these tests never call
const unused = {
  request: () => Effect.die("unused"),
  getFirstAvailableBlock: Effect.die("unused"),
  getRetainedSignatureStatus: () => Effect.die("unused"),
  minimumLedgerSlot: Effect.die("unused"),
  getHighestSnapshotSlot: Effect.die("unused"),
  getMaxRetransmitSlot: Effect.die("unused"),
  getMaxShredInsertSlot: Effect.die("unused"),
  getHealth: Effect.die("unused"),
  getVersion: Effect.die("unused"),
  getIdentity: Effect.die("unused"),
  getClusterNodes: Effect.die("unused"),
  getEpochSchedule: Effect.die("unused"),
  getInflationRate: Effect.die("unused"),
  getBlock: () => Effect.die("unused"),
  getBlockCommitment: () => Effect.die("unused"),
  getBlockProduction: () => Effect.die("unused"),
  getBlocks: () => Effect.die("unused"),
  getSlotLeader: () => Effect.die("unused"),
  getSlotLeaders: () => Effect.die("unused"),
  getLeaderSchedule: () => Effect.die("unused"),
  getRecentPerformanceSamples: () => Effect.die("unused"),
  getMultipleAccounts: () => Effect.die("unused"),
  getProgramAccounts: () => Effect.die("unused"),
  getLargestAccounts: () => Effect.die("unused"),
  getMinimumBalanceForRentExemption: () => Effect.die("unused"),
  getTokenAccountBalance: () => Effect.die("unused"),
  getTokenAccountsByDelegate: () => Effect.die("unused"),
  getTokenLargestAccounts: () => Effect.die("unused"),
  getTokenSupply: () => Effect.die("unused"),
  getFeeForMessage: () => Effect.die("unused"),
  getTransactionCount: () => Effect.die("unused"),
  isBlockhashValid: () => Effect.die("unused"),
  requestAirdrop: () => Effect.die("unused"),
  getSupply: () => Effect.die("unused"),
  getVoteAccounts: () => Effect.die("unused"),
  getStakeMinimumDelegation: () => Effect.die("unused"),
  getInflationGovernor: () => Effect.die("unused"),
  getInflationReward: () => Effect.die("unused")
}

const ADDRESS = SolanaAddress.make("5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9")
const OTHER = SolanaAddress.make("6rS8E5CQHLHmLenNNevUdJ9APzKNairr1kfWAM3EhDX3")

const signature = (n: number) =>
  SolanaTransactionHash.make(getBase58Decoder().decode(new Uint8Array(64).map((_, i) => i === 0 ? n : 7)))

interface Tx {
  readonly slot: number
  readonly post: number
  // `ADDRESS` is a loaded writable address by default, a static key of a legacy transaction, its fee payer, absent, or
  // without meta
  readonly shape?: "legacy" | "payer" | "missing" | "noMeta"
  readonly failed?: boolean
  // the `blockTime` of `getTransaction`, `timeOf(slot)` by default, and of the `getSignaturesForAddress` entry, `null`
  // by default
  readonly blockTime?: number | null
  readonly listedBlockTime?: number
}

const timeOf = (slot: number) => 1700000000 + slot

const instructionError = { InstructionError: ["0", { Custom: "1" }] }

/**
 * A fake `SolanaRpc`: `txs` in chain order, each moving the balance of `ADDRESS` from the previous `post` (0 for the
 * first) to its own, `getBalance` answering `balance` at `balanceSlot`, the finalized `head` by default. Every call is logged in `state.calls`,
 * a transaction by its index in `txs`, and the call numbered `n` (from 1) fails with `failAt.get(n)`.
 */
const fakeRpc = (options: {
  readonly head: number
  readonly txs: ReadonlyArray<Tx>
  readonly balance?: number
  readonly balanceSlot?: number
  readonly failAt?: ReadonlyMap<number, JsonRpc.Reason>
}) => {
  const state = { head: BigInt(options.head), calls: new Array<string>() }
  const call = <A>(method: string, value: () => A) =>
    Effect.suspend(() => {
      state.calls.push(method)
      const reason = options.failAt?.get(state.calls.length)
      return reason === undefined
        ? Effect.sync(value)
        : Effect.fail(new SolanaRpc.SolanaRpcError({ reason, method, endpoint: "fake", cause: new Error(reason._tag) }))
    })
  const infos = options.txs.map((tx, i): SolanaRpc.SolanaSignatureInfo => ({
    signature: signature(i),
    slot: BigInt(tx.slot),
    blockTime: tx.listedBlockTime === undefined ? null : BigInt(tx.listedBlockTime),
    err: tx.failed === true ? instructionError : null,
    memo: null
  }))
  // a page holds 1000 signatures: the history is newest first
  const history = Arr.reverse(infos)
  function getTransaction(
    options: SolanaRpc.SolanaTransactionQuery & { readonly encoding?: "base64" | undefined }
  ): Effect.Effect<SolanaRpc.SolanaTransactionInfo, SolanaRpc.SolanaRpcError>
  function getTransaction<Encoding extends SolanaRpc.SolanaTransactionEncoding>(
    options: SolanaRpc.SolanaTransactionQuery & { readonly encoding: Encoding }
  ): Effect.Effect<SolanaRpc.SolanaTransactionInfo<Encoding>, SolanaRpc.SolanaRpcError>
  function getTransaction(
    query: SolanaRpc.SolanaTransactionQuery & { readonly encoding?: SolanaRpc.SolanaTransactionEncoding | undefined }
  ): Effect.Effect<
    SolanaRpc.SolanaTransactionInfo<SolanaRpc.SolanaTransactionEncoding>,
    SolanaRpc.SolanaRpcError
  > {
    const index = infos.findIndex((e) => e.signature === query.signature)
    const tx = options.txs[index]
    const balances = (own: number): Array<bigint> =>
      tx?.shape === "payer" ? [BigInt(own), BigInt(1)] : [BigInt(1), BigInt(own)]
    return call(`getTransaction ${index} ${query.encoding}`, () => ({
      slot: BigInt(tx?.slot ?? 0),
      blockTime: tx === undefined || tx.blockTime === null ? null : BigInt(tx.blockTime ?? timeOf(tx.slot)),
      transaction: {
        signatures: [query.signature],
        message: {
          accountKeys: tx?.shape === "legacy"
            ? [OTHER, ADDRESS]
            : tx?.shape === "payer"
            ? [ADDRESS, OTHER]
            : [OTHER],
          header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
          recentBlockhash: "",
          instructions: []
        }
      },
      meta: tx?.shape === "noMeta" ? null : {
        err: tx?.failed === true ? instructionError : null,
        fee: BigInt(5000),
        preBalances: balances(options.txs[index - 1]?.post ?? 0),
        postBalances: balances(tx?.post ?? 0),
        ...tx?.shape === "legacy" || tx?.shape === "payer" ? {} : {
          loadedAddresses: { writable: tx?.shape === "missing" ? [] : [ADDRESS], readonly: [] }
        }
      }
    }))
  }
  const layer = Layer.succeed(
    SolanaRpc.SolanaRpc,
    SolanaRpc.SolanaRpc.of({
      network: SolanaNetwork.make("Solana"),
      ...unused,
      getGenesisHash: Effect.die("unused"),
      getSlot: () => call("getSlot", () => state.head),
      getBlockHeight: () => Effect.die("unused"),
      getEpochInfo: () => Effect.die("unused"),
      getBlockTime: () => Effect.die("unused"),
      getBlocksWithLimit: () => Effect.die("unused"),
      getTokenAccountsByOwner: () => Effect.die("unused"),
      getAccountInfo: () => Effect.die("unused"),
      getSignatureStatuses: () => Effect.die("unused"),
      getBalance: ({ address }) =>
        call("getBalance", () => {
          expect(address).toBe(ADDRESS)
          return { slot: BigInt(options.balanceSlot ?? state.head), value: BigInt(options.balance ?? 0) }
        }),
      getLatestBlockhash: () => Effect.die("unused"),
      simulateTransaction: () => Effect.die("unused"),
      getRecentPrioritizationFees: () => Effect.die("unused"),
      sendTransaction: () => Effect.die("unused"),
      getSignaturesForAddress: ({ address, before, limit }) =>
        call("getSignaturesForAddress", () => {
          expect(address).toBe(ADDRESS)
          const start = history.findIndex((e) => e.signature === before) + 1
          return history.slice(start, start + (limit ?? 1000))
        }),
      getTransaction
    })
  )
  return { layer, state }
}

const provide = <A, E>(
  effect: Effect.Effect<A, E, SolanaIndexer.SolanaIndexer>,
  rpc: Layer.Layer<SolanaRpc.SolanaRpc>,
  confirmations = 0
) => effect.pipe(Effect.provide(SolanaIndexer.layer({ confirmations }).pipe(Layer.provide(rpc))))

const fetch = (block: number) =>
  Effect.gen(function*() {
    return yield* (yield* SolanaIndexer.SolanaIndexer).fetchNativeBalance({ address: ADDRESS, block: BigInt(block) })
  })

const getTransactions = (state: { readonly calls: ReadonlyArray<string> }) =>
  state.calls.filter((c) => c.startsWith("getTransaction"))

// balances 100 after slot 10, 250 after slot 20 (two in slot 20), 50 after slot 30
const txs: ReadonlyArray<Tx> = [{ slot: 10, post: 100 }, { slot: 20, post: 200 }, { slot: 20, post: 250 }, {
  slot: 30,
  post: 50
}]

type FetchOptions = { readonly retry?: Schedule.Schedule<unknown, SolanaRpc.SolanaRpcError> | undefined }

describe("SolanaIndexer.fetchNativeBalance", () => {
  it.effect("reads the postBalances of the newest transaction at or before the block, in json", () => {
    const { layer, state } = fakeRpc({ head: 100, txs })
    return provide(Effect.all([fetch(10), fetch(25), fetch(20)]), layer).pipe(Effect.map((balances) => {
      expect(balances).toStrictEqual([100, 250, 250].map(BigInt))
      expect(state.calls).toStrictEqual([
        "getSlot",
        "getSignaturesForAddress",
        "getTransaction 0 json",
        "getSlot",
        "getSignaturesForAddress",
        "getTransaction 2 json",
        "getSlot",
        "getSignaturesForAddress",
        "getTransaction 2 json"
      ])
    }))
  })

  it.effect("reads the preBalances of the first transaction after a block before any", () => {
    const { layer, state } = fakeRpc({ head: 100, txs: [{ slot: 10, post: 100 }, { slot: 20, post: 300 }] })
    return provide(Effect.all([fetch(15), fetch(5)]), layer).pipe(Effect.map((balances) => {
      expect(balances).toStrictEqual([100, 0].map(BigInt))
      expect(getTransactions(state)).toStrictEqual(["getTransaction 0 json", "getTransaction 0 json"])
    }))
  })

  it.effect("reads 0 below the confirmed head for an address without transactions", () => {
    const { layer, state } = fakeRpc({ head: 100, txs: [], balance: 7 })
    return provide(fetch(99), layer).pipe(Effect.map((balance) => {
      expect(balance).toBe(BigInt(0))
      expect(state.calls).toStrictEqual(["getSlot", "getSignaturesForAddress"])
    }))
  })

  it.effect("reads getBalance at or above the confirmed head when no transaction is newer", () =>
    Effect.gen(function*() {
      for (const [history, block] of [[txs, 100], [txs, 1000], [[], 100]] as const) {
        const { layer, state } = fakeRpc({ head: 100, txs: history, balance: 7 })
        expect(yield* provide(fetch(block), layer)).toBe(BigInt(7))
        expect(state.calls).toStrictEqual(["getSlot", "getBalance", "getSignaturesForAddress"])
      }
    }))

  it.effect("reads the transaction at the confirmed head when one is newer than the block", () => {
    // confirmed head 28: the transaction at slot 30 is finalized but above it
    const { layer, state } = fakeRpc({ head: 30, txs, balance: 7 })
    return provide(fetch(28), layer, 2).pipe(Effect.map((balance) => {
      expect(balance).toBe(BigInt(250))
      expect(state.calls).toStrictEqual(["getSlot", "getBalance", "getSignaturesForAddress", "getTransaction 2 json"])
    }))
  })

  it.effect("reads the transaction when getBalance answers below a newer transaction under the block", () => {
    // a transaction lands at slot 30 after getBalance answered at slot 25
    const { layer, state } = fakeRpc({ head: 30, txs, balance: 7, balanceSlot: 25 })
    return provide(fetch(40), layer).pipe(Effect.map((balance) => {
      expect(balance).toBe(BigInt(50))
      expect(state.calls).toStrictEqual(["getSlot", "getBalance", "getSignaturesForAddress", "getTransaction 3 json"])
    }))
  })

  it.effect("reads a static key of a legacy transaction without loaded addresses", () => {
    const { layer } = fakeRpc({ head: 100, txs: [{ slot: 10, post: 100, shape: "legacy" }] })
    return provide(fetch(50), layer).pipe(Effect.map((balance) => expect(balance).toBe(BigInt(100))))
  })

  for (const shape of ["missing", "noMeta"] as const) {
    it.effect(`fails InvalidResponse when the transaction ${shape === "missing" ? "omits the address" : "has no meta"}`, () => {
      const { layer } = fakeRpc({ head: 100, txs: [{ slot: 10, post: 100, shape }] })
      return provide(Effect.flip(fetch(50)), layer).pipe(Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "InvalidResponse" }, method: "getTransaction" })
      }))
    })
  }
})

describe("SolanaIndexer.fetchNativeBalances", () => {
  const fetchAll = (blocks: ReadonlyArray<number>) =>
    Effect.gen(function*() {
      return yield* (yield* SolanaIndexer.SolanaIndexer).fetchNativeBalances({
        address: ADDRESS,
        blocks: blocks.map(BigInt)
      })
    })

  it.effect("lists once and reads each transaction once, in the order of blocks", () => {
    // balances 100 after slot 10, 300 after slot 20
    const { layer, state } = fakeRpc({ head: 100, txs: [{ slot: 10, post: 100 }, { slot: 20, post: 300 }] })
    return provide(fetchAll([25, 5, 15, 25, 12, 20]), layer).pipe(Effect.map((balances) => {
      expect(balances).toStrictEqual([300, 0, 100, 300, 100, 300].map(BigInt))
      expect(state.calls).toStrictEqual([
        "getSlot",
        "getSignaturesForAddress",
        "getTransaction 1 json",
        "getTransaction 0 json"
      ])
    }))
  })

  it.effect("reads getBalance for a block at the confirmed head and the transactions for the others", () => {
    const { layer, state } = fakeRpc({ head: 100, txs, balance: 7 })
    return provide(fetchAll([15, 100]), layer).pipe(Effect.map((balances) => {
      expect(balances).toStrictEqual([100, 7].map(BigInt))
      expect(state.calls).toStrictEqual(["getSlot", "getBalance", "getSignaturesForAddress", "getTransaction 0 json"])
    }))
  })

  it.effect("reads 0 for an address without transactions", () => {
    const { layer, state } = fakeRpc({ head: 100, txs: [] })
    return provide(fetchAll([5, 50]), layer).pipe(Effect.map((balances) => {
      expect(balances).toStrictEqual([0, 0].map(BigInt))
      expect(state.calls).toStrictEqual(["getSlot", "getSignaturesForAddress"])
    }))
  })

  it.effect("sends no request for an empty blocks", () => {
    const { layer, state } = fakeRpc({ head: 100, txs })
    return provide(fetchAll([]), layer).pipe(Effect.map((balances) => {
      expect(balances).toStrictEqual([])
      expect(state.calls).toStrictEqual([])
    }))
  })
})

describe("SolanaIndexer.fetchNativeBalance retry", () => {
  // confirmed head 28: every request kind, getSlot, getBalance, getSignaturesForAddress and getTransaction, once
  const reads = ["getSlot", "getBalance", "getSignaturesForAddress", "getTransaction 2 json"]
  const fetchAt28 = (
    failAt: ReadonlyMap<number, JsonRpc.Reason>,
    options?: FetchOptions
  ) => {
    const { layer, state } = fakeRpc({ head: 30, txs, balance: 7, failAt })
    const effect = Effect.gen(function*() {
      return yield* (yield* SolanaIndexer.SolanaIndexer).fetchNativeBalance({
        address: ADDRESS,
        block: BigInt(28),
        ...options
      })
    })
    return provide(Effect.exit(effect), layer, 2).pipe(Effect.map((exit) => ({ exit, calls: state.calls })))
  }

  reads.forEach((read, i) => {
    it.effect(`retries ${read} failing with a transient reason, without repeating the requests before it`, () =>
      fetchAt28(new Map([[i + 1, new JsonRpc.Unavailable()]]), { retry: Schedule.recurs(1) }).pipe(
        Effect.map(({ calls, exit }) => {
          expect(exit).toStrictEqual(Exit.succeed(BigInt(250)))
          expect(calls).toStrictEqual([...reads.slice(0, i + 1), ...reads.slice(i)])
        })
      ))
  })

  it.effect("fails at once on a reason that is not transient", () =>
    fetchAt28(new Map([[3, new JsonRpc.Pruned()]]), { retry: Schedule.recurs(5) }).pipe(
      Effect.map(({ calls, exit }) => {
        expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Pruned" } } })
        expect(calls).toStrictEqual(reads.slice(0, 3))
      })
    ))

  it.effect("does not retry by default", () =>
    fetchAt28(new Map([[3, new JsonRpc.Unavailable()]])).pipe(
      Effect.map(({ calls, exit }) => {
        expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: "Unavailable" } } })
        expect(calls).toStrictEqual(reads.slice(0, 3))
      })
    ))
})

const stream = (options: Omit<SolanaIndexer.SolanaIndexerNativeBalanceOptions, "address">) =>
  Effect.gen(function*() {
    const samples = new Array<readonly [number, number]>()
    const exit = yield* (yield* SolanaIndexer.SolanaIndexer).streamNativeBalance({ address: ADDRESS, ...options }).pipe(
      Stream.runForEach(({ balance, block }) => Effect.sync(() => samples.push([Number(block), Number(balance)]))),
      Effect.exit
    )
    return { samples, exit }
  })

describe("SolanaIndexer.streamNativeBalance", () => {
  it.effect("samples every step up to the last one not above toBlock, reading only the newest meta of a window", () => {
    const { layer, state } = fakeRpc({ head: 100, txs })
    return provide(stream({ fromBlock: BigInt(5), toBlock: BigInt(44), step: 10 }), layer).pipe(
      Effect.map(({ exit, samples }) => {
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(samples).toStrictEqual([[5, 0], [15, 100], [25, 250], [35, 50]])
        // slot 5 from the first transaction's preBalances, then one meta per window with a transaction
        expect(getTransactions(state)).toStrictEqual([
          "getTransaction 0 json",
          "getTransaction 0 json",
          "getTransaction 2 json",
          "getTransaction 3 json"
        ])
      })
    )
  })

  it.effect("repeats the previous balance through windows without transactions", () => {
    const { layer, state } = fakeRpc({ head: 100, txs: [{ slot: 10, post: 100 }, { slot: 60, post: 300 }] })
    return provide(stream({ fromBlock: BigInt(0), toBlock: BigInt(30), step: 10 }), layer).pipe(
      Effect.map(({ samples }) => {
        expect(samples).toStrictEqual([[0, 0], [10, 100], [20, 100], [30, 100]])
        expect(getTransactions(state)).toStrictEqual(["getTransaction 0 json", "getTransaction 0 json"])
      })
    )
  })

  it.effect("repeats the previous balance before the first transaction", () => {
    const { layer, state } = fakeRpc({ head: 100, txs: [{ slot: 60, post: 300 }] })
    return provide(stream({ fromBlock: BigInt(0), toBlock: BigInt(10), step: 10 }), layer).pipe(
      Effect.map(({ samples }) => {
        expect(samples).toStrictEqual([[0, 0], [10, 0]])
        expect(getTransactions(state)).toStrictEqual(["getTransaction 0 json"])
      })
    )
  })

  it.effect("starts from getBalance at the confirmed head", () => {
    const { layer, state } = fakeRpc({ head: 50, txs, balance: 7 })
    return provide(stream({ fromBlock: BigInt(50), step: 10, poll: Schedule.recurs(0) }), layer).pipe(
      Effect.map(({ exit, samples }) => {
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(samples).toStrictEqual([[50, 7]])
        expect(state.calls).toStrictEqual(["getSlot", "getBalance", "getSignaturesForAddress", "getSlot"])
      })
    )
  })

  it.effect("waits on poll for a sample above the confirmed head", () =>
    Effect.gen(function*() {
      const { layer, state } = fakeRpc({ head: 15, txs })
      const fiber = yield* provide(stream({ fromBlock: BigInt(5), toBlock: BigInt(25), step: 10 }), layer).pipe(
        Effect.forkChild
      )
      yield* TestClock.adjust(0)
      expect(state.calls.filter((c) => c === "getSlot")).toHaveLength(3)
      state.head = BigInt(25)
      yield* TestClock.adjust(SolanaIndexer.DEFAULT_POLL_INTERVAL)
      const { samples } = yield* Fiber.join(fiber)
      expect(samples).toStrictEqual([[5, 0], [15, 100], [25, 250]])
    }))

  it.effect("ends when poll ends before the next sample is confirmed", () => {
    const { layer } = fakeRpc({ head: 20, txs })
    return provide(stream({ fromBlock: BigInt(0), step: 15, poll: Schedule.recurs(0) }), layer).pipe(
      Effect.map(({ exit, samples }) => {
        expect(Exit.isSuccess(exit)).toBe(true)
        expect(samples).toStrictEqual([[0, 0], [15, 100]])
      })
    )
  })

  it.effect("retries a sample failing with a transient reason at the same block, with retry", () => {
    // call 6 is the second sample's transaction
    const { layer, state } = fakeRpc({ head: 100, txs, failAt: new Map([[6, new JsonRpc.Unavailable()]]) })
    const options = { fromBlock: BigInt(10), toBlock: BigInt(20), step: 10, retry: Schedule.recurs(1) }
    return provide(stream(options), layer).pipe(Effect.map(({ exit, samples }) => {
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(samples).toStrictEqual([[10, 100], [20, 250]])
      expect(state.calls.slice(3)).toStrictEqual([
        "getSlot",
        "getSignaturesForAddress",
        "getTransaction 2 json",
        "getSlot",
        "getSignaturesForAddress",
        "getTransaction 2 json"
      ])
    }))
  })

  it.effect("fails on a transient failure without retry", () => {
    const { layer } = fakeRpc({ head: 100, txs, failAt: new Map([[6, new JsonRpc.Unavailable()]]) })
    return provide(stream({ fromBlock: BigInt(10), toBlock: BigInt(20), step: 10 }), layer).pipe(
      Effect.map(({ exit, samples }) => {
        expect(samples).toStrictEqual([[10, 100]])
        expect(Exit.isFailure(exit)).toBe(true)
      })
    )
  })

  it.effect("is empty without a call when fromBlock > toBlock", () => {
    const { layer, state } = fakeRpc({ head: 100, txs })
    return provide(stream({ fromBlock: BigInt(11), toBlock: BigInt(10), step: 1 }), layer).pipe(
      Effect.map(({ samples }) => {
        expect(samples).toStrictEqual([])
        expect(state.calls).toStrictEqual([])
      })
    )
  })

  it.effect("fails with a SchemaError on a step that is not a positive safe integer", () =>
    Effect.gen(function*() {
      for (const step of [0, -1, 1.5, 2 ** 53]) {
        const { layer, state } = fakeRpc({ head: 100, txs })
        const { exit } = yield* provide(stream({ fromBlock: BigInt(0), step }), layer)
        const error = Result.getOrUndefined(Exit.findError(exit))
        expect(error).toBeInstanceOf(Schema.SchemaError)
        expect(error?.message).toContain(`at ["step"]`)
        expect(state.calls).toStrictEqual([])
      }
    }))
})

describe("SolanaIndexer.nativeChange", () => {
  const THIRD = SolanaAddress.make("11111111111111111111111111111111")
  const transaction = (
    accountKeys: ReadonlyArray<SolanaAddress>,
    loadedAddresses?: {
      readonly writable: ReadonlyArray<SolanaAddress>
      readonly readonly: ReadonlyArray<SolanaAddress>
    },
    meta = true
  ): SolanaRpc.SolanaTransactionInfo<"json"> => ({
    slot: BigInt(10),
    blockTime: null,
    transaction: {
      signatures: [signature(0)],
      message: {
        accountKeys,
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
        recentBlockhash: "",
        instructions: []
      }
    },
    meta: meta
      ? {
        err: null,
        fee: BigInt(5000),
        preBalances: [10, 20, 30].map(BigInt),
        postBalances: [9, 25, 30].map(BigInt),
        ...loadedAddresses === undefined ? {} : { loadedAddresses }
      }
      : null
  })

  it.each([
    ["a static key", transaction([OTHER, ADDRESS, THIRD]), Option.some(BigInt(5))],
    ["the fee payer", transaction([ADDRESS, OTHER, THIRD]), Option.some(BigInt(-1))],
    [
      "a loaded writable address",
      transaction([OTHER], { writable: [ADDRESS], readonly: [THIRD] }),
      Option.some(BigInt(5))
    ],
    [
      "a loaded readonly address",
      transaction([OTHER], { writable: [THIRD], readonly: [ADDRESS] }),
      Option.some(BigInt(0))
    ],
    ["an absent address", transaction([OTHER, THIRD]), Option.none()],
    ["a transaction without meta", transaction([OTHER, ADDRESS], undefined, false), Option.none()]
  ])("reads %s", (_, tx, expected) => {
    expect(SolanaIndexer.nativeChange(tx, ADDRESS)).toStrictEqual(expected)
  })
})

describe("SolanaIndexer.fetchNativeMovements", () => {
  // a deposit, an unchanged balance, a withdrawal of 10000 paid by `ADDRESS`, a failed transaction it paid for and a
  // failed one it did not
  const moves: ReadonlyArray<Tx> = [
    { slot: 10, post: 100000 },
    { slot: 20, post: 100000 },
    { slot: 20, post: 85000, shape: "payer" },
    { slot: 30, post: 80000, shape: "payer", failed: true },
    { slot: 30, post: 80000, failed: true }
  ]
  // without instructions, a change is one transfer with a `null` counterparty
  const record = (n: number, slot: number, change: number, fee: number, failed = false, time = timeOf(slot)) => ({
    transactionHash: signature(n),
    block: BigInt(slot),
    blockTimestamp: BigInt(time),
    change: BigInt(change),
    valueIn: BigInt(Math.max(change, 0)),
    valueOut: BigInt(Math.max(-change, 0)),
    fee: BigInt(fee),
    failed,
    transfers: change === 0 ? [] : [{
      from: change > 0 ? null : ADDRESS,
      to: change > 0 ? ADDRESS : null,
      value: BigInt(Math.abs(change)),
      instructionIndex: 0,
      innerIndex: null
    }]
  })
  const fetchMovements = (fromBlock: number, toBlock: number, options?: FetchOptions) =>
    Effect.gen(function*() {
      return yield* (yield* SolanaIndexer.SolanaIndexer).fetchNativeMovements({
        address: ADDRESS,
        fromBlock: BigInt(fromBlock),
        toBlock: BigInt(toBlock),
        ...options
      })
    })

  it.effect("returns one record per transaction that moved the balance or that the address paid for, in order", () => {
    const { layer, state } = fakeRpc({ head: 100, txs: moves })
    return provide(fetchMovements(10, 30), layer).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual([
        record(0, 10, 100000, 0),
        record(2, 20, -10000, 5000),
        record(3, 30, 0, 5000, true)
      ])
      expect(state.calls).toStrictEqual([
        "getSignaturesForAddress",
        ...moves.map((_, i) => `getTransaction ${i} json`),
        "getSlot",
        "getSignaturesForAddress",
        "getTransaction 0 json",
        "getTransaction 4 json"
      ])
    }))
  })

  it.effect("checks a range against the balances around it", () => {
    const { layer } = fakeRpc({ head: 100, txs: moves })
    return provide(Effect.all([fetchMovements(11, 25), fetchMovements(40, 50)]), layer).pipe(
      Effect.map((movements) => expect(movements).toStrictEqual([[record(2, 20, -10000, 5000)], []]))
    )
  })

  it.effect("fails with SolanaNativeMovementsMismatch when the records do not add up to the balance change", () => {
    // the balance at the head holds 7 lamports that no transaction moved
    const { layer } = fakeRpc({ head: 30, txs: moves, balance: 80007 })
    return provide(Effect.flip(fetchMovements(15, 30)), layer).pipe(Effect.map((error) => {
      expect(error).toStrictEqual(
        new SolanaIndexer.SolanaNativeMovementsMismatch({
          address: ADDRESS,
          fromBlock: BigInt(15),
          toBlock: BigInt(30),
          expected: BigInt(-19993),
          actual: BigInt(-20000)
        })
      )
      expect(error.message).toBe(
        `the native movements of ${ADDRESS} over [15, 30] add up to -20000, its balance changed by -19993`
      )
    }))
  })

  it.effect("is empty without a call when fromBlock > toBlock", () => {
    const { layer, state } = fakeRpc({ head: 100, txs: moves })
    return provide(fetchMovements(11, 10), layer).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual([])
      expect(state.calls).toStrictEqual([])
    }))
  })

  for (const shape of ["missing", "noMeta"] as const) {
    it.effect(`fails InvalidResponse when a transaction ${shape === "missing" ? "omits the address" : "has no meta"}`, () => {
      const { layer } = fakeRpc({ head: 100, txs: [{ slot: 10, post: 100, shape }] })
      return provide(Effect.flip(fetchMovements(10, 10)), layer).pipe(Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "InvalidResponse" }, method: "getTransaction" })
      }))
    })
  }

  it.effect("takes the block time of the signature listing when getTransaction has none, the same for one slot", () => {
    const { layer, state } = fakeRpc({
      head: 100,
      txs: [
        { slot: 10, post: 100, blockTime: null, listedBlockTime: 1234 },
        { slot: 10, post: 300, blockTime: null, listedBlockTime: 1234 }
      ]
    })
    return provide(fetchMovements(10, 10), layer).pipe(Effect.map((movements) => {
      expect(movements).toStrictEqual([record(0, 10, 100, 0, false, 1234), record(1, 10, 200, 0, false, 1234)])
      expect(state.calls.filter((call) => call === "getBlockTime")).toStrictEqual([])
    }))
  })

  it.effect("fails InvalidResponse naming the slot when neither getTransaction nor the listing has a block time", () => {
    const { layer } = fakeRpc({ head: 100, txs: [{ slot: 10, post: 100, blockTime: null }] })
    return provide(Effect.flip(fetchMovements(10, 10)), layer).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "InvalidResponse" }, method: "getTransaction" })
      expect(String(error.cause)).toContain("no block time for slot 10")
    }))
  })

  // every request kind of the listing and of the balance check
  const reads = [
    "getSignaturesForAddress",
    "getTransaction 0 json",
    "getSlot",
    "getSignaturesForAddress",
    "getTransaction 0 json"
  ]
  const fetchAt10 = (failAt: ReadonlyMap<number, JsonRpc.Reason>, options?: FetchOptions) => {
    const { layer, state } = fakeRpc({ head: 100, txs: moves, failAt })
    return provide(Effect.exit(fetchMovements(10, 10, options)), layer).pipe(
      Effect.map((exit) => ({ exit, calls: state.calls }))
    )
  }

  reads.forEach((read, i) => {
    it.effect(`retries request ${i + 1} (${read}) failing with a transient reason, without repeating the ones before`, () =>
      fetchAt10(new Map([[i + 1, new JsonRpc.Unavailable()]]), { retry: Schedule.recurs(1) }).pipe(
        Effect.map(({ calls, exit }) => {
          expect(exit).toStrictEqual(Exit.succeed([record(0, 10, 100000, 0)]))
          expect(calls).toStrictEqual([...reads.slice(0, i + 1), ...reads.slice(i)])
        })
      ))
  })

  it.effect("does not retry by default, nor a reason that is not transient", () =>
    Effect.gen(function*() {
      for (
        const [reason, options] of [
          [new JsonRpc.Unavailable(), undefined],
          [new JsonRpc.Pruned(), { retry: Schedule.recurs(5) }]
        ] as const
      ) {
        const { calls, exit } = yield* fetchAt10(new Map([[2, reason]]), options)
        expect(Exit.findErrorOption(exit)).toMatchObject({ value: { reason: { _tag: reason._tag } } })
        expect(calls).toStrictEqual(reads.slice(0, 2))
      }
    }))
})
