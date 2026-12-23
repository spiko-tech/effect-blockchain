import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as SolanaNetwork from "@effect-blockchain/solana/SolanaNetwork"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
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

const HASH = SolanaTransactionHash.make(
  "2ijR446DGZ3zFMDdp5JrbonSpRwrvN4bGK7oGiLpn5DpR9eCFHZjMPh89feRiuygcVhhY6HxP64y5xtnVfKJutz1"
)
const ERR = { InstructionError: [1, { Custom: 30 }] } as const

const status = (
  slot: number,
  confirmationStatus: SolanaRpc.SolanaSignatureStatus["confirmationStatus"] = "finalized",
  err: SolanaRpc.SolanaTransactionError | null = null
): SolanaRpc.SolanaSignatureStatus => ({
  slot: BigInt(slot),
  confirmations: confirmationStatus === "finalized" ? null : 1,
  err,
  confirmationStatus
})

interface Node {
  // the finalized slot
  readonly head: number
  // the finalized block height
  readonly height?: number | undefined
  // the slot the status is answered at, `head` by default
  readonly statusSlot?: number | undefined
  readonly status?: SolanaRpc.SolanaSignatureStatus | undefined
  // what the endpoint proving an expiry answers: its slot (`statusSlot` by default), its finalized slot (its slot by
  // default), the lowest slot of its ledger (0 by default), the status it knows (`status` by default), or the reason
  // it fails with
  readonly proof?: {
    readonly slot?: number | undefined
    readonly finalizedSlot?: number | undefined
    readonly lowestSlot?: number | undefined
    readonly status?: SolanaRpc.SolanaSignatureStatus | undefined
    readonly fails?: JsonRpc.Reason | undefined
  } | undefined
}

