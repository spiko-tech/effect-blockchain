import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Replay from "@effect-blockchain/core/test/utils/replay"
import { StellarAccountAddress, StellarContractAddress } from "@effect-blockchain/stellar/StellarAddress"
import type { StellarContractEvent } from "@effect-blockchain/stellar/StellarContractEvent"
import * as StellarIndexer from "@effect-blockchain/stellar/StellarIndexer"
import * as StellarNetwork from "@effect-blockchain/stellar/StellarNetwork"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
import { assert, describe, it } from "@effect/vitest"
import { Address, Asset, nativeToScVal, Networks, StrKey, xdr } from "@stellar/stellar-sdk"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import { account, accountKey } from "./utils/ledgerMeta.ts"

const A = StellarAccountAddress.make(StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1)))
const B = StellarAccountAddress.make(StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2)))
const NATIVE = StellarContractAddress.make(Asset.native().contractId(Networks.PUBLIC))
const b = (n: number) => BigInt(n)
// the fake chain closes ledger `n` at `timeOf(n)` seconds
const timeOf = (ledger: bigint) => 1700000000 + 5 * Number(ledger)
const hash = (byte: number) => StellarTransactionHash.make(`0x${byte.toString(16).padStart(2, "0").repeat(32)}`)

const symbol = (name: string) => xdr.ScVal.scvSymbol(name).toXdr("base64")
const address = (strkey: string) => new Address(strkey).toScVal().toXdr("base64")
const i128 = (value: number) => nativeToScVal(value, { type: "i128" }).toXdr("base64")

// an event of the native asset contract in the transaction `hash(transaction)` of `ledger`: a fee event comes with the
// sentinel index 0 instead of the index of its transaction
const event = (ledger: number, transaction: number, index: number, topics: Array<string>, value: number) => ({
  id: `${String((b(ledger) << b(32)) | b(topics.length === 2 ? 0 : transaction * 4096)).padStart(19, "0")}-${
    String(index).padStart(10, "0")
  }`,
  type: "contract" as const,
  contractId: NATIVE,
  topics,
  value: i128(value),
  blockNumber: b(ledger),
  ledgerClosedAt: "2026-01-01T00:00:00Z",
  transactionHash: hash(transaction),
  transactionIndex: topics.length === 2 ? 0 : transaction,
  operationIndex: 0,
  inSuccessfulContractCall: true
})
const fee = (ledger: number, transaction: number, index: number, value: number) =>
  event(ledger, transaction, index, [symbol("fee"), address(A)], value)
const received = (ledger: number, transaction: number, value: number) =>
  event(ledger, transaction, 0, [symbol("transfer"), address(B), address(A), symbol("native")], value)

// A fake `StellarRpc` at the head 1000: `A` holds 500 stroops since ledger 1, so every range expects no change.
// `getEvents` answers with the `events` of the range, and `getTransaction` with the status set in `transactions`, by
// transaction number: the application order is that number. The n-th `getTransaction` call (1-based) fails with the
// reason set in `failAt`, or answers `NOT_FOUND` when in `missingAt`.
const fakeRpc = (
  events: ReadonlyArray<ReturnType<typeof event>>,
  transactions: Readonly<Record<number, "SUCCESS" | "FAILED" | "NOT_FOUND">>,
  options: {
    readonly failAt?: ReadonlyMap<number, JsonRpc.Reason>
    readonly missingAt?: ReadonlyArray<number>
    readonly oldest?: number
    readonly head?: number
  } = {}
) => {
  const state = {
    ranges: new Array<readonly [bigint, bigint]>(),
    filters: new Array<StellarRpc.StellarEventsFilter>(),
    transactions: new Array<StellarTransactionHash>(),
    accounts: 0
  }
  const range = { endpoint: "fake", latestLedger: b(options.head ?? 1000), oldestLedger: b(options.oldest ?? 1) }
  const layer = Layer.mock(StellarRpc.StellarRpc)({
    network: StellarNetwork.make("Stellar"),
    getLedgerEntries: ({ keys }) =>
      Effect.sync(() => {
        state.accounts++
        assert.deepStrictEqual(keys, [accountKey(A).toXdr("base64")])
        return {
          entries: [{ xdr: account(A, 500).data.toXdr("base64"), lastModifiedLedger: b(1) }],
          latestLedger: b(1000)
        }
      }),
    getEvents: (filter) =>
      Effect.sync(() => {
        state.ranges.push([filter.fromBlock, filter.toBlock])
        state.filters.push(filter)
        const found: ReadonlyArray<StellarContractEvent> = events.filter((each) =>
          each.blockNumber >= filter.fromBlock && each.blockNumber <= filter.toBlock
        ).sort((x, y) => x.id < y.id ? -1 : 1)
        return { events: found, cursor: undefined }
      }),
    getTransaction: ({ hash: requested }) =>
      Effect.suspend(() => {
        state.transactions.push(requested)
        const reason = options.failAt?.get(state.transactions.length)
        if (reason !== undefined) {
          return Effect.fail(
            new StellarRpc.StellarRpcError({ reason, method: "getTransaction", endpoint: "fake", cause: new Error() })
          )
        }
        const order = Number.parseInt(requested.slice(2, 4), 16)
        const missing = options.missingAt?.includes(state.transactions.length) === true
        const status = missing ? "NOT_FOUND" : transactions[order] ?? "NOT_FOUND"
        const ledger = events.find((each) => each.transactionHash === requested)?.blockNumber ?? b(0)
        return Effect.succeed(
          status === "NOT_FOUND" ? { status, ...range } : {
            status,
            ...range,
            ledger,
            createdAt: timeOf(ledger),
            applicationOrder: order,
            feeBump: false,
            envelopeXdr: "",
            resultXdr: "",
            resultMetaXdr: ""
          }
        )
      })
  })
  return { layer, state }
}

