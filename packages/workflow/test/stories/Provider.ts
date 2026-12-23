// A JSON-RPC provider between the workflow of a session and the node of its world: `withProxy` decorates the world of
// a real node, so that its chain layer sends the requests of the workflow to a `FaultProxy`, and its sessions script
// the faults of that provider. What the world itself asks its node (a block, funds, the truth a step reads) still goes
// to the node.
//
// A world takes part by reading `Current` when it opens a session: it gives the endpoints to its chain layer, and
// `Executions.make` gives the session its `provider`.
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Core from "./core/Story.ts"
import * as FaultProxy from "./FaultProxy.ts"
import * as World from "./World.ts"

// The JSON-RPC methods of a chain behind each role, and how a node that stopped following the chain answers its reads.
// `sequence` is empty on a chain without sequences. `prepare` holds the reads no other step sends, or the reason the
// world lacks `PrepareReads`
export interface Methods {
  readonly broadcast: ReadonlyArray<string>
  readonly sequence: ReadonlyArray<string>
  readonly prepare: ReadonlyArray<string> | { readonly absent: string }
  // the reads of one transaction by its hash
  readonly transaction: ReadonlyArray<string>
  // the reads of the head, of the sequence and of one transaction: `FaultProxy.Stale` tells the kinds apart
  readonly stale: Readonly<Record<string, FaultProxy.Stale>>
  // the reads of the head a lagging node answers as they were when it stopped, with the params the adapter sends
  readonly freeze: ReadonlyArray<{ readonly method: string; readonly params?: unknown }>
}

// what the chain layer of a proxied world is built with: short enough for a story to wait for a timeout
export interface Rpc {
  readonly timeout: Duration.Input
  readonly retries: number
  readonly retryDelay: Duration.Input
}

const absent = Effect.die(new Error("the world has no provider in front of its node"))

export const none: World.Provider = {
  endpoints: 0,
  requestsPerCall: 0,
  fail: () => absent,
  lag: () => absent,
  alternate: () => absent,
  recover: absent,
  received: () => []
}

// what a proxied world gives the sessions it opens
export interface Provider {
  // where the chain layer of the session sends the requests of the workflow, in order
  readonly endpoints: readonly [Endpoint, ...Array<Endpoint>]
  readonly rpc: Rpc
  readonly control: World.Provider
}

export interface Endpoint {
  readonly name: string
  readonly url: string
}

// the provider of the world that opens a session, `undefined` when nothing stands in front of its node
export const Current = Context.Reference<Provider | undefined>(
  "@effect-blockchain/workflow/test/stories/Provider/Current",
  { defaultValue: () => undefined }
)

type ProviderCapability = "ProviderFaults" | "StaleProvider" | "TwoEndpoints" | "PrepareReads" | "HeadInAnswers"

export interface Options {
  // the JSON-RPC URL of the node the world runs on
  readonly upstream: string
  // The upstream of a second endpoint, behind a proxy of its own: the same node, or a second node the world has.
  // Without it the chain layer has one endpoint, and the world lacks `TwoEndpoints`
  readonly second?: string | undefined
  readonly methods: Methods
  // why the world lacks `StaleProvider`, when the reads of its node cannot be frozen
  readonly stale?: { readonly absent: string } | undefined
  // `HeadInAnswers`, or what the node answers for a transaction it does not know
  readonly headInAnswers: true | { readonly absent: string }
  readonly rpc?: Partial<Rpc> | undefined
}

const methodsOf = (methods: Methods, role: World.ProviderRole): ReadonlyArray<string> => {
  switch (role) {
    case "Broadcast":
      return methods.broadcast
    case "Sequence":
      return methods.sequence
    case "Prepare":
      return "absent" in methods.prepare ? [] : methods.prepare
    case "Transaction":
      return methods.transaction
    case "Any":
      return ["*"]
  }
}

