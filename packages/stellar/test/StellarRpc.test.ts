import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { StellarAccountAddress, StellarContractAddress } from "@effect-blockchain/stellar/StellarAddress"
import { StellarContractEvent } from "@effect-blockchain/stellar/StellarContractEvent"
import * as StellarNetwork from "@effect-blockchain/stellar/StellarNetwork"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import { StellarTransactionEnvelopeXdr } from "@effect-blockchain/stellar/StellarXdr"
import { assert, describe, expect, it } from "@effect/vitest"
import { Account, Networks, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk"
import * as Arr from "effect/Array"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { account } from "./utils/ledgerMeta.ts"

type Params = { readonly [key: string]: Schema.Json }
type Reply = { readonly result: Schema.Json } | { readonly error: { code: number; message: string } } | Response
type Node = Record<
  string,
  (params: Params | undefined) => Reply | Promise<Reply>
>

const CONTRACT = StellarContractAddress.make("CCAANR7HZNOXYZD7SXS2WQLV5BAOXSRZ7V4O43IANSB355QN2RNG7WVC")
const OTHER = StellarContractAddress.make(StrKey.encodeContract(Buffer.alloc(32, 1)))
const TX_HASH = "3fcd635d285c5b3a4d9b65a10f6c70c11132d8fafd32e82fea79103eb1a05924"

const toid = (ledger: number) => BigInt(ledger) << BigInt(32)
const eventId = (ledger: number, index = 0) =>
  `${toid(ledger).toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`
// the RPC's cursor at the end of a scanned window: the largest cursor in `ledger`
const windowEnd = (ledger: number) => `${(toid(ledger) | BigInt(0xffffffff)).toString().padStart(19, "0")}-4294967295`

const ACCOUNT = StellarAccountAddress.make(StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1)))
const transaction = new TransactionBuilder(new Account(ACCOUNT, "1"), {
  fee: "100",
  networkPassphrase: Networks.PUBLIC
})
  .addOperation(Operation.bumpSequence({ bumpTo: "5" }))
  .setTimeout(0)
  .build()
const ENVELOPE = StellarTransactionEnvelopeXdr.make(transaction.toEnvelope().toXdr("base64"))
const ENVELOPE_HASH = Buffer.from(transaction.hash()).toString("hex")
const accountEntryXdr = (address: string) => account(address, 7).data.toXdr("base64")

const ledgers = (sequences: ReadonlyArray<number>, cursor = String(sequences.at(-1) ?? 0)) => ({
  result: {
    ledgers: sequences.map((sequence) => ({ sequence, ledgerCloseTime: "1700000000", metadataXdr: "AAAA" })),
    cursor,
    latestLedger: 100,
    oldestLedger: 1
  }
})
const ledgersCursor = (endpoint: string, cursor: string) => StellarRpc.StellarLedgersCursor.make({ endpoint, cursor })

const baseEvent = {
  type: "contract",
  ledger: 10,
  ledgerClosedAt: "2026-07-21T20:44:01Z",
  contractId: CONTRACT,
  id: eventId(10),
  operationIndex: 0,
  transactionIndex: 1,
  txHash: TX_HASH,
  inSuccessfulContractCall: true,
  topic: ["AAAADwAAAAh0cmFuc2Zlcg=="],
  value: "AAAACgAAAAAAAAAAAAAAAAAAASw="
}

const rawEvent = (overrides: { readonly [K in keyof typeof baseEvent]?: Schema.Json } = {}) => ({
  ...baseEvent,
  id: eventId(Number(overrides.ledger ?? baseEvent.ledger)),
  ...overrides
})

const health = (latestLedger: number, oldestLedger = 1) => () => ({
  result: { status: "healthy", latestLedger, oldestLedger }
})
const page = (events: Array<Schema.Json>, cursor: string, latestLedger = 100) => () => ({
  result: { events, cursor, latestLedger, oldestLedger: 1 }
})

const defaults: Node = {
  getNetwork: () => ({ result: { passphrase: StellarNetwork.make("Stellar").passphrase, protocolVersion: 23 } }),
  getHealth: health(100),
  getEvents: page([], windowEnd(20))
}

// one fake fetch serving every endpoint, routed by host: `https://<name>.rpc.test/secret-key`
const setup = (
  nodes: Record<string, Node>,
  archive: ReadonlyArray<string> = [],
  network: StellarNetwork.StellarNetworkInput = "Stellar"
) => {
  const calls: Array<string> = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const name = new URL(String(input)).hostname.split(".")[0]
    const body: { id: number; method: string; params?: Params } = JSON.parse(String(init?.body))
    calls.push(`${name}:${body.method}`)
    const handler = nodes[name]?.[body.method] ?? defaults[body.method]
    const reply = handler === undefined
      ? { error: { code: -32601, message: "method not found" } }
      : await handler(body.params)
    return reply instanceof Response ? reply : Response.json({ jsonrpc: "2.0", id: body.id, ...reply })
  }
  const names = Object.keys(nodes)
  if (!Arr.isReadonlyArrayNonEmpty(names)) throw new Error("setup needs at least one endpoint")
  const layer = StellarRpc.layer({
    network,
    endpoints: Arr.map(names, (name) => ({
      name,
      url: Redacted.make(`https://${name}.rpc.test/secret-key`),
      archive: archive.includes(name)
    })),
    retries: 0
  }).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)))
  const run = <A, E>(f: (rpc: StellarRpc.StellarRpc["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function*() {
      return yield* f(yield* StellarRpc.StellarRpc)
    }).pipe(Effect.provide(layer))
  return { calls, fetch, run }
}

