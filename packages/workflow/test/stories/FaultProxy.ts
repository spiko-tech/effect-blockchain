// A JSON-RPC provider that fails, for tests: an HTTP server of `node:http` in front of the JSON-RPC endpoint of a
// node. It forwards every request unchanged until a test scripts a fault for a method, or makes it answer as a node
// that stopped following the chain. It knows no chain: the methods a stale node answers differently are given to
// `start`. `Provider.ts` puts it in front of the node of a world.
//
// A batch is answered entry by entry. A fault that ends the HTTP exchange (`Drop`, `LoseAnswer`, `Status`) of one entry
// ends the exchange of its whole batch. The results a stale view replays went through `JSON.parse`: an integer above
// 2^53 would be rounded.
import * as http from "node:http"
import type * as net from "node:net"

export interface Request {
  readonly method: string
  readonly params: unknown
}

// `Close`: the socket is closed without an answer, a transport error for the client. `Hang`: nothing is answered and
// the socket stays open, so the client waits for its own timeout
export type Silence = "Close" | "Hang"

// a JSON-RPC error object, with the members a provider adds to it
export interface ErrorObject {
  readonly code: number
  readonly message: string
  readonly [member: string]: unknown
}

export type Fault =
  // the node receives the request and does the work, and its answer never reaches the client
  | { readonly _tag: "LoseAnswer"; readonly how: Silence }
  // the node never receives the request
  | { readonly _tag: "Drop"; readonly how: Silence }
  // An HTTP status in place of the answer of the node, which receives nothing. `body` is sent as JSON when it is
  // given, and the body is empty otherwise
  | {
    readonly _tag: "Status"
    readonly status: number
    readonly body?: unknown
    readonly headers?: Readonly<Record<string, string>> | undefined
  }
  // A JSON-RPC error object in place of the answer of the node, which receives nothing: in a reply of status 200, or
  // of `status`
  | {
    readonly _tag: "Error"
    readonly error: ErrorObject
    readonly status?: number | undefined
  }
  // the request is forwarded `millis` later
  | { readonly _tag: "Delay"; readonly millis: number }

// A fault for the requests of `method`, or of every method with `"*"`. It leaves the first `skip` matching requests
// alone, then applies to the next `times`: to every later one when `times` is not given
export interface Rule {
  readonly method: string
  readonly fault: Fault
  readonly skip?: number | undefined
  readonly times?: number | undefined
}

// The frozen answer of another request, for a stale answer that carries the head: the last answer the node gave to it
// before the freeze, or its first answer after it
export type Frozen = (method: string, params?: unknown) => Promise<unknown>

// the JSON-RPC error a stale node answers for what it never saw, on a chain whose nodes answer an error and no `null`
export class ErrorReply {
  readonly error: ErrorObject
  constructor(error: ErrorReply["error"]) {
    this.error = error
  }
}

// How a node that stopped following the chain answers one method.
//
// - `Frozen`: the answer the node gave to the same params before it stopped. A request of the `freeze` list is asked
//   when the view freezes, as the head. Any other one that was never answered before is asked once, after the freeze.
// - `atHead`: the node answers the request with other params, the ones that read the state at the frozen head, as
//   the sequence of an account. It gives an `ErrorReply` for a block the stale node has not reached.
// - `stamped`: as `Frozen`, for an answer that carries the head of the node: the function gives it the frozen head.
// - `unknown`: as `Frozen` when the request was answered before the node stopped, and otherwise the result a node
//   gives for what it never saw, as a transaction sent since, or its `ErrorReply`
export type Stale =
  | "Frozen"
  | { readonly atHead: (frozen: Frozen, request: Request) => unknown | Promise<unknown> }
  | { readonly unknown: (frozen: Frozen, request: Request) => unknown | Promise<unknown> }
  | { readonly stamped: (frozen: Frozen, result: unknown) => unknown | Promise<unknown> }

