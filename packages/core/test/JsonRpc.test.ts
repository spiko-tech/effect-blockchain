import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { assert, describe, expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Clock from "effect/Clock"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Metric from "effect/Metric"
import * as Redacted from "effect/Redacted"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Tracer from "effect/Tracer"

// a minimal chain over the engine: its error, code table, network check and three methods
class FakeRpcError extends Schema.TaggedError<FakeRpcError>()("FakeRpcError", {
  reason: JsonRpc.Reason,
  method: Schema.String,
  endpoint: Schema.String,
  code: Schema.optional(Schema.Number),
  cause: Schema.Defect()
}) {}

const codes: ReadonlyMap<number, JsonRpc.CodeReason> = new Map([
  [-32005, "Unavailable"],
  [429, "Unavailable"],
  [24, "Lagging"],
  [-32001, "Pruned"]
])

const chainIdMethod = { name: "chainId", params: Schema.Undefined, result: Schema.String }
const blockNumberMethod = { name: "blockNumber", params: Schema.Tuple([]), result: Schema.Int }
const getRangeMethod = {
  name: "getRange",
  params: Schema.Tuple([Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))]),
  result: Schema.Array(Schema.Int)
}

type Body = { id: number; method: string; params?: Schema.Json }
type Reply =
  | { readonly result: Schema.Json }
  | { readonly error: { code: number; message: string; data?: Schema.Json } }
  | Response
type Node = Record<
  string,
  (params: Schema.Json | undefined, signal: AbortSignal | null | undefined) => Reply | Promise<Reply>
>

const defaults: Node = { chainId: () => ({ result: "fake-1" }) }

// one fake fetch serving every endpoint, routed by host: `https://<name>.rpc.test/secret-key`
const setup = (
  nodes: Record<string, Node>,
  options: {
    readonly retries?: number
    readonly timeout?: Duration.Input
    readonly defaults?: boolean
    readonly parseBody?: (text: string) => Schema.Json | bigint
    readonly latest?: boolean
  } = {}
) => {
  const calls: Array<string> = []
  const bodies: Array<Body> = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const name = new URL(String(input)).hostname.split(".")[0]
    const body: Body = JSON.parse(await new Response(init?.body).text())
    calls.push(`${name}:${body.method}`)
    bodies.push(body)
    const handler = nodes[name]?.[body.method] ?? defaults[body.method]
    const reply = handler === undefined
      ? { error: { code: -32601, message: "method not found" } }
      : await handler(body.params, init?.signal)
    return reply instanceof Response ? reply : Response.json({ jsonrpc: "2.0", id: body.id, ...reply })
  }
  const names = Object.keys(nodes)
  if (!Arr.isReadonlyArrayNonEmpty(names)) throw new Error("setup needs at least one endpoint")
  const make = JsonRpc.make({
    spanPrefix: "FakeRpc",
    network: "Fakenet",
    endpoints: Arr.map(names, (name) => ({ name, url: Redacted.make(`https://${name}.rpc.test/secret-key`) })),
    // `defaults` leaves out `retries`, `retryDelay` and `timeout`
    ...(options.defaults ? {} : { retries: options.retries ?? 0, retryDelay: "1 millis", timeout: options.timeout }),
    codes,
    parseBody: options.parseBody,
    checkNetwork: (send, endpoint) =>
      send(chainIdMethod, undefined).pipe(
        Effect.filterOrFail((id) => id === "fake-1", (id) =>
          new FakeRpcError({
            reason: new JsonRpc.WrongNetwork({ expected: "fake-1", actual: id }),
            method: chainIdMethod.name,
            endpoint,
            cause: new Error(`expected fake-1, got ${id}`)
          }))
      ),
    latest: options.latest === false ? undefined : (call) => call(blockNumberMethod, []).pipe(Effect.map(BigInt)),
    makeError: (fields: JsonRpc.ErrorFields) => new FakeRpcError(fields)
  })
  const run = <A, E>(
    f: (rpc: {
      readonly engine: Effect.Success<typeof make>
      readonly chainId: Effect.Effect<string, FakeRpcError>
      readonly blockNumber: Effect.Effect<number, FakeRpcError>
      readonly getRange: (toBlock: number) => Effect.Effect<ReadonlyArray<number>, FakeRpcError>
    }) => Effect.Effect<A, E>
  ) =>
    Effect.gen(function*() {
      const engine = yield* make
      return yield* f({
        engine,
        chainId: engine.withFallback(engine.checkNetwork),
        blockNumber: engine.request(blockNumberMethod, []),
        getRange: (toBlock) => engine.requestAt(getRangeMethod, [toBlock], BigInt(toBlock))
      })
    }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch))
  return { calls, bodies, run }
}