const filter = { contractIds: [CONTRACT] as const, fromBlock: BigInt(10), toBlock: BigInt(20) }

describe("StellarContractEvent", () => {
  it("decodes a raw getEvents event and encodes it back", () => {
    const event = Schema.decodeUnknownSync(StellarContractEvent)(rawEvent())
    expect(event).toStrictEqual({
      id: eventId(10),
      type: "contract",
      contractId: CONTRACT,
      topics: baseEvent.topic,
      value: baseEvent.value,
      blockNumber: BigInt(10),
      ledgerClosedAt: baseEvent.ledgerClosedAt,
      transactionHash: `0x${TX_HASH}`,
      transactionIndex: 1,
      operationIndex: 0,
      inSuccessfulContractCall: true
    })
    expect(Schema.encodeSync(StellarContractEvent)(event)).toStrictEqual(rawEvent())
  })

  it("defaults the fields the RPC leaves out", () => {
    const { topic: _topic, inSuccessfulContractCall: _success, ...bare } = rawEvent()
    const event = Schema.decodeUnknownSync(StellarContractEvent)(bare)
    expect(event.topics).toStrictEqual([])
    expect(event.inSuccessfulContractCall).toBe(true)
    expect(Schema.decodeUnknownSync(StellarContractEvent)(rawEvent({ inSuccessfulContractCall: false }))).toMatchObject(
      { inSuccessfulContractCall: false }
    )
  })

  it("rejects malformed events", () => {
    for (const overrides of [{ ledger: "10" }, { id: "1-2" }, { contractId: "GABC" }, { txHash: "zz" }]) {
      expect(() => Schema.decodeUnknownSync(StellarContractEvent)(rawEvent(overrides))).toThrow()
    }
  })
})