// Which view answers the requests of the methods `stale` names. `Live`: the node. `Stale`: the frozen view.
// `Alternate`: one or the other for each request, as two nodes behind a load balancer, in an order that is the same
// on every run. A strict alternation would give each read of a client that polls with an even number of requests the
// same view for ever
export type View = "Live" | "Stale" | "Alternate"

// One JSON-RPC request the proxy received. `forwarded`: the node received it. `answered`: the client got an answer of
// the node, live or frozen
export interface Received {
  readonly method: string
  readonly forwarded: boolean
  readonly answered: boolean
  readonly fault: Fault["_tag"] | undefined
  readonly view: "Live" | "Stale"
}

export interface Proxy {
  // where a client sends its requests: the path and the query of the upstream URL, on the port of the proxy
  readonly url: string
  readonly script: (rule: Rule) => void
  // From now on the requests of the `stale` methods are answered by `view`. `Stale` and `Alternate` freeze the view
  // at the first call that leaves `Live`, which asks the node the requests of `freeze`: `first` is the view that
  // answers the next read of `Alternate`. With `only`, the frozen view answers these methods alone, and the node the
  // other ones: two nodes behind one URL, each read going to one of them
  readonly show: (view: View, first?: "Live" | "Stale", only?: ReadonlyArray<string>) => Promise<void>
  // Removes every rule, shows the node again, forgets the frozen answers and the requests received, and closes the
  // sockets left hanging
  readonly reset: () => void
  readonly received: () => ReadonlyArray<Received>
  readonly close: () => Promise<void>
}

interface Entry {
  readonly id?: unknown
  readonly method: string
  readonly params?: unknown
}

const isEntry = (value: unknown): value is Entry =>
  typeof value === "object" && value !== null && "method" in value && typeof value.method === "string"

// No params, `null`, an empty list and an empty object are one request: a client sends any of them for a method that
// takes none, and the head a view freezes must be the one it answers whichever the client sends
const keyOf = (method: string, params: unknown) =>
  `${method} ${
    params === undefined || params === null || (typeof params === "object" && Object.keys(params).length === 0)
      ? ""
      : JSON.stringify(params)
  }`

const read = (request: http.IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => resolve(Buffer.concat(chunks)))
    request.on("error", reject)
  })

const sleep = (millis: number) => new Promise((resolve) => setTimeout(resolve, millis))