// every error under `error`: its `cause` chain and the errors of an `AggregateError`
const causeChain = (error: Error): Array<Error> => [
  error,
  ...(error instanceof AggregateError ? error.errors.filter((e) => e instanceof Error).flatMap(causeChain) : []),
  ...(error.cause instanceof Error ? causeChain(error.cause) : [])
]

const head = (block: number) => () => ({ result: block })

const failure = (reply: Node[string], options?: { readonly timeout?: Duration.Input }) =>
  setup({ a: { blockNumber: reply } }, options).run((rpc) => Effect.flip(rpc.blockNumber))

const down = () => new Response("down", { status: 503 })

// like fetch, hang until aborted
const hang: Node[string] = (_, signal) =>
  new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))

describe("JsonRpc", () => {
  it.effect("falls back in order, Rejected included", () =>
    Effect.gen(function*() {
      const fallback = setup({ a: { blockNumber: down }, b: { blockNumber: head(7) } })
      expect(yield* fallback.run((rpc) => rpc.blockNumber)).toBe(7)
      expect(fallback.calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId", "b:blockNumber"])

      const rejected = () => ({ error: { code: -32602, message: "invalid params" } })
      const rejected_ = setup({ a: { blockNumber: rejected }, b: { blockNumber: head(7) } })
      expect(yield* rejected_.run((rpc) => rpc.blockNumber)).toBe(7)
      expect(rejected_.calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId", "b:blockNumber"])
    }))

  it.effect("fails with the last error and keeps the others when every endpoint fails", () =>
    Effect.gen(function*() {
      const { run } = setup({ a: { blockNumber: down }, b: { blockNumber: () => ({ result: "nope" }) } })
      const error = yield* run((rpc) => Effect.flip(rpc.blockNumber))
      expect(error).toMatchObject({ reason: { _tag: "InvalidResponse" }, endpoint: "b" })
      assert.instanceOf(error.cause, AggregateError)
      expect(error.cause.message).toBe("2 endpoints failed")
      expect(error.cause.errors).toMatchObject([{
        endpoint: "a",
        reason: { _tag: "Unavailable", status: 503 },
        code: 503
      }, {
        endpoint: "b"
      }])
    }))

  it.effect("falls back after an invalid response and succeeds on the next endpoint", () => {
    const { calls, run } = setup({ a: { blockNumber: () => ({ result: "nope" }) }, b: { blockNumber: head(7) } })
    return run((rpc) => rpc.blockNumber).pipe(Effect.map((block) => {
      expect(block).toBe(7)
      expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId", "b:blockNumber"])
    }))
  })

  it.effect("checks the network once per endpoint and caches a mismatch", () =>
    Effect.gen(function*() {
      const ok = setup({ a: { blockNumber: head(1) } })
      yield* ok.run((rpc) => Effect.zip(rpc.blockNumber, rpc.blockNumber))
      expect(ok.calls.filter((call) => call.endsWith("chainId"))).toHaveLength(1)

      const wrong = setup({ a: { chainId: () => ({ result: "fake-2" }), blockNumber: head(1) }, b: {} })
      const errors = yield* wrong.run((rpc) => Effect.zip(Effect.flip(rpc.blockNumber), Effect.flip(rpc.blockNumber)))
      expect(errors.map((error) => error.reason)).toMatchObject([
        { _tag: "WrongNetwork", expected: "fake-1", actual: "fake-2" },
        { _tag: "WrongNetwork" }
      ])
      expect(wrong.calls).toStrictEqual(["a:chainId"])
    }))

  it.effect("does not cache a failed network check", () => {
    let attempts = 0
    const { calls, run } = setup({
      a: { chainId: () => ++attempts === 1 ? down() : { result: "fake-1" }, blockNumber: head(1) }
    })
    return run((rpc) => Effect.zip(Effect.flip(rpc.blockNumber), rpc.blockNumber)).pipe(Effect.map(([error]) => {
      expect(error.reason._tag).toBe("Unavailable")
      expect(calls).toStrictEqual(["a:chainId", "a:chainId", "a:blockNumber"])
    }))
  })

  it.effect("runs one network check for concurrent first calls", () => {
    const { calls, run } = setup({ a: { blockNumber: head(1) } })
    return run((rpc) => Effect.all([rpc.blockNumber, rpc.blockNumber, rpc.chainId], { concurrency: "unbounded" })).pipe(
      Effect.map(([, , chainId]) => {
        expect(chainId).toBe("fake-1")
        expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "a:blockNumber"])
      })
    )
  })

  // live clock: the retry backoff sleeps for real
  it.live("retries transient errors before falling back", () => {
    let attempts = 0
    const { calls, run } = setup({
      a: { blockNumber: () => ++attempts % 2 === 1 ? down() : { error: { code: -32005, message: "limit exceeded" } } },
      b: { blockNumber: head(7) }
    }, { retries: 2 })
    return run((rpc) => rpc.blockNumber).pipe(Effect.map((block) => {
      expect(block).toBe(7)
      expect(calls).toStrictEqual([
        "a:chainId",
        "a:blockNumber",
        "a:blockNumber",
        "a:blockNumber",
        "b:chainId",
        "b:blockNumber"
      ])
    }))
  })

  it.live("does not retry a timeout and falls back", () => {
    let aborted = false
    const { calls, run } = setup({
      a: {
        blockNumber: (params, signal) => {
          signal?.addEventListener("abort", () => aborted = true)
          return hang(params, signal)
        }
      },
      b: { blockNumber: head(7) }
    }, { retries: 2, timeout: "20 millis" })
    return run((rpc) => rpc.blockNumber).pipe(Effect.map((block) => {
      expect(block).toBe(7)
      expect(aborted).toBe(true)
      expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId", "b:blockNumber"])
    }))
  })

  it.live("uses the default retries and retry delay", () => {
    let attempts = 0
    const { calls, run } = setup({ a: { blockNumber: () => ++attempts <= 2 ? down() : head(7)() } }, {
      defaults: true
    })
    return run((rpc) => rpc.blockNumber).pipe(Effect.map((block) => {
      expect(block).toBe(7)
      expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "a:blockNumber", "a:blockNumber"])
    }))
  })

  it.live("waits for Retry-After", () => {
    let attempts = 0
    const { calls, run } = setup({
      a: {
        blockNumber: () =>
          ++attempts === 1 ? new Response("slow down", { status: 429, headers: { "Retry-After": "1" } }) : head(5)()
      }
    }, { retries: 1 })
    return Effect.gen(function*() {
      const start = yield* Clock.currentTimeMillis
      expect(yield* run((rpc) => rpc.blockNumber)).toBe(5)
      expect((yield* Clock.currentTimeMillis) - start).toBeGreaterThanOrEqual(1000)
      expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "a:blockNumber"])
    })
  })

  it.effect("does not retry a 403 and falls back", () => {
    const forbidden = () => new Response("forbidden", { status: 403 })
    const { calls, run } = setup({ a: { blockNumber: forbidden }, b: { blockNumber: forbidden } }, { retries: 3 })
    return run((rpc) => Effect.flip(rpc.blockNumber)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, code: 403, endpoint: "b" })
      expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId", "b:blockNumber"])
    }))
  })

  it.effect("classifies HTTP 429 and 503 as Unavailable", () =>
    Effect.gen(function*() {
      for (const status of [429, 503]) {
        const error = yield* failure(() => new Response("busy", { status }))
        expect(error).toMatchObject({
          reason: { _tag: "Unavailable" },
          code: status,
          method: "blockNumber",
          endpoint: "a"
        })
      }
    }))

  // live clock: the timeout sleeps for real
  it.live("classifies a timeout and a transport error as Unavailable", () =>
    Effect.gen(function*() {
      const timeout = yield* failure(hang, { timeout: "20 millis" })
      expect(timeout.reason._tag).toBe("Unavailable")
      assert.instanceOf(timeout.cause, Error)
      expect(timeout.cause.message).toBe("timed out after 20ms")
      expect((yield* failure(() => Promise.reject(new TypeError("fetch failed")))).reason._tag).toBe("Unavailable")
    }))

  it.effect("classifies JSON-RPC codes", () =>
    Effect.gen(function*() {
      const cases: Array<readonly [number, JsonRpc.CodeReason]> = [
        [-32005, "Unavailable"],
        [429, "Unavailable"],
        [24, "Lagging"],
        [-32001, "Pruned"],
        [-32602, "Rejected"],
        [3, "Rejected"]
      ]
      for (const [code, reason] of cases) {
        expect(yield* failure(() => ({ error: { code, message: "no" } }))).toMatchObject({
          reason: { _tag: reason },
          code
        })
      }
    }))

  it.effect("keeps the data of a JSON-RPC error, where a node details its refusal", () =>
    Effect.gen(function*() {
      const data = { transaction_index: 0, execution_error: "u256_sub Overflow" }
      const detailed = yield* failure(() => ({ error: { code: 41, message: "Transaction execution error", data } }))
      expect(JsonRpc.errorDataOf(detailed)).toStrictEqual([data])
      expect(JsonRpc.errorDataOf(yield* failure(() => ({ error: { code: 41, message: "no" } })))).toStrictEqual([])
    }))

  describe("a JSON-RPC error in a non-2xx reply", () => {
    const errorReply = (status: number, code: number, headers: Record<string, string> = {}) => () =>
      Response.json({ jsonrpc: "2.0", id: 1, error: { code, message: "no" } }, { status, headers })

    it.effect("is classified by its code, Rejected falling back without retries", () => {
      // Alchemy's answer to an eth_getLogs range over its limit
      const { calls, run } = setup({ a: { blockNumber: errorReply(400, -32600) }, b: { blockNumber: head(7) } }, {
        retries: 3
      })
      return Effect.gen(function*() {
        expect(yield* run((rpc) => rpc.blockNumber)).toBe(7)
        expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId", "b:blockNumber"])
        const error = yield* failure(errorReply(400, -32600))
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: -32600 })
        assert.instanceOf(error.cause, Error)
        expect(error.cause.message).toBe("StatusCodeError 400")
        expect(error.cause.cause).toMatchObject({ code: -32600, message: "no" })
        expect((yield* failure(errorReply(400, -32001))).reason._tag).toBe("Pruned")
      })
    })

    it.effect("is Unavailable with the status when the body is not a JSON-RPC error", () =>
      Effect.gen(function*() {
        for (const body of ["bad request", "", "{\"error\":\"nope\"}"]) {
          expect(yield* failure(() => new Response(body, { status: 400 }))).toMatchObject({
            reason: { _tag: "Unavailable", status: 400 },
            code: 400
          })
        }
      }))

    it.live("retries an Unavailable code with its status", () => {
      let attempts = 0
      const { calls, run } = setup({
        a: { blockNumber: () => ++attempts === 1 ? errorReply(400, -32005)() : errorReply(503, -32005)() }
      }, { retries: 2 })
      return run((rpc) => Effect.flip(rpc.blockNumber)).pipe(Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Unavailable", status: 503 }, code: -32005 })
        expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "a:blockNumber", "a:blockNumber"])
      }))
    })

    // live clock: Retry-After sleeps for real
    it.live("retries a 429 whatever its code, waiting for Retry-After", () => {
      let attempts = 0
      const { calls, run } = setup({
        a: { blockNumber: () => ++attempts === 1 ? errorReply(429, -32600, { "Retry-After": "1" })() : head(5)() }
      }, { retries: 1 })
      return Effect.gen(function*() {
        const start = yield* Clock.currentTimeMillis
        expect(yield* run((rpc) => rpc.blockNumber)).toBe(5)
        expect((yield* Clock.currentTimeMillis) - start).toBeGreaterThanOrEqual(1000)
        expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "a:blockNumber"])
      })
    })
  })

  it.effect("classifies an invalid result or a non-JSON body as InvalidResponse", () =>
    Effect.gen(function*() {
      expect((yield* failure(() => ({ result: "twenty" }))).reason._tag).toBe("InvalidResponse")
      expect((yield* failure(() => new Response("<html>"))).reason._tag).toBe("InvalidResponse")
      expect((yield* failure(() => new Response(null))).reason._tag).toBe("InvalidResponse")
    }))

  it.effect("fails Rejected without a request when params do not encode", () => {
    const { calls, run } = setup({ a: {} })
    return run((rpc) =>
      Effect.gen(function*() {
        yield* rpc.chainId
        calls.length = 0
        // a negative block is not a valid param
        const error = yield* Effect.flip(rpc.getRange(-1))
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, method: "getRange", endpoint: "a" })
        expect(calls).toStrictEqual([])
      })
    )
  })

  it.effect("keeps the URL out of errors", () =>
    Effect.gen(function*() {
      for (
        const reply of [
          () => new Response("busy", { status: 503 }),
          () => ({ error: { code: 3, message: "no" } }),
          () => Response.json({ error: { code: -32600, message: "no" } }, { status: 400 }),
          () => new Response("<html>"),
          () => Promise.reject(new TypeError("fetch failed: https://a.rpc.test/secret-key"))
        ]
      ) {
        const error = yield* failure(reply)
        assert.instanceOf(error.cause, Error)
        for (const cause of causeChain(error.cause)) {
          expect(`${cause.message} ${cause.stack} ${JSON.stringify(cause)}`).not.toContain("secret-key")
        }
      }
    }))

  it.effect("records one span per request without the URL", () => {
    const spans: Array<Tracer.NativeSpan> = []
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      }
    })
    const { run } = setup({ a: { blockNumber: head(1) } })
    return run((rpc) => rpc.blockNumber).pipe(
      Effect.withTracer(tracer),
      Effect.map(() => {
        expect(spans.map((span) => [span.name, Object.fromEntries(span.attributes)])).toStrictEqual([
          ["FakeRpc.chainId", { network: "Fakenet", endpoint: "a", method: "chainId" }],
          ["FakeRpc.blockNumber", { network: "Fakenet", endpoint: "a", method: "blockNumber" }]
        ])
        expect(JSON.stringify(spans.map((span) => [span.name, [...span.attributes]]))).not.toContain("secret-key")
      })
    )
  })

  it.effect("sends no params member when params encode to undefined", () => {
    const { bodies, run } = setup({ a: { blockNumber: head(1) } })
    return run((rpc) => rpc.blockNumber).pipe(Effect.map(() => {
      expect(bodies).toStrictEqual([
        { jsonrpc: "2.0", id: 1, method: "chainId" },
        { jsonrpc: "2.0", id: 1, method: "blockNumber", params: [] }
      ])
    }))
  })

  it.effect("reads the body with parseBody, bigint error codes included", () => {
    // every integer as a bigint, like Solana's u64-safe parse
    const parseBody = (text: string): Schema.Json | bigint =>
      JSON.parse(text, (_key, value) => Number.isInteger(value) ? BigInt(value) : value)
    const { calls, run } = setup({
      a: { blockNumber: () => ({ error: { code: -32005, message: "limit exceeded" } }) },
      b: { blockNumber: () => ({ error: { code: -32602, message: "invalid params" } }) }
    }, { parseBody })
    return run((rpc) => Effect.flip(rpc.blockNumber)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, code: -32005, endpoint: "a" })
      assert.instanceOf(error.cause, AggregateError)
      expect(error.cause.errors).toMatchObject([{ reason: { _tag: "Unavailable" }, code: -32005 }, { code: -32602 }])
      expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId", "b:blockNumber"])
    }))
  })

  it.effect("skips a lagging endpoint and remembers heads", () => {
    const range = () => ({ result: [1] })
    const { calls, run } = setup({
      a: { blockNumber: head(15), getRange: range },
      b: { blockNumber: head(30), getRange: range }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getRange(20)).toStrictEqual([1])
        expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId", "b:blockNumber", "b:getRange"])
        calls.length = 0
        yield* rpc.getRange(12)
        // a's known head 15 covers block 12: no blockNumber
        expect(calls).toStrictEqual(["a:getRange"])
      })
    )
  })

  it.effect("returns Lagging when no endpoint reached toBlock", () =>
    setup({ a: { blockNumber: head(15) } }).run((rpc) => Effect.flip(rpc.getRange(20))).pipe(
      Effect.map((error) => {
        expect(error).toMatchObject({
          reason: { _tag: "Lagging", head: BigInt(15), toBlock: BigInt(20) },
          method: "getRange",
          endpoint: "a"
        })
        assert.instanceOf(error.cause, Error)
        expect(error.cause.message).toBe("head 15 is below toBlock 20")
      })
    ))

  it.effect("finds a cursor's endpoint and fails an unknown one without a request", () => {
    const { calls, run } = setup({ a: {}, b: {} })
    return run((rpc) =>
      Effect.gen(function*() {
        expect((yield* rpc.engine.endpointOf("getRange", { endpoint: "b" })).name).toBe("b")
        const error = yield* Effect.flip(rpc.engine.endpointOf("getRange", { endpoint: "gone" }))
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, method: "getRange", endpoint: "gone" })
        expect(calls).toStrictEqual([])
      })
    )
  })

  it.effect("withCursor pins a cursor to its endpoint and falls back without one", () => {
    const { calls, run } = setup({ a: { blockNumber: () => ({ error: { code: -32602, message: "bad" } }) }, b: {} })
    return run((rpc) =>
      Effect.gen(function*() {
        const blockNumberOn = (endpoint: typeof rpc.engine.endpoints[number]) =>
          rpc.engine.call(endpoint, blockNumberMethod, [])
        yield* Effect.flip(rpc.engine.withCursor("blockNumber", { endpoint: "a" }, blockNumberOn))
        expect(calls).toStrictEqual(["a:chainId", "a:blockNumber"])
        calls.length = 0
        yield* Effect.flip(rpc.engine.withCursor("blockNumber", undefined, blockNumberOn))
        expect(calls).toStrictEqual(["a:blockNumber", "b:chainId", "b:blockNumber"])
      })
    )
  })

  it.effect("head records the latest head and dies without a latest method", () =>
    Effect.gen(function*() {
      const recorded = yield* setup({ a: { blockNumber: head(42) } }).run(({ engine }) =>
        engine.head(engine.endpoints[0]).pipe(Effect.andThen(Ref.get(engine.endpoints[0].head)))
      )
      expect(recorded).toBe(BigInt(42))
      const exit = yield* setup({ a: {} }, { latest: false }).run(({ engine }) =>
        Effect.exit(engine.head(engine.endpoints[0]))
      )
      assert.isTrue(Exit.hasDies(exit))
    }))
})