describe("StellarRpc", () => {
  it.effect("decodes getNetwork, getLatestLedger and getEvents", () => {
    const { calls, run } = setup({
      a: {
        getLatestLedger: () => ({ result: { id: "ab".repeat(32), protocolVersion: 23, sequence: 100 } }),
        getEvents: page([rawEvent()], windowEnd(20))
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getNetwork).toStrictEqual({
          passphrase: StellarNetwork.make("Stellar").passphrase,
          protocolVersion: 23
        })
        expect(yield* rpc.getLatestLedger).toStrictEqual({
          id: "ab".repeat(32),
          protocolVersion: 23,
          sequence: BigInt(100)
        })
        expect(yield* rpc.getEvents(filter)).toStrictEqual({
          events: [Schema.decodeUnknownSync(StellarContractEvent)(rawEvent())],
          cursor: undefined
        })
        // getLatestLedger's 100 covers toBlock 20: no getHealth
        expect(calls).toStrictEqual(["a:getNetwork", "a:getLatestLedger", "a:getEvents"])
      })
    )
  })

  it.effect("encodes getEvents params", () => {
    const params: Array<Params | undefined> = []
    const { run } = setup({
      a: {
        getEvents: (p) => {
          params.push(p)
          return { result: { events: [], cursor: windowEnd(15), latestLedger: 100 } }
        }
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        const first = yield* rpc.getEvents({ ...filter, topics: [["AAAADwAAAAh0cmFuc2Zlcg==", "*", "**"]] })
        assert.isDefined(first.cursor)
        yield* rpc.getEvents({ ...filter, limit: 10, cursor: first.cursor })
        // 7 topic patterns: a filter of 5 and a filter of 2
        const patterns = Arr.makeBy(7, (n) => [`topic${n}`])
        yield* rpc.getEvents({ ...filter, topics: patterns })
        expect(params[2]).toStrictEqual({
          startLedger: 10,
          endLedger: 21,
          filters: [
            { type: "contract", contractIds: [CONTRACT], topics: patterns.slice(0, 5) },
            { type: "contract", contractIds: [CONTRACT], topics: patterns.slice(5) }
          ],
          pagination: { limit: 1000 }
        })
        expect(params.slice(0, 2)).toStrictEqual([
          {
            startLedger: 10,
            endLedger: 21,
            filters: [{ type: "contract", contractIds: [CONTRACT], topics: [["AAAADwAAAAh0cmFuc2Zlcg==", "*", "**"]] }],
            pagination: { limit: 1000 }
          },
          // undefined is not JSON: no topics key, and no ledger bounds with a cursor
          {
            filters: [{ type: "contract", contractIds: [CONTRACT] }],
            pagination: { limit: 10, cursor: windowEnd(15) }
          }
        ])
      })
    )
  })

  it.effect("sends no params to methods without params", () => {
    let sent: Params | undefined | "unset" = "unset"
    const { run } = setup({
      a: {
        getLatestLedger: (p) => {
          sent = p
          return { result: { id: "ab", protocolVersion: 23, sequence: 1 } }
        }
      }
    })
    return run((rpc) => rpc.getLatestLedger).pipe(Effect.map(() => expect(sent).toBeUndefined()))
  })

  it.effect("maps the chain error codes to reasons", () =>
    Effect.gen(function*() {
      for (const [code, reason] of [[-32603, "Unavailable"], [-32602, "Rejected"]] as const) {
        const { run } = setup({ a: { getLatestLedger: () => ({ error: { code, message: "boom" } }) } })
        const error = yield* run((rpc) => Effect.flip(rpc.getLatestLedger))
        expect(error).toMatchObject({ reason: { _tag: reason }, code })
        expect(error.message).toBe(`getLatestLedger failed on a: ${reason} (${code})`)
      }
    }))

  it.effect("fails WrongNetwork on a network mismatch", () => {
    const testnet = StellarNetwork.make("StellarTestnet").passphrase
    const { calls, run } = setup({
      a: { getNetwork: () => ({ result: { passphrase: testnet, protocolVersion: 23 } }) },
      b: {}
    })
    return run((rpc) => Effect.flip(rpc.getLatestLedger)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({
        reason: { _tag: "WrongNetwork", expected: StellarNetwork.make("Stellar").passphrase, actual: testnet },
        method: "getNetwork",
        endpoint: "a"
      })
      expect(error.message).toBe("getNetwork failed on a: WrongNetwork")
      assert.instanceOf(error.cause, Error)
      expect(error.cause.message).toBe(
        `expected passphrase "${StellarNetwork.make("Stellar").passphrase}" for Stellar, got "${testnet}"`
      )
      expect(calls).toStrictEqual(["a:getNetwork"])
    }))
  })

  it.effect("falls back to the next endpoint through the layer", () => {
    const { calls, run } = setup({
      a: { getLatestLedger: () => new Response("down", { status: 503 }) },
      b: { getLatestLedger: () => ({ result: { id: "ab", protocolVersion: 23, sequence: 7 } }) }
    })
    return run((rpc) => rpc.getLatestLedger).pipe(Effect.map((ledger) => {
      expect(ledger.sequence).toBe(BigInt(7))
      expect(calls).toStrictEqual(["a:getNetwork", "a:getLatestLedger", "b:getNetwork", "b:getLatestLedger"])
    }))
  })

  it.effect("skips a lagging endpoint and remembers heads", () => {
    const events = page([rawEvent()], windowEnd(20))
    const { calls, run } = setup({
      a: { getHealth: health(15), getEvents: events },
      b: { getHealth: health(30), getEvents: events }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect((yield* rpc.getEvents(filter)).events).toHaveLength(1)
        expect(calls).toStrictEqual(["a:getNetwork", "a:getHealth", "b:getNetwork", "b:getHealth", "b:getEvents"])
        calls.length = 0
        yield* rpc.getEvents({ ...filter, toBlock: BigInt(12) })
        // a's known head 15 covers ledger 12: no getHealth
        expect(calls).toStrictEqual(["a:getEvents"])
      })
    )
  })

  it.effect("skips an endpoint that pruned fromBlock", () => {
    const { calls, run } = setup({ a: { getHealth: health(100, 11) }, b: { getEvents: page([], windowEnd(20)) } })
    return run((rpc) => rpc.getEvents(filter)).pipe(Effect.map(() => {
      expect(calls).toStrictEqual(["a:getNetwork", "a:getHealth", "b:getNetwork", "b:getHealth", "b:getEvents"])
    }))
  })

  it.effect("maps the RPC's out-of-range start to Pruned or Lagging", () =>
    Effect.gen(function*() {
      for (
        const [message, reason] of [
          ["startLedger must be within the ledger range: 11 - 100", { _tag: "Pruned" }],
          [
            "startLedger must be between the oldest ledger: 11 and the latest ledger: 100 for this rpc instance.",
            { _tag: "Pruned" }
          ],
          // the head is the range's end, toBlock the requested start
          ["startLedger must be within the ledger range: 1 - 9", {
            _tag: "Lagging",
            head: BigInt(9),
            toBlock: BigInt(10)
          }]
        ] as const
      ) {
        const { run } = setup({ a: { getEvents: () => ({ error: { code: -32600, message } }) } })
        const error = yield* run((rpc) => Effect.flip(rpc.getEvents(filter)))
        expect(error, message).toMatchObject({ reason, code: -32600 })
      }
    }))

  it.effect("returns Lagging when no endpoint reached toBlock", () =>
    setup({ a: { getHealth: health(15) } }).run((rpc) => Effect.flip(rpc.getEvents(filter))).pipe(
      Effect.map((error) =>
        expect(error).toMatchObject({
          reason: { _tag: "Lagging", head: BigInt(15), toBlock: BigInt(20) },
          method: "getEvents"
        })
      )
    ))

  it.effect("returns a cursor until the cursor passes toBlock", () =>
    Effect.gen(function*() {
      const cursorOf = (reply: Node[string], limit?: number) =>
        setup({ a: { getEvents: reply } }).run((rpc) =>
          rpc.getEvents({ ...filter, limit }).pipe(Effect.map((page) => page.cursor))
        )
      // the RPC scanned up to ledger 15 only (its 10000-ledger window)
      expect(yield* cursorOf(page([], windowEnd(15)))).toStrictEqual({ endpoint: "a", cursor: windowEnd(15) })
      // a short page whose window ends at toBlock
      expect(yield* cursorOf(page([rawEvent()], windowEnd(20)))).toBeUndefined()
      // a full page ending at toBlock: more events of toBlock may follow
      expect(yield* cursorOf(page([rawEvent({ ledger: 20 })], eventId(20)), 1)).toStrictEqual({
        endpoint: "a",
        cursor: eventId(20)
      })
    }))

  it.effect("continues from a cursor on its endpoint only, dropping events above toBlock", () => {
    const pages = [page([], windowEnd(15)), page([rawEvent({ ledger: 20 }), rawEvent({ ledger: 21 })], windowEnd(25))]
    const { calls, run } = setup({
      // a lags, so the first page comes from b
      a: { getHealth: health(15) },
      b: { getEvents: () => (pages.shift() ?? page([], windowEnd(25)))() }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        const first = yield* rpc.getEvents(filter)
        expect(first.cursor).toStrictEqual({ endpoint: "b", cursor: windowEnd(15) })
        calls.length = 0
        const next = yield* rpc.getEvents({ ...filter, cursor: first.cursor })
        // no guard, no fallback: straight to b
        expect(calls).toStrictEqual(["b:getEvents"])
        expect(next.events.map((event) => event.blockNumber)).toStrictEqual([BigInt(20)])
        expect(next.cursor).toBeUndefined()
      })
    )
  })

  it.effect("fails a cursor from an unknown endpoint without a request", () => {
    const { calls, run } = setup({ a: {} })
    const cursor = StellarRpc.StellarEventsCursor.make({ endpoint: "gone", cursor: windowEnd(15) })
    return run((rpc) => Effect.flip(rpc.getEvents({ ...filter, cursor }))).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Rejected" }, endpoint: "gone" })
      assert.instanceOf(error.cause, Error)
      expect(error.cause.message).toBe("no endpoint named gone")
      expect(calls).toStrictEqual([])
    }))
  })

  it.effect("does not fall back with a cursor", () => {
    let calls = 0
    const { run } = setup({
      a: {
        getEvents: () => ++calls === 1 ? page([], windowEnd(15))() : new Response("down", { status: 503 })
      },
      b: {}
    })
    return run((rpc) =>
      rpc.getEvents(filter).pipe(
        Effect.flatMap((first) => Effect.flip(rpc.getEvents({ ...filter, cursor: first.cursor }))),
        Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, endpoint: "a" }))
      )
    )
  })

  it.effect("fails Lagging when a cursor page stops at the endpoint's latest ledger", () =>
    setup({ a: { getEvents: page([], windowEnd(15), 15), getHealth: health(100) } }).run((rpc) =>
      Effect.flip(rpc.getEvents(filter)).pipe(
        Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Lagging" } }))
      )
    ))

  it.effect("rejects foreign, out-of-range and non-contract events", () =>
    Effect.gen(function*() {
      for (const bad of [{ contractId: OTHER }, { ledger: 9 }, { type: "system" }]) {
        const { run } = setup({ a: { getEvents: page([rawEvent(bad)], windowEnd(20)) } })
        expect((yield* run((rpc) => Effect.flip(rpc.getEvents(filter)))).reason._tag, JSON.stringify(bad)).toBe(
          "InvalidResponse"
        )
      }
    }))

  it.effect("sorts events by id", () => {
    const { run } = setup({
      a: {
        getEvents: page([
          rawEvent({ ledger: 12 }),
          rawEvent({ ledger: 11, id: eventId(11, 1) }),
          rawEvent({ ledger: 11 })
        ], windowEnd(20))
      }
    })
    return run((rpc) => rpc.getEvents(filter)).pipe(
      Effect.map(({ events }) =>
        expect(events.map((event) => event.id)).toStrictEqual([eventId(11), eventId(11, 1), eventId(12)])
      )
    )
  })

  it.effect("sends getLedgers params: the limit only when set, the cursor instead of startLedger", () => {
    const params: Array<Params | undefined> = []
    const { run } = setup({
      a: {
        getLedgers: (p) => {
          params.push(p)
          return ledgers(p?.startLedger === undefined ? [13, 14] : [12])
        }
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        const first = yield* rpc.getLedgers({ startLedger: BigInt(12) })
        expect(first).toStrictEqual({
          ledgers: [{ sequence: BigInt(12), closeTime: 1700000000, metadataXdr: "AAAA" }],
          cursor: ledgersCursor("a", "12"),
          latestLedger: BigInt(100),
          oldestLedger: BigInt(1)
        })
        yield* rpc.getLedgers({ startLedger: BigInt(12), limit: 3 })
        const next = yield* rpc.getLedgers({ cursor: first.cursor, limit: 2 })
        expect(next.ledgers.map((ledger) => ledger.sequence)).toStrictEqual([BigInt(13), BigInt(14)])
        expect(next.cursor).toStrictEqual(ledgersCursor("a", "14"))
        expect(params).toStrictEqual([
          { startLedger: 12, pagination: {} },
          { startLedger: 12, pagination: { limit: 3 } },
          { pagination: { limit: 2, cursor: "12" } }
        ])
      })
    )
  })

  it.effect("fails getLedgers InvalidResponse on a page that is not the ledgers from the start on", () =>
    Effect.gen(function*() {
      for (const reply of [ledgers([]), ledgers([13]), ledgers([12, 14]), ledgers([12], "not a sequence")]) {
        const { run } = setup({ a: { getLedgers: () => reply } })
        const error = yield* run((rpc) => Effect.flip(rpc.getLedgers({ startLedger: BigInt(12) })))
        expect(error).toMatchObject({ reason: { _tag: "InvalidResponse" }, method: "getLedgers" })
      }
      const { run } = setup({ a: { getLedgers: () => ledgers([14]) } })
      const error = yield* run((rpc) => Effect.flip(rpc.getLedgers({ cursor: ledgersCursor("a", "12") })))
      expect(error).toMatchObject({ reason: { _tag: "InvalidResponse" }, method: "getLedgers" })
    }))

  it.effect("sends a getLedgers cursor to the endpoint that issued it, with no fallback", () => {
    const { calls, run } = setup({
      a: { getLedgers: () => ledgers([12]) },
      b: { getLedgers: () => ({ error: { code: -32603, message: "down" } }) }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(rpc.getLedgers({ cursor: ledgersCursor("b", "11") }))
        expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, endpoint: "b" })
        expect(calls).toStrictEqual(["b:getNetwork", "b:getLedgers"])
        const unknown = yield* Effect.flip(rpc.getLedgers({ cursor: ledgersCursor("gone", "11") }))
        expect(unknown).toMatchObject({ reason: { _tag: "Rejected" }, endpoint: "gone" })
        expect(calls).toHaveLength(2)
      })
    )
  })

  it.effect("reads a getLedgers cursor at the latest ledger as an empty page or Lagging, an old one as Pruned", () =>
    Effect.gen(function*() {
      const after = (reply: Reply) =>
        setup({ a: { getLedgers: () => reply } }).run((rpc) => rpc.getLedgers({ cursor: ledgersCursor("a", "100") }))
      const failing = (message: string) => Effect.flip(after({ error: { code: -32602, message } }))
      expect(yield* after(ledgers([], "100"))).toMatchObject({ ledgers: [], cursor: ledgersCursor("a", "100") })
      expect(
        yield* failing(
          "cursor ('100') must be between the oldest ledger: 1 and the latest ledger: 100 for this rpc instance"
        )
      ).toMatchObject({ reason: { _tag: "Lagging", head: BigInt(100), toBlock: BigInt(101) }, code: -32602 })
      for (
        const message of [
          "cursor ('100') must be between the oldest ledger: 150 and the latest ledger: 200 for this rpc instance",
          "cursor ('100') must be at or above the oldest ledger: 150 for this rpc instance"
        ]
      ) {
        expect(yield* failing(message)).toMatchObject({ reason: { _tag: "Pruned" }, code: -32602 })
      }
    }))

  it.effect("sends an archive getLedgers call to the archive endpoints only, any other call to every endpoint", () => {
    const pruned = () => ({ error: { code: -32603, message: "down" } })
    const { calls, run } = setup({
      a: { getLedgers: () => ledgers([12]) },
      b: { getLedgers: pruned },
      c: { getLedgers: () => ledgers([12]) }
    }, ["b", "c"])
    return run((rpc) =>
      Effect.gen(function*() {
        const archived = yield* rpc.getLedgers({ startLedger: BigInt(12), archive: true })
        expect(archived.cursor).toStrictEqual(ledgersCursor("c", "12"))
        expect(calls).toStrictEqual(["b:getNetwork", "b:getLedgers", "c:getNetwork", "c:getLedgers"])
        const any = yield* rpc.getLedgers({ startLedger: BigInt(12) })
        expect(any.cursor).toStrictEqual(ledgersCursor("a", "12"))
      })
    )
  })

  it.effect("fails an archive getLedgers call Rejected without a request when no endpoint is flagged", () => {
    const { calls, run } = setup({ a: { getLedgers: () => ledgers([12]) } })
    return run((rpc) => Effect.flip(rpc.getLedgers({ startLedger: BigInt(12), archive: true }))).pipe(
      Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, method: "getLedgers", endpoint: "archive" })
        expect(error.cause).toStrictEqual(new Error("no endpoint is flagged archive"))
        expect(calls).toStrictEqual([])
      })
    )
  })

  it.effect("sends getTransactions params, decodes a page and pins its cursor to the endpoint", () => {
    const params: Array<Params | undefined> = []
    const reply = (ledger: number, cursor: string) => ({
      result: {
        transactions: [{
          status: "SUCCESS",
          txHash: TX_HASH.toUpperCase(),
          applicationOrder: 1,
          feeBump: false,
          envelopeXdr: "AAAA",
          resultXdr: "AAAB",
          resultMetaXdr: "AAAC",
          events: { transactionEventsXdr: [], contractEventsXdr: [["AAAD"]] },
          ledger,
          createdAt: 1700000000
        }],
        latestLedger: 100,
        latestLedgerCloseTimestamp: 1700000500,
        oldestLedger: 1,
        oldestLedgerCloseTimestamp: 1690000000,
        cursor
      }
    })
    const { calls, run } = setup({
      a: {
        getTransactions: (p) => {
          params.push(p)
          return reply(12, String(toid(12) | BigInt(4096)))
        }
      },
      b: {}
    })
    return run((rpc) =>
      Effect.gen(function*() {
        const first = yield* rpc.getTransactions({ startLedger: BigInt(12), limit: 1 })
        expect(first).toStrictEqual({
          transactions: [{
            status: "SUCCESS",
            hash: `0x${TX_HASH}`,
            applicationOrder: 1,
            feeBump: false,
            envelopeXdr: "AAAA",
            resultXdr: "AAAB",
            resultMetaXdr: "AAAC",
            events: { transactionEventsXdr: [], contractEventsXdr: [["AAAD"]] },
            ledger: BigInt(12),
            createdAt: 1700000000
          }],
          cursor: StellarRpc.StellarTransactionsCursor.make({
            endpoint: "a",
            cursor: String(toid(12) | BigInt(4096))
          }),
          latestLedger: BigInt(100),
          oldestLedger: BigInt(1)
        })
        yield* rpc.getTransactions({ cursor: first.cursor })
        expect(params).toStrictEqual([
          { startLedger: 12, pagination: { limit: 1 } },
          { pagination: { cursor: String(toid(12) | BigInt(4096)) } }
        ])
        expect(calls).toStrictEqual(["a:getNetwork", "a:getTransactions", "a:getTransactions"])
      })
    )
  })

  it.effect("fails getTransactions Pruned on an out-of-range start and InvalidResponse below the start", () =>
    Effect.gen(function*() {
      const pruned = yield* setup({
        a: {
          getTransactions: () => ({
            error: {
              code: -32602,
              message:
                "start ledger (5) must be between the oldest ledger: 10 and the latest ledger: 100 for this rpc instance"
            }
          })
        }
      }).run((rpc) => Effect.flip(rpc.getTransactions({ startLedger: BigInt(5) })))
      expect(pruned).toMatchObject({ reason: { _tag: "Pruned" }, method: "getTransactions" })
      const below = yield* setup({
        a: {
          getTransactions: () => ({
            result: {
              transactions: [{
                status: "FAILED",
                txHash: TX_HASH,
                applicationOrder: 1,
                feeBump: true,
                envelopeXdr: "AAAA",
                resultXdr: "AAAB",
                resultMetaXdr: "AAAC",
                ledger: 11,
                createdAt: 1700000000
              }],
              latestLedger: 100,
              oldestLedger: 1,
              cursor: String(toid(11))
            }
          })
        }
      }).run((rpc) => Effect.flip(rpc.getTransactions({ startLedger: BigInt(12) })))
      expect(below).toMatchObject({ reason: { _tag: "InvalidResponse" }, method: "getTransactions" })
    }))

  it.effect("decodes getVersionInfo", () =>
    setup({
      a: {
        getVersionInfo: () => ({
          result: {
            version: "23.0.0",
            commitHash: "abc",
            buildTimestamp: "2026-01-01T00:00:00",
            captiveCoreVersion: "stellar-core 23.0.0",
            protocolVersion: 23
          }
        })
      }
    }).run((rpc) => rpc.getVersionInfo).pipe(Effect.map((info) => {
      expect(info).toStrictEqual({
        version: "23.0.0",
        commitHash: "abc",
        buildTimestamp: "2026-01-01T00:00:00",
        captiveCoreVersion: "stellar-core 23.0.0",
        protocolVersion: 23
      })
    })))

  it.effect("sends getLedgerEntries keys and reads lastModifiedLedgerSeq", () => {
    const params: Array<Params | undefined> = []
    const xdr = accountEntryXdr(ACCOUNT)
    const { run } = setup({
      a: {
        getLedgerEntries: (p) => {
          params.push(p)
          return {
            result: {
              entries: [{ xdr, lastModifiedLedgerSeq: 5 }, { xdr, lastModifiedLedgerSeq: 6, extXdr: "AAAAAA==" }],
              latestLedger: 9
            }
          }
        }
      }
    })
    return run((rpc) => rpc.getLedgerEntries({ keys: ["k"] })).pipe(Effect.map((reply) => {
      expect(reply).toStrictEqual({
        entries: [
          { xdr, lastModifiedLedger: BigInt(5) },
          { xdr, lastModifiedLedger: BigInt(6), extXdr: "AAAAAA==" }
        ],
        latestLedger: BigInt(9)
      })
      expect(params).toStrictEqual([{ keys: ["k"] }])
    }))
  })

  it.effect("sends sendTransaction and reads each status", () => {
    const params: Array<Params | undefined> = []
    const TX_HASH = ENVELOPE_HASH
    const replies = [
      { status: "PENDING", hash: TX_HASH, latestLedger: 9, latestLedgerCloseTime: "1700000000" },
      { status: "ERROR", hash: TX_HASH, latestLedger: 9, errorResultXdr: "AAAA", diagnosticEventsXdr: ["AAAA"] }
    ]
    const { run } = setup({
      a: {
        sendTransaction: (p) => {
          params.push(p)
          return { result: replies[params.length - 1] }
        }
      }
    })
    const send = run((rpc) => rpc.sendTransaction({ transaction: ENVELOPE }))
    return Effect.all([send, send], { concurrency: 1 }).pipe(Effect.map((sent) => {
      const reply = { hash: `0x${TX_HASH}`, latestLedger: BigInt(9) }
      expect(sent).toStrictEqual([
        { status: "PENDING", ...reply },
        { status: "ERROR", ...reply, errorResultXdr: "AAAA" }
      ])
      expect(params).toStrictEqual([{ transaction: ENVELOPE }, { transaction: ENVELOPE }])
    }))
  })

  it.effect("refuses a sendTransaction reply for another hash, and an envelope that is not XDR before any request", () => {
    const { calls, run } = setup({
      a: { sendTransaction: () => ({ result: { status: "PENDING", hash: TX_HASH, latestLedger: 9 } }) }
    })
    return Effect.gen(function*() {
      const other = yield* run((rpc) => Effect.flip(rpc.sendTransaction({ transaction: ENVELOPE })))
      expect(other).toMatchObject({ reason: { _tag: "InvalidResponse" }, method: "sendTransaction" })
      expect(calls).toStrictEqual(["a:getNetwork", "a:sendTransaction"])
      const broken = yield* run((rpc) =>
        Effect.flip(rpc.sendTransaction({ transaction: "not XDR" as StellarTransactionEnvelopeXdr }))
      )
      expect(broken).toMatchObject({ reason: { _tag: "Rejected" }, method: "sendTransaction" })
      const simulated = yield* run((rpc) =>
        Effect.flip(rpc.simulateTransaction({ transaction: "not XDR" as StellarTransactionEnvelopeXdr }))
      )
      expect(simulated).toMatchObject({ reason: { _tag: "Rejected" }, method: "simulateTransaction" })
      // neither is sent: the second network check is the layer of the last run checking its endpoint
      expect(calls).toStrictEqual(["a:getNetwork", "a:sendTransaction", "a:getNetwork"])
    })
  })

  it.effect("sends simulateTransaction and reads a simulation and an error", () => {
    const replies = [
      { transactionData: "AAAA", minResourceFee: "6343", events: [], results: [{ auth: ["BBBB"], xdr: "CCCC" }] },
      {
        transactionData: "AAAA",
        minResourceFee: "1",
        cost: { cpuInsns: "1", memBytes: "1" },
        restorePreamble: { transactionData: "DDDD", minResourceFee: "700" }
      },
      { error: "HostError", events: [] }
    ]
    const params: Array<Params | undefined> = []
    const { run } = setup({
      a: {
        simulateTransaction: (p) => {
          params.push(p)
          return { result: { ...replies[params.length - 1], latestLedger: 9 } }
        }
      }
    })
    const simulate = run((rpc) => rpc.simulateTransaction({ transaction: ENVELOPE }))
    return Effect.all([simulate, simulate, simulate], { concurrency: 1 }).pipe(Effect.map((simulations) => {
      const latestLedger = BigInt(9)
      expect(simulations).toStrictEqual([
        {
          transactionData: "AAAA",
          minResourceFee: BigInt(6343),
          results: [{ auth: ["BBBB"], xdr: "CCCC" }],
          latestLedger
        },
        {
          transactionData: "AAAA",
          minResourceFee: BigInt(1),
          restorePreamble: { transactionData: "DDDD", minResourceFee: BigInt(700) },
          latestLedger
        },
        { error: "HostError", latestLedger }
      ])
      expect(params[0]).toStrictEqual({ transaction: ENVELOPE })
    }))
  })

  it.effect("makes no call for an empty range", () => {
    const { calls, run } = setup({ a: {} })
    const empty = { ...filter, fromBlock: BigInt(21) }
    // the empty range is checked before the cursor, even one from an unknown endpoint
    const cursor = StellarRpc.StellarEventsCursor.make({ endpoint: "gone", cursor: windowEnd(15) })
    return run((rpc) => Effect.all([rpc.getEvents(empty), rpc.getEvents({ ...empty, cursor })])).pipe(
      Effect.map((results) => {
        expect(results).toStrictEqual([{ events: [], cursor: undefined }, { events: [], cursor: undefined }])
        expect(calls).toStrictEqual([])
      })
    )
  })
})