export const start = async (options: {
  // the JSON-RPC URL of the node
  readonly upstream: string
  // the methods a stale node answers differently from the node, and how
  readonly stale?: Readonly<Record<string, Stale>> | undefined
  // the reads of the head the proxy asks the node when the view freezes, with the params the client sends
  readonly freeze?: ReadonlyArray<{ readonly method: string; readonly params?: unknown }> | undefined
}): Promise<Proxy> => {
  const upstream = new URL(options.upstream)
  const stale = options.stale ?? {}
  const rules: Array<{ readonly rule: Rule; seen: number }> = []
  const hanging = new Set<net.Socket>()
  const sockets = new Set<net.Socket>()
  let received: Array<Received> = []
  let view: View = "Live"
  let next: "Live" | "Stale" = "Live"
  let only: ReadonlyArray<string> | undefined
  // the state of the generator that orders the views of `Alternate`: mulberry32, seeded by `show`
  let state = 0
  const random = () => {
    state = (state + 0x6D2B79F5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  // the last answer of the node to each request of a `stale` method, and the answers of the frozen view
  const latest = new Map<string, unknown>()
  let frozen = new Map<string, unknown>()

  const post = (path: string, body: string | Buffer, headers: Record<string, string>) =>
    fetch(new URL(path, upstream), {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : new Uint8Array(body)
    })

  // the answer of the node to one entry, as the node gives it
  const forward = async (path: string, entry: Entry): Promise<unknown> => {
    const response = await post(path, JSON.stringify(entry), { "content-type": "application/json" })
    return await response.json()
  }

  const remember = (entry: Entry, reply: unknown) => {
    if (stale[entry.method] === undefined) return
    if (typeof reply !== "object" || reply === null || !("result" in reply)) return
    latest.set(keyOf(entry.method, entry.params), reply.result)
  }

  // the result of the frozen view for a request the node answered before the freeze, or answers now for the first time
  const frozenOf = (path: string): Frozen => async (method, params) => {
    const key = keyOf(method, params)
    if (frozen.has(key)) return frozen.get(key)
    const reply = await forward(path, { jsonrpc: "2.0", id: 1, method, params } as Entry)
    if (typeof reply !== "object" || reply === null || !("result" in reply)) {
      throw new Error(`the node answered no result to ${method} for the frozen view`)
    }
    if (!frozen.has(key)) frozen.set(key, reply.result)
    return frozen.get(key)
  }

  const staleResult = async (path: string, entry: Entry, how: Stale): Promise<unknown> => {
    const key = keyOf(entry.method, entry.params)
    if (typeof how === "object" && "stamped" in how) {
      return await how.stamped(frozenOf(path), await frozenOf(path)(entry.method, entry.params))
    }
    if (frozen.has(key)) return frozen.get(key)
    if (how === "Frozen") return await frozenOf(path)(entry.method, entry.params)
    const request = { method: entry.method, params: entry.params }
    if ("unknown" in how) return await how.unknown(frozenOf(path), request)
    const params = await how.atHead(frozenOf(path), request)
    if (params instanceof ErrorReply) return params
    const reply = await forward(path, { jsonrpc: "2.0", id: 1, method: entry.method, params } as Entry)
    if (typeof reply === "object" && reply !== null && "error" in reply) {
      return new ErrorReply(reply.error as ErrorReply["error"])
    }
    return (reply as { readonly result?: unknown }).result
  }

  // the rule that applies to this request, each matching rule having counted it
  const faultOf = (method: string): Fault | undefined => {
    let found: Fault | undefined
    for (const each of rules) {
      if (each.rule.method !== "*" && each.rule.method !== method) continue
      const index = each.seen++
      const skip = each.rule.skip ?? 0
      if (index < skip || (each.rule.times !== undefined && index >= skip + each.rule.times)) continue
      found ??= each.rule.fault
    }
    return found
  }

  const viewOf = (method: string): "Live" | "Stale" => {
    if (stale[method] === undefined || view === "Live") return "Live"
    if (only !== undefined && !only.includes(method)) return "Live"
    if (view === "Stale") return "Stale"
    const answering = next
    next = random() < 0.5 ? "Live" : "Stale"
    return answering
  }

  const silence = (response: http.ServerResponse, how: Silence) => {
    const socket = response.socket
    if (socket === null) return
    if (how === "Close") return void socket.destroy()
    hanging.add(socket)
  }

  const handle = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    const path = request.url ?? "/"
    const body = await read(request)
    const headers = { "content-type": request.headers["content-type"] ?? "application/json" }
    const relay = async () => {
      const answer = await post(path, body, headers)
      const text = await answer.text()
      response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" })
      response.end(text)
      return text
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(body.toString("utf8"))
    } catch {
      parsed = undefined
    }
    const entries = Array.isArray(parsed) ? parsed : [parsed]
    if (request.method !== "POST" || entries.length === 0 || !entries.every(isEntry)) return void (await relay())

    const decided = entries.map((entry) => ({ entry, fault: faultOf(entry.method), view: viewOf(entry.method) }))
    const log = (each: typeof decided[number], forwarded: boolean, answered: boolean) =>
      void received.push({
        method: each.entry.method,
        forwarded,
        answered,
        fault: each.fault?._tag,
        view: each.view
      })
    const delay = Math.max(0, ...decided.map(({ fault }) => fault?._tag === "Delay" ? fault.millis : 0))
    if (delay > 0) await sleep(delay)

    const ending = decided.map(({ fault }) => fault).find((fault) =>
      fault?._tag === "Drop" || fault?._tag === "LoseAnswer" || fault?._tag === "Status"
    )
    if (ending?._tag === "Drop") {
      for (const each of decided) log(each, false, false)
      return silence(response, ending.how)
    }
    if (ending?._tag === "LoseAnswer") {
      const answer = await post(path, body, headers)
      await answer.arrayBuffer()
      for (const each of decided) log(each, true, false)
      return silence(response, ending.how)
    }
    if (ending?._tag === "Status") {
      for (const each of decided) log(each, false, false)
      response.writeHead(ending.status, { "content-type": "application/json", ...ending.headers })
      return void response.end(ending.body === undefined ? "" : JSON.stringify(ending.body))
    }

    // nothing to change: the bytes of the node go back as they are
    if (decided.every(({ fault, view }) => (fault === undefined || fault._tag === "Delay") && view === "Live")) {
      const text = await relay()
      for (const each of decided) log(each, true, true)
      try {
        const replies: unknown = JSON.parse(text)
        const list = Array.isArray(replies) ? replies : [replies]
        for (const { entry } of decided) {
          remember(entry, list.length === 1 ? list[0] : list.find((reply) => isReplyTo(reply, entry)))
        }
      } catch {
        // an answer that is no JSON is remembered by no view
      }
      return
    }

    let status = 200
    const replies = await Promise.all(decided.map(async (each) => {
      const { entry, fault } = each
      if (fault?._tag === "Error") {
        log(each, false, false)
        status = fault.status ?? status
        return { jsonrpc: "2.0", id: entry.id ?? null, error: fault.error }
      }
      const how = stale[entry.method]
      if (each.view === "Stale" && how !== undefined) {
        log(each, false, true)
        const result = await staleResult(path, entry, how)
        return result instanceof ErrorReply
          ? { jsonrpc: "2.0", id: entry.id ?? null, error: result.error }
          : { jsonrpc: "2.0", id: entry.id ?? null, result }
      }
      const reply = await forward(path, entry)
      log(each, true, true)
      remember(entry, reply)
      return reply
    }))
    response.writeHead(status, { "content-type": "application/json" })
    response.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]))
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch(() => {
      // the node did not answer: neither does the provider
      response.socket?.destroy()
    })
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => {
      sockets.delete(socket)
      hanging.delete(socket)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("the proxy listens on no port")

  const release = () => {
    for (const socket of hanging) socket.destroy()
    hanging.clear()
  }

  return {
    url: `http://127.0.0.1:${address.port}${upstream.pathname}${upstream.search}`,
    script: (rule) => void rules.push({ rule, seen: 0 }),
    show: async (shown, first = "Live", methods) => {
      if (view === "Live" && shown !== "Live") {
        // A read of the state the node answered before now may be older than the head that freezes: an `atHead` method
        // is asked again at that head
        const answers = new Map(
          [...latest].filter(([key]) => {
            const how = stale[key.slice(0, key.indexOf(" "))]
            return !(typeof how === "object" && "atHead" in how)
          })
        )
        for (const { method, params } of options.freeze ?? []) {
          const reply = await forward(
            upstream.pathname + upstream.search,
            { jsonrpc: "2.0", id: 1, method, params } as Entry
          )
          if (typeof reply !== "object" || reply === null || !("result" in reply)) {
            throw new Error(`the node answered no result to ${method} when the view froze`)
          }
          answers.set(keyOf(method, params), reply.result)
        }
        frozen = answers
      }
      if (shown === "Live") frozen = new Map()
      view = shown
      next = first
      only = methods
      state = first === "Live" ? 1 : 2
    },
    reset: () => {
      rules.length = 0
      view = "Live"
      next = "Live"
      only = undefined
      frozen = new Map()
      latest.clear()
      received = []
      release()
    },
    received: () => received,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      })
  }
}

const isReplyTo = (reply: unknown, entry: Entry) =>
  typeof reply === "object" && reply !== null && "id" in reply && reply.id === entry.id