// The world of a real node with a provider in front of it. Its name says so, and it has `ProviderFaults`, with
// `StaleProvider` and `TwoEndpoints` unless the options give the reason it lacks them
export const withProxy = <Capability extends string>(
  world: Core.Definition<Capability | World.Capability, World.World>,
  options: Options
): Core.Definition<Capability | World.Capability, World.World> => {
  const rpc: Rpc = { timeout: "2 seconds", retries: 2, retryDelay: "50 millis", ...options.rpc }
  const decided: Record<ProviderCapability, string | undefined> = {
    ProviderFaults: undefined,
    StaleProvider: options.stale?.absent,
    TwoEndpoints: options.second === undefined
      ? "its chain layer has one endpoint: `second` of `Provider.withProxy` gives it another"
      : undefined,
    PrepareReads: "absent" in options.methods.prepare ? options.methods.prepare.absent : undefined,
    HeadInAnswers: options.headInAnswers === true ? undefined : options.headInAnswers.absent
  }
  const present = (Object.keys(decided) as Array<ProviderCapability>).filter((each) => decided[each] === undefined)
  const capabilities = new Set<Capability | World.Capability>([...world.capabilities, ...present])
  const reasons: Partial<Record<Capability | World.Capability, string>> = { ...world.absent, ...decided }
  for (const each of present) delete reasons[each]
  const name = `${world.name} behind a provider${options.second === undefined ? "" : " with two endpoints"}`
  const upstreams = [options.upstream, ...(options.second === undefined ? [] : [options.second])]

  const layer = Layer.effect(
    World.World,
    Effect.gen(function*() {
      const inner = yield* World.World
      const proxies = yield* Effect.forEach(upstreams, (upstream) =>
        Effect.acquireRelease(
          Effect.promise(() =>
            FaultProxy.start({ upstream, stale: options.methods.stale, freeze: options.methods.freeze })
          ),
          (proxy) => Effect.promise(() => proxy.close())
        ))
      const proxyOf = (endpoint = 0) => {
        const proxy = proxies[endpoint]
        if (proxy === undefined) throw new Error(`the provider has no endpoint ${endpoint + 1}`)
        return proxy
      }
      const [first, ...others] = proxies.map((proxy, index) => ({ name: `provider-${index + 1}`, url: proxy.url }))
      if (first === undefined) return yield* Effect.die(new Error("the provider has no endpoint"))
      const show = (view: FaultProxy.View, next?: "Live" | "Stale", only?: ReadonlyArray<string>) =>
        Effect.promise(async () => {
          for (const proxy of proxies) await proxy.show(view, next, only)
        })
      const reset = Effect.sync(() => {
        for (const proxy of proxies) proxy.reset()
      })
      const control: World.Provider = {
        endpoints: proxies.length,
        requestsPerCall: rpc.retries + 1,
        fail: (role, fault, { endpoint, times } = {}) =>
          Effect.sync(() => {
            for (const proxy of endpoint === undefined ? proxies : [proxyOf(endpoint)]) {
              for (const method of methodsOf(options.methods, role)) proxy.script({ method, fault, times })
            }
          }),
        lag: (only) => show("Stale", undefined, only === undefined ? undefined : methodsOf(options.methods, only)),
        alternate: (next) => show("Alternate", next),
        // the requests received are kept: a step counts them after the provider recovered
        recover: Effect.sync(() => {
          for (const proxy of proxies) {
            const received = proxy.received()
            proxy.reset()
            history.set(proxy, [...(history.get(proxy) ?? []), ...received])
          }
        }),
        received: (role, endpoint) => {
          const methods = methodsOf(options.methods, role)
          return (endpoint === undefined ? proxies : [proxyOf(endpoint)]).flatMap((proxy) =>
            [...(history.get(proxy) ?? []), ...proxy.received()].filter(({ method }) =>
              role === "Any" || methods.includes(method)
            )
          )
        }
      }
      const history = new Map<FaultProxy.Proxy, ReadonlyArray<FaultProxy.Received>>()
      const provider: Provider = { endpoints: [first, ...others], rpc, control }
      return World.World.of({
        name,
        capabilities: capabilities as ReadonlySet<World.Capability>,
        absent: reasons,
        // A session starts and ends with a provider that forwards everything: a socket left hanging would hold the
        // scope of the chain layer open
        open: (opening) =>
          Effect.gen(function*() {
            history.clear()
            yield* reset
            const session = yield* Effect.provideService(inner.open(opening), Current, provider)
            yield* Effect.addFinalizer(() => reset)
            return session
          })
      })
    })
  ).pipe(Layer.provide(world.layer))

  return { name, capabilities, absent: reasons, live: world.live, disabled: world.disabled, layer }
}