// the engine's metrics as sorted `name attribute=value... count` lines, from a fresh registry around `effect`
const metricsOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function*() {
    yield* Effect.exit(effect)
    const snapshots = (yield* Metric.snapshot).filter((snapshot) => snapshot.id.startsWith("effect_blockchain_rpc_"))
    // no attribute holds the URL
    expect(JSON.stringify(snapshots.map((snapshot) => snapshot.attributes))).not.toMatch(/rpc\.test|secret-key/)
    return snapshots.flatMap((snapshot) =>
      snapshot.type === "Counter" || snapshot.type === "Histogram"
        ? [
          [
            snapshot.id.replace("effect_blockchain_rpc_", ""),
            ...Object.entries(snapshot.attributes ?? {}).map(([key, value]) => `${key}=${value}`).sort(),
            snapshot.state.count
          ].join(" ")
        ]
        : []
    ).sort()
  }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))

describe("JsonRpc metrics", () => {
  const request = (endpoint: string, method: string, outcome: string) =>
    `endpoint=${endpoint} method=${method} network=Fakenet outcome=${outcome}`
  const durationOf = (endpoint: string, method: string, outcome: string) =>
    `request_duration ${request(endpoint, method, outcome)} time_unit=milliseconds 1`

  it.effect("counts and times each request by outcome success", () =>
    metricsOf(setup({ a: { blockNumber: head(1) } }).run((rpc) => rpc.blockNumber)).pipe(Effect.map((lines) => {
      expect(lines).toStrictEqual([
        durationOf("a", "blockNumber", "success"),
        durationOf("a", "chainId", "success"),
        `requests_total ${request("a", "blockNumber", "success")} 1`,
        `requests_total ${request("a", "chainId", "success")} 1`
      ])
    })))

  it.effect("records a failure's reason tag as the outcome", () =>
    metricsOf(failure(() => ({ error: { code: -32001, message: "pruned" } }))).pipe(Effect.map((lines) => {
      expect(lines).toStrictEqual([
        durationOf("a", "blockNumber", "Pruned"),
        durationOf("a", "chainId", "success"),
        `requests_total ${request("a", "blockNumber", "Pruned")} 1`,
        `requests_total ${request("a", "chainId", "success")} 1`
      ])
    })))

  it.effect("counts a fallback from the failed endpoint with its reason", () =>
    metricsOf(setup({ a: { blockNumber: down }, b: { blockNumber: head(7) } }).run((rpc) => rpc.blockNumber)).pipe(
      Effect.map((lines) => {
        expect(lines).toStrictEqual([
          `fallbacks_total ${request("a", "blockNumber", "Unavailable")} 1`,
          durationOf("a", "blockNumber", "Unavailable"),
          durationOf("a", "chainId", "success"),
          durationOf("b", "blockNumber", "success"),
          durationOf("b", "chainId", "success"),
          `requests_total ${request("a", "blockNumber", "Unavailable")} 1`,
          `requests_total ${request("a", "chainId", "success")} 1`,
          `requests_total ${request("b", "blockNumber", "success")} 1`,
          `requests_total ${request("b", "chainId", "success")} 1`
        ])
      })
    ))
})