describe("layerConfig", () => {
  const endpoints = Config.all([
    Config.all({
      name: Config.succeed("a"),
      url: Config.Redacted("STELLAR_RPC_URL"),
      archive: Config.Boolean("STELLAR_RPC_ARCHIVE").pipe(Config.withDefault(false))
    })
  ])
  const run = (env: Record<string, string>) => {
    const { calls, fetch } = setup({
      a: { getLatestLedger: () => ({ result: { id: "ab".repeat(32), protocolVersion: 23, sequence: 100 } }) }
    })
    const layer = StellarRpc.layerConfig({ network: Config.succeed("Stellar"), endpoints, retries: Config.succeed(0) })
      .pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
      )
    return {
      calls,
      effect: Effect.gen(function*() {
        return yield* (yield* StellarRpc.StellarRpc).getLatestLedger
      }).pipe(Effect.provide(layer))
    }
  }

  it.effect("builds from config", () =>
    Effect.gen(function*() {
      const { calls, effect } = run({ STELLAR_RPC_URL: "https://a.rpc.test/secret-key" })
      expect(yield* effect).toStrictEqual({ id: "ab".repeat(32), protocolVersion: 23, sequence: BigInt(100) })
      expect(calls.length).toBeGreaterThan(0)
    }))

  it.effect("fails with a ConfigError when a value is missing", () =>
    Effect.gen(function*() {
      const { calls, effect } = run({})
      expect(yield* Effect.flip(effect)).toMatchObject({ _tag: "ConfigError" })
      expect(calls).toStrictEqual([])
    }))

  it("keeps the endpoint url redacted", () => {
    StellarRpc.layerConfig({
      network: Config.succeed("Stellar"),
      // @ts-expect-error a plain string url is rejected
      endpoints: Config.all([Config.all({ name: Config.succeed("a"), url: Config.String("STELLAR_RPC_URL") })])
    })
  })
})

