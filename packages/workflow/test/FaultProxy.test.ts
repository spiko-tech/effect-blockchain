import { describe, expect, it } from "@effect/vitest"
import * as http from "node:http"
import * as FaultProxy from "./stories/FaultProxy.ts"

// A node of one account: `head` and `count` move with `mine`, `known` answers whether a transaction was mined, and
// `countAt` reads the count at a block, with an error past the head
const makeNode = async () => {
  const state = {
    head: 10,
    count: 3,
    early: 3,
    mined: new Set<string>(),
    requests: [] as Array<string>,
    bodies: [] as Array<string>
  }
  const answer = (entry: { readonly id: unknown; readonly method: string; readonly params?: any }) => {
    state.requests.push(entry.method)
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: entry.id, result })
    switch (entry.method) {
      case "head":
        return reply(state.head)
      case "count":
        return reply(state.count)
      case "countAt":
        return entry.params[0] > state.head
          ? { jsonrpc: "2.0", id: entry.id, error: { code: -32000, message: "header not found" } }
          : reply(entry.params[0] >= 11 ? 4 : state.early)
      case "known":
        return reply(state.mined.has(entry.params[0]) ? { block: state.head } : null)
      case "stamped":
        return reply({ value: state.count, head: state.head })
      default:
        return reply(`${entry.method} done`)
    }
  }
  const server = http.createServer((request, response) => {
    const chunks: Array<Buffer> = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8")
      state.bodies.push(`${request.url} ${body}`)
      const parsed = JSON.parse(body)
      response.writeHead(200, { "content-type": "application/json" })
      // the spaces tell the bytes of the node from an answer the proxy wrote
      response.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed), null, 1))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("the node listens on no port")
  return {
    url: `http://127.0.0.1:${address.port}/rpc?key=secret`,
    state,
    mine: (hash: string) => {
      state.head += 1
      state.count += 1
      state.mined.add(hash)
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

const entry = (method: string, params?: unknown, id: unknown = 1) => ({ jsonrpc: "2.0", id, method, params })

interface Scene {
  readonly node: Awaited<ReturnType<typeof makeNode>>
  readonly proxy: FaultProxy.Proxy
  readonly send: (body: unknown, signal?: AbortSignal) => Promise<Response>
  readonly call: (method: string, params?: unknown) => Promise<any>
}

// A node and a proxy of its own for each test: the tests of a file run at the same time
const scene = (run: (scene: Scene) => Promise<void>) => async () => {
  const node = await makeNode()
  const proxy = await FaultProxy.start({
    upstream: node.url,
    freeze: [{ method: "head" }],
    stale: {
      head: "Frozen",
      count: "Frozen",
      countAt: {
        atHead: async (frozen, { params }) => {
          const [block] = params as [number]
          return block > Number(await frozen("head"))
            ? new FaultProxy.ErrorReply({ code: 24, message: "no block" })
            : params
        }
      },
      known: { unknown: () => null },
      stamped: { stamped: async (frozen, result) => ({ ...(result as object), head: await frozen("head") }) }
    }
  })
  const send: Scene["send"] = (body, signal) =>
    fetch(proxy.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal })
    })
  try {
    await run({ node, proxy, send, call: async (method, params) => await (await send(entry(method, params))).json() })
  } finally {
    await proxy.close()
    await node.close()
  }
}