describe("JsonRpc reasons", () => {
  it("isTransient is true for Unavailable, InvalidResponse and Lagging only", () => {
    const reasons = [
      new JsonRpc.Unavailable({ status: 503 }),
      new JsonRpc.InvalidResponse(),
      new JsonRpc.Lagging({ head: BigInt(1), toBlock: BigInt(2) }),
      new JsonRpc.Pruned(),
      new JsonRpc.Rejected(),
      new JsonRpc.WrongNetwork({ expected: "a", actual: "b" })
    ]
    expect(reasons.filter(JsonRpc.isTransient).map((reason) => reason._tag)).toStrictEqual([
      "Unavailable",
      "InvalidResponse",
      "Lagging"
    ])
  })

  it.effect("catchReason matches a chain error's reason and keeps the others", () => {
    const fail = (reason: JsonRpc.Reason) =>
      Effect.fail(new FakeRpcError({ reason, method: "getRange", endpoint: "a", cause: new Error("no") }))
    const recover = (reason: JsonRpc.Reason) =>
      fail(reason).pipe(Effect.catchReason("FakeRpcError", "Pruned", () => Effect.succeed("pruned")), Effect.flip)
    return Effect.gen(function*() {
      expect(yield* Effect.flip(recover(new JsonRpc.Pruned()))).toBe("pruned")
      expect(yield* recover(new JsonRpc.Rejected())).toMatchObject({ reason: { _tag: "Rejected" }, endpoint: "a" })
    })
  })

  it.effect("withFallback fails with a single endpoint's error as is", () =>
    setup({ a: { blockNumber: down } }).run((rpc) => Effect.flip(rpc.blockNumber)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Unavailable", status: 503 }, code: 503, endpoint: "a" })
      expect(error.cause).not.toBeInstanceOf(AggregateError)
    })))

  describe("withFallback reports the last transient reason", () => {
    const pruned = () => ({ error: { code: -32001, message: "pruned" } })
    const rejected = () => ({ error: { code: -32602, message: "invalid params" } })
    const reported = (nodes: Record<string, Node>) =>
      setup(nodes).run((rpc) => Effect.flip(rpc.blockNumber)).pipe(
        Effect.map((error) => {
          assert.instanceOf(error.cause, AggregateError)
          expect(error.cause.errors).toMatchObject(Object.keys(nodes).map((endpoint) => ({ endpoint })))
          return error
        })
      )

    it.effect("over a later final reason", () =>
      Effect.map(reported({ a: { blockNumber: down }, b: { blockNumber: pruned } }), (error) => {
        expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, endpoint: "a", code: 503 })
      }))

    it.effect("over an earlier final reason", () =>
      Effect.map(reported({ a: { blockNumber: pruned }, b: { blockNumber: down } }), (error) => {
        expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, endpoint: "b", code: 503 })
      }))

    it.effect("and the last final reason when none is transient", () =>
      Effect.gen(function*() {
        expect(yield* reported({ a: { blockNumber: pruned }, b: { blockNumber: pruned } })).toMatchObject({
          reason: { _tag: "Pruned" },
          endpoint: "b",
          code: -32001
        })
        expect(yield* reported({ a: { blockNumber: rejected }, b: { blockNumber: rejected } })).toMatchObject({
          reason: { _tag: "Rejected" },
          endpoint: "b",
          code: -32602
        })
      }))
  })

  it.effect("withFallback only tries the endpoints it is given", () => {
    const { calls, run } = setup({ a: { blockNumber: head(1) }, b: { blockNumber: down }, c: { blockNumber: head(3) } })
    return run(({ engine }) => {
      const [, b, c] = engine.endpoints
      return engine.withFallback((endpoint) => engine.call(endpoint, blockNumberMethod, []), [b, c])
    }).pipe(Effect.map((block) => {
      expect(block).toBe(3)
      expect(calls).toStrictEqual(["b:chainId", "b:blockNumber", "c:chainId", "c:blockNumber"])
    }))
  })

  it.effect("withFallback stops on WrongNetwork without an aggregate", () => {
    const { calls, run } = setup({ a: { chainId: () => ({ result: "fake-2" }) }, b: { blockNumber: head(1) } })
    return run((rpc) => Effect.flip(rpc.blockNumber)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "WrongNetwork", actual: "fake-2" }, endpoint: "a" })
      expect(error.cause).not.toBeInstanceOf(AggregateError)
      expect(calls).toStrictEqual(["a:chainId"])
    }))
  })

  it.effect("withFallback stops on WrongNetwork after other failures, aggregating them", () => {
    const { calls, run } = setup({
      a: { blockNumber: down },
      b: { chainId: () => ({ result: "fake-2" }) },
      c: { blockNumber: head(1) }
    })
    return run((rpc) => Effect.flip(rpc.blockNumber)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Unavailable" }, endpoint: "a" })
      assert.instanceOf(error.cause, AggregateError)
      expect(error.cause.errors).toMatchObject([{ endpoint: "a" }, { endpoint: "b" }])
      expect(calls).toStrictEqual(["a:chainId", "a:blockNumber", "b:chainId"])
    }))
  })

  it.effect("parses each reply once", () => {
    const parsed: Array<string> = []
    const parseBody = (text: string): Schema.Json => {
      parsed.push(text)
      return JSON.parse(text)
    }
    const { calls, run } = setup({ a: { blockNumber: head(7) } }, { parseBody })
    return run((rpc) => rpc.blockNumber).pipe(Effect.map((block) => {
      expect(block).toBe(7)
      expect(parsed).toHaveLength(calls.length)
    }))
  })

  it("method returns its method", () => {
    expect(JsonRpc.method(blockNumberMethod)).toBe(blockNumberMethod)
  })

  it("errorsOf lists each endpoint's error in order, each after its cause", () => {
    const [a, b, c] = [new Error("a"), new Error("b", { cause: new Error("c") }), "not an error"]
    const last = new Error("last", { cause: new AggregateError([a, b, c]) })
    expect(JsonRpc.errorsOf(last).map((error) => error.message)).toStrictEqual(["a", "c", "b", "last"])
    expect(JsonRpc.errorsOf(undefined)).toStrictEqual([])
  })
})