const fetch = (
  fromBlock: number,
  toBlock: number,
  retry?: Schedule.Schedule<unknown, StellarRpc.StellarRpcError>
) =>
  Effect.gen(function*() {
    const indexer = yield* StellarIndexer.StellarIndexer
    return yield* indexer.fetchNativeMovements({ address: A, fromBlock: b(fromBlock), toBlock: b(toBlock), retry })
  })

const provide = <A, E>(
  effect: Effect.Effect<A, E, StellarIndexer.StellarIndexer>,
  rpc: Layer.Layer<StellarRpc.StellarRpc>,
  maxBlockRange?: number
) => effect.pipe(Effect.provide(StellarIndexer.layer({ confirmations: 0, maxBlockRange }).pipe(Layer.provide(rpc))))

// the raw `createdAt` of the recorded `getTransaction` of `name`
const createdAt = (name: string): bigint =>
  BigInt(
    JSON.parse(Replay.load(new URL("fixtures/", import.meta.url), "quasar", `getTransaction-movements-${name}`).body)
      .result.createdAt
  )

const replayed = (name: string, account: string, ledger: number) => {
  const replay = Replay.replay(new URL("fixtures/", import.meta.url), [
    {
      name: "quasar",
      cases: [
        "getNetwork",
        ...["getLedgerEntries", "getLedgers", "getEvents", "getTransaction"].map((method) =>
          `${method}-movements-${name}`
        )
      ]
    }
  ])
  const layer = StellarIndexer.layer().pipe(
    Layer.provide(StellarRpc.layer({ network: "Stellar", endpoints: replay.endpoints, retries: 0 })),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, replay.fetch))
  )
  return replay.check(
    Effect.gen(function*() {
      const indexer = yield* StellarIndexer.StellarIndexer
      return yield* indexer.fetchNativeMovements({
        address: StellarAccountAddress.make(account),
        fromBlock: b(ledger - 1),
        toBlock: b(ledger + 1)
      })
    }).pipe(Effect.provide(layer))
  ).pipe(Effect.map((movements) => ({ movements, served: replay.served })))
}