// a fake service answering from `node.current`, which a test replaces between polls
const setup = (initial: Node, options?: Parameters<typeof SolanaRelayer.layer>[0]) => {
  const node: { current: Node; polls: number; calls: ReadonlyArray<string> } = { current: initial, polls: 0, calls: [] }
  const call = <A>(name: string, answer: () => A) =>
    Effect.sync(() => {
      node.calls = [...node.calls, name]
      return answer()
    })
  const rpc = Layer.succeed(
    SolanaRpc.SolanaRpc,
    SolanaRpc.SolanaRpc.of({
      network: SolanaNetwork.make("Solana"),
      ...unused,
      getGenesisHash: Effect.die("unused"),
      getSlot: () => call("getSlot", () => BigInt(node.current.head)),
      getBlockHeight: () => Effect.die("unused"),
      getEpochInfo: () =>
        call("getEpochInfo", () => ({
          epoch: BigInt(0),
          slotIndex: BigInt(node.current.head),
          slotsInEpoch: BigInt(432_000),
          absoluteSlot: BigInt(node.current.head),
          blockHeight: BigInt(node.current.height ?? 0)
        })),
      getBlockTime: () => Effect.die("unused"),
      getBlocksWithLimit: () => Effect.die("unused"),
      getTokenAccountsByOwner: () => Effect.die("unused"),
      getAccountInfo: () => Effect.die("unused"),
      getSignatureStatuses: ({ searchTransactionHistory, signatures }) =>
        call("getSignatureStatuses", () => {
          node.polls++
          expect(signatures).toStrictEqual([HASH])
          expect(searchTransactionHistory).toBe(true)
          return {
            slot: BigInt(node.current.statusSlot ?? node.current.head),
            value: [node.current.status ?? null]
          }
        }),
      getRetainedSignatureStatus: ({ signature }) =>
        Effect.suspend(() => {
          node.calls = [...node.calls, "getRetainedSignatureStatus"]
          expect(signature).toBe(HASH)
          const { proof = {}, head, status, statusSlot } = node.current
          if (proof.fails !== undefined) {
            return Effect.fail(
              new SolanaRpc.SolanaRpcError({
                reason: proof.fails,
                method: "minimumLedgerSlot",
                endpoint: "main",
                cause: new Error("refused")
              })
            )
          }
          const value = proof.status ?? status ?? null
          return Effect.succeed({
            slot: BigInt(proof.slot ?? statusSlot ?? head),
            finalizedSlot: BigInt(proof.finalizedSlot ?? proof.slot ?? statusSlot ?? head),
            value,
            lowestSlot: value === null ? BigInt(proof.lowestSlot ?? 0) : undefined
          })
        }),
      getBalance: () => Effect.die("unused"),
      getLatestBlockhash: () => Effect.die("unused"),
      simulateTransaction: () => Effect.die("unused"),
      getRecentPrioritizationFees: () => Effect.die("unused"),
      sendTransaction: () => Effect.die("unused"),
      getSignaturesForAddress: () => Effect.die("unused"),
      getTransaction: () => Effect.die("unused")
    })
  )
  const run = <A, E>(f: (relayer: SolanaRelayer.SolanaRelayer["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function*() {
      return yield* f(yield* SolanaRelayer.SolanaRelayer)
    }).pipe(Effect.provide(SolanaRelayer.layer(options).pipe(Layer.provide(rpc))))
  return { node, run }
}

const statusOf = (
  node: Node,
  options?: Parameters<typeof SolanaRelayer.layer>[0],
  lastValidBlockHeight?: number,
  blockhashSlot?: number
) =>
  setup(node, options).run((relayer) =>
    relayer.fetchTransactionStatus({
      hash: HASH,
      lastValidBlockHeight: lastValidBlockHeight === undefined ? undefined : BigInt(lastValidBlockHeight),
      blockhashSlot: blockhashSlot === undefined ? undefined : BigInt(blockhashSlot)
    })
  )

// an unknown transaction whose window closed at slot 100: its blockhash was read at slot 40
const guarded = (proof: NonNullable<Node["proof"]>, node: Partial<Node> = {}) =>
  statusOf({ head: 100, height: 51, ...node, proof }, undefined, 50, 40)

describe("SolanaRelayer", () => {
  it.effect("maps what the node knows to a status", () =>
    Effect.gen(function*() {
      const included = { _tag: "Included", block: BigInt(100) }
      expect(yield* statusOf({ head: 100 })).toStrictEqual({ _tag: "NotFound" })
      expect(yield* statusOf({ head: 100, status: status(100, "processed") })).toStrictEqual(included)
      expect(yield* statusOf({ head: 100, status: status(100, "confirmed") })).toStrictEqual(included)
      expect(yield* statusOf({ head: 100, status: status(100, null) })).toStrictEqual(included)
      // an endpoint whose finalized slot is behind the one that answered the status
      expect(yield* statusOf({ head: 99, status: status(100) })).toStrictEqual(included)
      expect(yield* statusOf({ head: 100, status: status(100) })).toStrictEqual({
        _tag: "Confirmed",
        block: BigInt(100)
      })
    }))

  it.effect("reports a failure as Failed only once its slot is finalized and confirmed", () =>
    Effect.gen(function*() {
      const included = { _tag: "Included", block: BigInt(100) }
      expect(yield* statusOf({ head: 100, status: status(100, "confirmed", ERR) })).toStrictEqual(included)
      expect(yield* statusOf({ head: 99, status: status(100, "finalized", ERR) })).toStrictEqual(included)
      expect(yield* statusOf({ head: 100, status: status(100, "finalized", ERR) })).toStrictEqual({
        _tag: "Failed",
        block: BigInt(100),
        reason: ERR
      })
      expect(yield* statusOf({ head: 100, status: status(100, "finalized", "BlockhashNotFound") })).toStrictEqual({
        _tag: "Failed",
        block: BigInt(100),
        reason: "BlockhashNotFound"
      })
    }))

  it.effect("uses the confirmations option", () =>
    Effect.gen(function*() {
      expect((yield* statusOf({ head: 101, status: status(100) }, { confirmations: 2 }))._tag).toBe("Included")
      expect((yield* statusOf({ head: 102, status: status(100) }, { confirmations: 2 }))._tag).toBe("Confirmed")
    }))

  it.effect("reports an unknown transaction Expired once the finalized height is above lastValidBlockHeight", () =>
    Effect.gen(function*() {
      expect(yield* statusOf({ head: 100, height: 50 }, undefined, 50)).toStrictEqual({ _tag: "NotFound" })
      expect(yield* statusOf({ head: 100, height: 51 }, undefined, 50)).toStrictEqual({ _tag: "Expired" })
      // a transaction that landed is never Expired
      expect(yield* statusOf({ head: 100, height: 51, status: status(100, "processed") }, undefined, 50))
        .toStrictEqual({ _tag: "Included", block: BigInt(100) })
      expect((yield* statusOf({ head: 100, height: 51, status: status(100) }, undefined, 50))._tag).toBe("Confirmed")
    }))

  it.effect("never reports Expired from an endpoint behind the finalized block that closes the window", () =>
    Effect.gen(function*() {
      // the finalized block above `lastValidBlockHeight` is at slot 100: the status comes from a node at slot 99,
      // which may not have the block holding the transaction yet
      expect(yield* statusOf({ head: 100, height: 51, statusSlot: 99 }, undefined, 50)).toStrictEqual({
        _tag: "NotFound"
      })
      expect(yield* statusOf({ head: 100, height: 51, statusSlot: 100 }, undefined, 50)).toStrictEqual({
        _tag: "Expired"
      })
      // a node ahead of the finalized slot, as any node in sync is
      expect(yield* statusOf({ head: 100, height: 51, statusSlot: 132 }, undefined, 50)).toStrictEqual({
        _tag: "Expired"
      })
      // the window is still open, whatever the node's slot
      expect(yield* statusOf({ head: 100, height: 50, statusSlot: 132 }, undefined, 50)).toStrictEqual({
        _tag: "NotFound"
      })
    }))

  it.effect("with blockhashSlot, reports Expired only from an endpoint whose ledger holds the window", () =>
    Effect.gen(function*() {
      const expired = { _tag: "Expired" }
      const notFound = { _tag: "NotFound" }
      expect(yield* guarded({ lowestSlot: 0 })).toStrictEqual(expired)
      expect(yield* guarded({ lowestSlot: 40 })).toStrictEqual(expired)
      // the ledger starts after the slot of the blockhash: the transaction may be in a slot the node purged
      expect(yield* guarded({ lowestSlot: 41 })).toStrictEqual(notFound)
      expect(yield* guarded({ lowestSlot: 90 })).toStrictEqual(notFound)
      // the endpoint that holds the window is behind the block closing it
      expect(yield* guarded({ lowestSlot: 0, slot: 99 })).toStrictEqual(notFound)
      // its processed slot is past the closing block, on a fork that may be dropped: only its finalized slot counts
      expect(yield* guarded({ lowestSlot: 0, slot: 132, finalizedSlot: 99 })).toStrictEqual(notFound)
      expect(yield* guarded({ lowestSlot: 0, slot: 132, finalizedSlot: 100 })).toStrictEqual(expired)
      // one URL answers the finalized slot from a node at the closing block and the status from a node behind it
      expect(yield* guarded({ lowestSlot: 0, slot: 99, finalizedSlot: 100 })).toStrictEqual(notFound)
      // without blockhashSlot the ledger is not read
      expect(yield* statusOf({ head: 100, height: 51, proof: { lowestSlot: 90 } }, undefined, 50)).toStrictEqual(
        expired
      )
    }))

  it.effect("with blockhashSlot, takes the status of the endpoint that proves the window", () =>
    Effect.gen(function*() {
      // the first read came from an endpoint that does not know the transaction, the second from one that does
      expect(yield* guarded({ status: status(60, "confirmed") })).toStrictEqual({ _tag: "Included", block: BigInt(60) })
      expect(yield* guarded({ status: status(60) })).toStrictEqual({ _tag: "Confirmed", block: BigInt(60) })
      expect(yield* guarded({ status: status(60, "finalized", ERR) })).toStrictEqual({
        _tag: "Failed",
        block: BigInt(60),
        reason: ERR
      })
    }))

  it.effect("with blockhashSlot, an endpoint that cannot tell where its ledger starts proves nothing", () =>
    Effect.gen(function*() {
      expect(yield* guarded({ fails: new JsonRpc.Rejected() })).toStrictEqual({ _tag: "NotFound" })
      expect(yield* guarded({ fails: new JsonRpc.Pruned() })).toStrictEqual({ _tag: "NotFound" })
      // a transient failure is an error, read again later
      const error = yield* Effect.flip(guarded({ fails: new JsonRpc.Unavailable() }))
      expect(error).toMatchObject({ _tag: "SolanaRpcError", reason: { _tag: "Unavailable" } })
    }))

  it.effect("with blockhashSlot, reads the ledger only for an unknown transaction whose window closed", () =>
    Effect.gen(function*() {
      const reads = (node: Node) =>
        Effect.gen(function*() {
          const test = setup(node)
          yield* test.run((relayer) =>
            relayer.fetchTransactionStatus({ hash: HASH, lastValidBlockHeight: BigInt(50), blockhashSlot: BigInt(40) })
          )
          return test.node.calls
        })
      expect(yield* reads({ head: 100, height: 50 })).toStrictEqual(["getEpochInfo", "getSignatureStatuses"])
      expect(yield* reads({ head: 100, height: 51, statusSlot: 99 })).toStrictEqual([
        "getEpochInfo",
        "getSignatureStatuses"
      ])
      expect(yield* reads({ head: 100, height: 51, status: status(100) })).toStrictEqual([
        "getEpochInfo",
        "getSignatureStatuses",
        "getSlot"
      ])
      expect(yield* reads({ head: 100, height: 51 })).toStrictEqual([
        "getEpochInfo",
        "getSignatureStatuses",
        "getRetainedSignatureStatus"
      ])
    }))

  it.effect("with includedAt, is Included at that slot again while the answering node has not reached it", () =>
    Effect.gen(function*() {
      const read = (node: Node, lastValidBlockHeight?: bigint) =>
        setup(node).run((relayer) =>
          relayer.fetchTransactionStatus({ hash: HASH, includedAt: BigInt(100), lastValidBlockHeight })
        )
      const included = { _tag: "Included", block: BigInt(100) }
      // the node that answered the status is behind the slot of the transaction
      expect(yield* read({ head: 99 })).toStrictEqual(included)
      expect(yield* read({ head: 120, statusSlot: 99 })).toStrictEqual(included)
      // a node that reached the slot no longer knows the transaction: its block left the chain
      expect(yield* read({ head: 100 })).toStrictEqual({ _tag: "NotFound" })
      expect(yield* read({ head: 120 })).toStrictEqual({ _tag: "NotFound" })
      // a node behind the slot proves no expiry either
      expect(yield* read({ head: 99, height: 51 }, BigInt(50))).toStrictEqual(included)
      // a status the node knows is answered as without the option
      expect(yield* read({ head: 101, status: status(101, "confirmed") })).toStrictEqual({
        _tag: "Included",
        block: BigInt(101)
      })
    }))

  it.effect("reads the finalized block before the status, and only with lastValidBlockHeight", () =>
    Effect.gen(function*() {
      const without = setup({ head: 100, height: 51 })
      yield* without.run((relayer) => relayer.fetchTransactionStatus({ hash: HASH }))
      expect(without.node.calls).toStrictEqual(["getSignatureStatuses"])
      const given = setup({ head: 100, height: 51, status: status(100) })
      yield* given.run((relayer) => relayer.fetchTransactionStatus({ hash: HASH, lastValidBlockHeight: BigInt(50) }))
      expect(given.node.calls).toStrictEqual(["getEpochInfo", "getSignatureStatuses", "getSlot"])
    }))

  it.effect("awaitConfirmation polls every 10 seconds until the transaction is confirmed", () => {
    const { node, run } = setup({ head: 100 })
    return run((relayer) =>
      Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(relayer.awaitConfirmation({ hash: HASH }))
        yield* TestClock.adjust(0)
        expect(node.polls).toBe(1)
        node.current = { head: 100, status: status(101, "processed") }
        yield* TestClock.adjust("9 seconds")
        expect(node.polls).toBe(1)
        yield* TestClock.adjust("1 second")
        expect(node.polls).toBe(2)
        node.current = { head: 100, status: status(101, "confirmed") }
        yield* TestClock.adjust("10 seconds")
        expect(node.polls).toBe(3)
        expect(fiber.pollUnsafe()).toBeUndefined()
        node.current = { head: 101, status: status(101) }
        yield* TestClock.adjust("10 seconds")
        expect(yield* Fiber.join(fiber)).toStrictEqual({ _tag: "Confirmed", block: BigInt(101) })
        expect(node.polls).toBe(4)
      })
    )
  })

  it.effect("awaitConfirmation stops on Expired", () => {
    const { node, run } = setup({ head: 100, height: 50 })
    return run((relayer) =>
      Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(
          relayer.awaitConfirmation({ hash: HASH, lastValidBlockHeight: BigInt(50) })
        )
        yield* TestClock.adjust(0)
        expect(fiber.pollUnsafe()).toBeUndefined()
        node.current = { head: 101, height: 51 }
        yield* TestClock.adjust("10 seconds")
        expect(yield* Fiber.join(fiber)).toStrictEqual({ _tag: "Expired" })
        expect(node.polls).toBe(2)
      })
    )
  })

  it.effect("awaitConfirmation returns a finalized failure, and the last status when poll ends first", () =>
    Effect.gen(function*() {
      const failed = setup({ head: 100, status: status(100, "finalized", ERR) })
      expect((yield* failed.run((relayer) => relayer.awaitConfirmation({ hash: HASH })))._tag).toBe("Failed")
      expect(failed.node.polls).toBe(1)
      const unknown = setup({ head: 100 })
      expect(
        yield* unknown.run((relayer) => relayer.awaitConfirmation({ hash: HASH, poll: Schedule.recurs(2) }))
      ).toStrictEqual({ _tag: "NotFound" })
      expect(unknown.node.polls).toBe(3)
    }))
})