describe("FaultProxy", () => {
  it(
    "forwards a request unchanged, to the path and the query of the node, and relays its bytes",
    scene(async ({ node, proxy, send }) => {
      const response = await send(entry("anything", ["a"], "id-7"))
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(
        JSON.stringify({ jsonrpc: "2.0", id: "id-7", result: "anything done" }, null, 1)
      )
      expect(node.state.bodies).toStrictEqual([`/rpc?key=secret ${JSON.stringify(entry("anything", ["a"], "id-7"))}`])
      expect(new URL(proxy.url).search).toBe("?key=secret")
      expect(proxy.received()).toStrictEqual([
        { method: "anything", forwarded: true, answered: true, fault: undefined, view: "Live" }
      ])
    })
  )

  it(
    "answers an HTTP status in place of the node, for the calls a rule counts",
    scene(async ({ node, proxy, send }) => {
      proxy.script({ method: "send", fault: { _tag: "Status", status: 429 }, skip: 1, times: 2 })
      proxy.script({
        method: "read",
        fault: { _tag: "Status", status: 503, body: { down: true }, headers: { "retry-after": "1" } }
      })
      const statuses = []
      for (let index = 0; index < 4; index++) statuses.push((await send(entry("send"))).status)
      expect(statuses).toStrictEqual([200, 429, 429, 200])
      const read = await send(entry("read"))
      expect([read.status, read.headers.get("retry-after"), await read.json()]).toStrictEqual([503, "1", {
        down: true
      }])
      expect(node.state.requests).toStrictEqual(["send", "send"])
      expect(proxy.received().filter(({ fault }) => fault === "Status")).toHaveLength(3)
    })
  )

  it(
    "answers a JSON-RPC error object, in a reply of status 200 or of the status given",
    scene(async ({ node, proxy, send }) => {
      proxy.script({ method: "send", fault: { _tag: "Error", error: { code: -32005, message: "limit" } }, times: 1 })
      proxy.script({
        method: "send",
        fault: { _tag: "Error", error: { code: 429, event: -33200, message: "Too Many Requests" }, status: 429 },
        skip: 1,
        times: 1
      })
      const first = await send(entry("send", [], 4))
      expect([first.status, await first.json()]).toStrictEqual([
        200,
        { jsonrpc: "2.0", id: 4, error: { code: -32005, message: "limit" } }
      ])
      const second = await send(entry("send", [], 5))
      expect([second.status, await second.json()]).toStrictEqual([
        429,
        { jsonrpc: "2.0", id: 5, error: { code: 429, event: -33200, message: "Too Many Requests" } }
      ])
      expect(node.state.requests).toStrictEqual([])
    })
  )

  it(
    "closes the socket without forwarding, or after the node did the work",
    scene(async ({ node, proxy, send }) => {
      proxy.script({ method: "send", fault: { _tag: "Drop", how: "Close" }, times: 1 })
      proxy.script({ method: "send", fault: { _tag: "LoseAnswer", how: "Close" }, skip: 1, times: 1 })
      await expect(send(entry("send"))).rejects.toThrow()
      expect(node.state.requests).toStrictEqual([])
      await expect(send(entry("send"))).rejects.toThrow()
      expect(node.state.requests).toStrictEqual(["send"])
      expect(proxy.received()).toStrictEqual([
        { method: "send", forwarded: false, answered: false, fault: "Drop", view: "Live" },
        { method: "send", forwarded: true, answered: false, fault: "LoseAnswer", view: "Live" }
      ])
    })
  )

  it(
    "answers nothing and keeps the socket open until the client gives up or the proxy is reset",
    scene(async ({ call, node, proxy, send }) => {
      proxy.script({ method: "send", fault: { _tag: "Drop", how: "Hang" } })
      const held = async (requests: number) => {
        while (proxy.received().length < requests) await new Promise((resolve) => setTimeout(resolve, 5))
      }
      // the client gives up on a request the proxy holds: one it has not received yet would prove nothing
      const client = new AbortController()
      const abandoned = send(entry("send"), client.signal).then(() => "answered", () => "abandoned")
      await held(1)
      await new Promise((resolve) => setTimeout(resolve, 50))
      client.abort()
      expect(await abandoned).toBe("abandoned")
      const pending = send(entry("send")).then(() => "answered", () => "closed")
      // the reset closes the socket of a request the proxy holds: one it has not received yet would be answered
      await held(2)
      proxy.reset()
      expect(await pending).toBe("closed")
      expect(node.state.requests).toStrictEqual([])
      expect((await call("send")).result).toBe("send done")
    })
  )

  it(
    "forwards a delayed request later",
    scene(async ({ call, proxy }) => {
      proxy.script({ method: "send", fault: { _tag: "Delay", millis: 80 }, times: 1 })
      const started = Date.now()
      expect((await call("send")).result).toBe("send done")
      expect(Date.now() - started).toBeGreaterThanOrEqual(75)
    })
  )

  it(
    "answers a batch entry by entry, and ends the exchange of the whole batch on a fault that ends one",
    scene(async ({ node, proxy, send }) => {
      const batch = [entry("head", undefined, 1), entry("send", ["0x1"], 2), entry("count", undefined, 3)]
      const untouched = await send(batch)
      expect(await untouched.text()).toBe(JSON.stringify(
        [
          { jsonrpc: "2.0", id: 1, result: 10 },
          { jsonrpc: "2.0", id: 2, result: "send done" },
          { jsonrpc: "2.0", id: 3, result: 3 }
        ],
        null,
        1
      ))
      proxy.script({ method: "send", fault: { _tag: "Error", error: { code: -32000, message: "refused" } }, times: 1 })
      expect(await (await send(batch)).json()).toStrictEqual([
        { jsonrpc: "2.0", id: 1, result: 10 },
        { jsonrpc: "2.0", id: 2, error: { code: -32000, message: "refused" } },
        { jsonrpc: "2.0", id: 3, result: 3 }
      ])
      proxy.script({ method: "send", fault: { _tag: "Status", status: 502 }, times: 1 })
      expect((await send(batch)).status).toBe(502)
      expect(node.state.requests).toStrictEqual(["head", "send", "count", "head", "count"])
    })
  )

  it(
    "answers as a node that stopped following the chain, then as the node again",
    scene(async ({ call, node, proxy }) => {
      expect((await call("count")).result).toBe(3)
      // the node answers a read of the state, which then changes before the freeze: the read is asked again at the head
      // that freezes, and not answered from before
      expect((await call("countAt", [10])).result).toBe(3)
      node.state.early = 7
      await proxy.show("Stale")
      node.mine("0xa")
      expect((await call("head")).result).toBe(10)
      // the head frozen is the one answered, however the client writes the params of a method that takes none
      expect((await call("head", {})).result).toBe(10)
      expect((await call("head", [])).result).toBe(10)
      // answered before the freeze
      expect((await call("count")).result).toBe(3)
      // asked at the frozen head, and refused past it
      expect((await call("countAt", [12])).error).toStrictEqual({ code: 24, message: "no block" })
      expect((await call("countAt", [10])).result).toBe(7)
      // never seen by the stale node
      expect((await call("known", ["0xa"])).result).toBe(null)
      // the answer of the node, with the frozen head
      expect((await call("stamped")).result).toStrictEqual({ value: 4, head: 10 })
      // a method the stale view does not name goes to the node
      expect((await call("send")).result).toBe("send done")
      expect(proxy.received().map(({ view }) => view)).toStrictEqual([
        "Live",
        "Live",
        "Stale",
        "Stale",
        "Stale",
        "Stale",
        "Stale",
        "Stale",
        "Stale",
        "Stale",
        "Live"
      ])
      await proxy.show("Live")
      expect((await call("head")).result).toBe(11)
      expect((await call("known", ["0xa"])).result).toStrictEqual({ block: 11 })
    })
  )

  it(
    "gives the frozen view some methods only, and alternates in the same order on every run",
    scene(async ({ call, node, proxy }) => {
      await proxy.show("Stale", undefined, ["known"])
      node.mine("0xa")
      expect((await call("head")).result).toBe(11)
      expect((await call("known", ["0xa"])).result).toBe(null)
      proxy.reset()

      node.state.head = 20
      const run = async (first: "Live" | "Stale") => {
        // the head freezes at 20 and the node moves to 21
        await proxy.show("Alternate", first)
        node.state.head = 21
        const heads = []
        for (let index = 0; index < 12; index++) heads.push((await call("head")).result)
        proxy.reset()
        node.state.head = 20
        return heads
      }
      const live = await run("Live")
      expect(live[0]).toBe(21)
      expect(new Set(live)).toStrictEqual(new Set([20, 21]))
      expect(await run("Live")).toStrictEqual(live)
      const stale = await run("Stale")
      expect(stale[0]).toBe(20)
      expect(new Set(stale)).toStrictEqual(new Set([20, 21]))
    })
  )
})