describe("StellarRpc.request", () => {
  const feeStats = JsonRpc.method({
    name: "getFeeStats",
    params: Schema.Undefined,
    result: Schema.Struct({ latestLedger: Schema.Number })
  })
  const latest = (sequence: number) => () => ({
    result: { id: "ab".repeat(32), protocolVersion: 23, sequence }
  })

  it.effect("sends the method and decodes its result", () => {
    const { calls, run } = setup({ a: { getFeeStats: () => ({ result: { latestLedger: 100, extra: true } }) } })
    return run((rpc) => rpc.request(feeStats, undefined)).pipe(Effect.map((result) => {
      expect(result).toStrictEqual({ latestLedger: 100 })
      expect(calls).toStrictEqual(["a:getNetwork", "a:getFeeStats"])
    }))
  })

  it.effect("fails with the reason of the Stellar error code", () => {
    const { run } = setup({ a: { getFeeStats: () => ({ error: { code: -32603, message: "internal" } }) } })
    return run((rpc) => Effect.flip(rpc.request(feeStats, undefined))).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, method: "getFeeStats", code: -32603 })
    }))
  })

  it.effect("requestAt skips an endpoint whose latest ledger is below the ledger", () => {
    const reply = () => ({ result: { latestLedger: 20 } })
    const { calls, run } = setup({
      a: { getLatestLedger: latest(5), getFeeStats: reply },
      b: { getLatestLedger: latest(20), getFeeStats: reply }
    })
    return run((rpc) => rpc.requestAt(feeStats, undefined, BigInt(10))).pipe(Effect.map((result) => {
      expect(result).toStrictEqual({ latestLedger: 20 })
      expect(calls).toStrictEqual([
        "a:getNetwork",
        "a:getLatestLedger",
        "b:getNetwork",
        "b:getLatestLedger",
        "b:getFeeStats"
      ])
    }))
  })
})

describe("custom network", () => {
  const FUTURENET = { name: "StellarFuturenet", passphrase: "Test SDF Future Network ; October 2022", confirmations: 0 }
  const futurenet = () => ({ result: { passphrase: FUTURENET.passphrase, protocolVersion: 23 } })

  it.effect("checks endpoints against the passphrase of a custom network", () => {
    const { run } = setup({ a: { getNetwork: futurenet } }, [], FUTURENET)
    return run((rpc) =>
      Effect.gen(function*() {
        expect(rpc.network).toStrictEqual(FUTURENET)
        expect((yield* rpc.getNetwork).passphrase).toBe(FUTURENET.passphrase)
      })
    )
  })

  it.effect("fails WrongNetwork with the custom passphrase and name", () => {
    const { run } = setup({ a: {} }, [], FUTURENET)
    return run((rpc) => Effect.flip(rpc.getNetwork)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "WrongNetwork", expected: FUTURENET.passphrase } })
      expect(error.cause).toMatchObject({
        message: `expected passphrase "${FUTURENET.passphrase}" for StellarFuturenet, got "${Networks.PUBLIC}"`
      })
    }))
  })
})