describe("StellarIndexer.fetchNativeMovements", () => {
  it.effect("fixture: a payment and its fee on mainnet, checked against the balance", () =>
    Effect.gen(function*() {
      const PAYER = "GB3U27IFCUHNM7VHLE5FS5FMDJ3AUE3HENYO4MC3KE246GVQU6KXJSLH"
      const { movements, served } = yield* replayed("payment", PAYER, 65787673)
      assert.deepStrictEqual(movements, [{
        transactionHash: StellarTransactionHash.make(
          "0x8e2216c1f697a5b97a7692d543eebc87c56ed4c47f64c5ce6b10cab8f2752ce4"
        ),
        block: b(65787673),
        blockTimestamp: createdAt("payment"),
        transactionIndex: 174,
        valueIn: b(0),
        valueOut: b(199900),
        fee: b(100),
        failed: false,
        transfers: [{
          kind: "transfer",
          from: PAYER,
          to: "GCC6CEFFVEYXLCFWT2YI56DSKGGQGWQBAZ7Z2XVAEKWBFR7EOPG22WZI",
          value: b(199900),
          operationIndex: 0
        }]
      }])
      assert.deepStrictEqual(served, [
        "quasar getNetwork",
        "quasar getLedgerEntries-movements-payment",
        "quasar getLedgers-movements-payment",
        "quasar getEvents-movements-payment",
        "quasar getTransaction-movements-payment"
      ])
    }))

  it.effect("fixture: a Soroban call and its fee refund on mainnet, checked against the balance", () =>
    Effect.gen(function*() {
      const CALLER = "GBFNXF7RZJ4VMG2HYPOA24YH26GS2CCAOISUT5WHYN3YBZQP3T7VQWGG"
      const { movements } = yield* replayed("refund", CALLER, 65787672)
      // 20105 stroops charged before all transactions, 6252 refunded after all of them
      assert.deepStrictEqual(movements, [{
        transactionHash: StellarTransactionHash.make(
          "0x5e65a132de664198c2b75a42c059bcd9ce7779acc7cedf180e1ddaa8e49086c4"
        ),
        block: b(65787672),
        blockTimestamp: createdAt("refund"),
        transactionIndex: 335,
        valueIn: b(0),
        valueOut: b(0),
        fee: b(13853),
        failed: false,
        transfers: []
      }])
    }))

  it.effect("checks each range of maxBlockRange ledgers and orders the records by ledger, then by position", () => {
    // in ledger 10 the fee event of transaction 5 comes before the transfer of transaction 4
    const { layer, state } = fakeRpc(
      [fee(10, 5, 0, 20), received(10, 4, 50), fee(12, 1, 0, 30)],
      { 1: "SUCCESS", 4: "SUCCESS", 5: "FAILED" }
    )
    return provide(fetch(5, 20), layer, 10).pipe(Effect.map((movements) => {
      assert.deepStrictEqual(movements, [
        {
          transactionHash: hash(4),
          block: b(10),
          blockTimestamp: b(timeOf(b(10))),
          transactionIndex: 4,
          valueIn: b(50),
          valueOut: b(0),
          fee: b(0),
          failed: false,
          transfers: [{ kind: "transfer", from: B, to: A, value: b(50), operationIndex: 0 }]
        },
        {
          transactionHash: hash(5),
          block: b(10),
          blockTimestamp: b(timeOf(b(10))),
          transactionIndex: 5,
          valueIn: b(0),
          valueOut: b(0),
          fee: b(20),
          failed: true,
          transfers: []
        },
        {
          transactionHash: hash(1),
          block: b(12),
          blockTimestamp: b(timeOf(b(12))),
          transactionIndex: 1,
          valueIn: b(0),
          valueOut: b(0),
          fee: b(30),
          failed: false,
          transfers: []
        }
      ])
      assert.deepStrictEqual(state.ranges, [[b(5), b(14)], [b(15), b(20)]])
      assert.deepStrictEqual(state.filters[0].contractIds, [NATIVE])
      assert.strictEqual(state.filters[0].topics?.length, 6)
      // one balance walk for every range, and one `getTransaction` per record
      assert.strictEqual(state.accounts, 1)
      assert.strictEqual(state.transactions.length, 3)
    }))
  })

  it.effect("fails a range whose movements differ from the change of the balance", () => {
    const { layer } = fakeRpc([received(10, 4, 50), received(17, 2, 7)], { 2: "SUCCESS", 4: "SUCCESS" })
    return provide(Effect.flip(fetch(5, 20)), layer, 10).pipe(Effect.map((error) => {
      assert.deepStrictEqual(
        error,
        new StellarIndexer.StellarNativeMovementsMismatch({
          address: A,
          fromBlock: b(5),
          toBlock: b(14),
          expected: b(0),
          actual: b(50)
        })
      )
      assert.strictEqual(
        error.message,
        `the native movements of ${A} over [5, 14] add up to 50, its balance changed by 0`
      )
    }))
  })

  it.effect("returns no record and sends no request when fromBlock is above toBlock", () => {
    const { layer, state } = fakeRpc([], {})
    return provide(fetch(21, 20), layer).pipe(Effect.map((movements) => {
      assert.deepStrictEqual(movements, [])
      assert.deepStrictEqual([state.accounts, state.ranges.length], [0, 0])
    }))
  })

  it.effect("returns no record for a range without events", () => {
    const { layer, state } = fakeRpc([], {})
    return provide(fetch(5, 20), layer).pipe(Effect.map((movements) => {
      assert.deepStrictEqual(movements, [])
      assert.deepStrictEqual(state.ranges, [[b(5), b(20)]])
    }))
  })

  it.effect("retries a getTransaction failing with a transient reason, with retry only", () =>
    Effect.gen(function*() {
      const events = [received(10, 4, 50), fee(10, 4, 0, 50)]
      const failAt = new Map([[1, new JsonRpc.Unavailable()]])
      const retried = fakeRpc(events, { 4: "SUCCESS" }, { failAt })
      assert.strictEqual((yield* provide(fetch(5, 20, Schedule.recurs(1)), retried.layer)).length, 1)
      assert.strictEqual(retried.state.transactions.length, 2)
      const once = fakeRpc(events, { 4: "SUCCESS" }, { failAt })
      assert.strictEqual((yield* provide(Effect.flip(fetch(5, 20)), once.layer))._tag, "StellarRpcError")
      const rejected = fakeRpc(events, { 4: "SUCCESS" }, { failAt: new Map([[1, new JsonRpc.Rejected()]]) })
      const error = yield* provide(Effect.flip(fetch(5, 20, Schedule.recurs(1))), rejected.layer)
      assert.strictEqual(error._tag === "StellarRpcError" && error.reason._tag, "Rejected")
      assert.strictEqual(rejected.state.transactions.length, 1)
    }))

  it.effect("retries a transaction not found on an endpoint behind its ledger, and never one it no longer holds", () =>
    Effect.gen(function*() {
      const events = [received(10, 4, 50), fee(10, 4, 0, 50)]
      const behind = fakeRpc(events, { 4: "SUCCESS" }, { missingAt: [1], head: 9 })
      assert.strictEqual((yield* provide(fetch(5, 20, Schedule.recurs(1)), behind.layer)).length, 1)
      assert.strictEqual(behind.state.transactions.length, 2)
      const pruned = fakeRpc(events, { 4: "SUCCESS" }, { missingAt: [1], oldest: 11 })
      const error = yield* provide(Effect.flip(fetch(5, 20, Schedule.recurs(1))), pruned.layer)
      assert.strictEqual(error._tag === "StellarRpcError" && error.reason._tag, "Pruned")
      assert.strictEqual(pruned.state.transactions.length, 1)
    }))

  it.effect.each([
    { name: "an amount that is not an integer", event: { ...fee(10, 4, 0, 50), value: symbol("fifty") } },
    { name: "a transfer without its addresses", event: { ...received(10, 4, 50), topics: [symbol("transfer")] } },
    { name: "a topic that is not an address", event: { ...fee(10, 4, 0, 50), topics: [symbol("fee"), i128(1)] } },
    { name: "a topic that is not XDR", event: { ...fee(10, 4, 0, 50), topics: ["fee", address(A)] } }
  ])("fails InvalidResponse for an event with $name", ({ event }) => {
    const { layer } = fakeRpc([event], { 4: "SUCCESS" })
    return provide(Effect.flip(fetch(5, 20)), layer).pipe(Effect.map((error) => {
      assert.strictEqual(error._tag === "StellarRpcError" && error.method, "getEvents")
      assert.strictEqual(error._tag === "StellarRpcError" && error.reason._tag, "InvalidResponse")
    }))
  })

  it.effect.each([
    { name: "below the transactions the endpoint retains", options: { oldest: 11 }, reason: "Pruned" },
    { name: "above the head of the endpoint", options: { head: 9 }, reason: "Lagging" },
    { name: "in the ledgers the endpoint holds", options: {}, reason: "InvalidResponse" }
  ])("fails $reason for a transaction not found $name", ({ options, reason }) => {
    const { layer } = fakeRpc([fee(10, 4, 0, 50)], { 4: "NOT_FOUND" }, options)
    return provide(Effect.result(fetch(5, 20)), layer).pipe(Effect.map((result) => {
      const error = Result.isFailure(result) ? result.failure : undefined
      assert.strictEqual(error?._tag === "StellarRpcError" && error.method, "getTransaction")
      assert.strictEqual(error?._tag === "StellarRpcError" && error.endpoint, "fake")
      assert.strictEqual(String(error?._tag === "StellarRpcError" && error.reason._tag), reason)
    }))
  })
})
