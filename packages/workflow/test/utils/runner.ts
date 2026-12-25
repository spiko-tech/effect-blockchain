// One runner of the multi-runner tests, as its own process: `node runner.ts`, with its options in the environment. It
// is wired as a runner of an application is: `ClusterWorkflowEngine` over `NodeClusterSocket` with SQL storage,
// `Sequencer.layerSql` and a transactional hook, all on one `PgClient`. Its chain is the one of the test process,
// reached over HTTP as a node is, so that every runner sees the same chain and the test can hold or fail each call.
import * as Submission from "@effect-blockchain/core/Submission"
import * as NodeClusterSocket from "@effect/platform-node/NodeClusterSocket"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
import * as RunnerAddress from "effect/cluster/RunnerAddress"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as SqlClient from "effect/sql/SqlClient"
import * as DurableClock from "effect/workflow/DurableClock"
import * as SimulatedChain from "../../../core/test/utils/simulatedChain.ts"
import * as Sequencer from "../../src/Sequencer.ts"
import * as TransactionHooks from "../../src/TransactionHooks.ts"
import * as TransactionWorkflow from "../../src/TransactionWorkflow.ts"
import * as Wire from "./wire.ts"

const options = JSON.parse(process.env[Wire.runnerOptionsVariable] ?? "") as Wire.RunnerOptions

const unavailable = new SimulatedChain.SimulatedChainError({ reason: "Unavailable" })

// One call to the chain server. A call the test holds stays pending, as a node that does not answer
const call = (method: Wire.ChainMethod, key: string, params: unknown) =>
  Effect.tryPromise({
    try: (signal) =>
      fetch(options.chain, {
        method: "POST",
        body: Wire.encode({ runner: process.pid, method, key, params } satisfies Wire.ChainCall),
        signal
      }).then((response) => response.text()),
    catch: () => unavailable
  }).pipe(
    Effect.flatMap((text): Effect.Effect<unknown, SimulatedChain.SimulatedChainError | Submission.Unreplaceable> => {
      const answer = Wire.decode(text) as Wire.ChainAnswer
      if (answer._tag === "Ok") return Effect.succeed(answer.value)
      if (answer._tag === "ChainError") {
        return Effect.fail(
          new SimulatedChain.SimulatedChainError({
            reason: answer.reason as SimulatedChain.SimulatedChainError["reason"]
          })
        )
      }
      return Effect.fail(
        new Submission.Unreplaceable({
          reason: answer.reason === "FeeCapReached"
            ? new Submission.FeeCapReached()
            : new Submission.NotReplaceableYet()
        })
      )
    })
  )

// a step that cannot be `Unreplaceable`
const step = <A>(method: Wire.ChainMethod, key: string, params: unknown) =>
  call(method, key, params).pipe(
    Effect.catchIf((error) => error instanceof Submission.Unreplaceable, () => Effect.die("an unexpected answer"))
  ) as Effect.Effect<A, SimulatedChain.SimulatedChainError>

const signing = (method: Wire.ChainMethod, key: string, params: unknown) =>
  call(method, key, params) as Effect.Effect<
    SimulatedChain.SimulatedAttempt,
    SimulatedChain.SimulatedChainError | Submission.Unreplaceable
  >

// the business key of a test is the `id` of its payload, which the memo of a signed payload starts with
const keyOf = (attempt: SimulatedChain.SimulatedAttempt) => (attempt.signed.split("|")[4] ?? "").split(":")[0] ?? ""

const submission: SimulatedChain.SimulatedSubmission = {
  // the schemas only: this chain is never called
  schemas: Effect.runSync(SimulatedChain.make({ lane: options.lane })).submission.schemas,
  prepare: (payload) => step("prepare", payload.id, { payload }),
  lane: (payload) =>
    options.lane === "None"
      ? { _tag: "None" }
      : { _tag: options.lane, key: `simulated:${payload.sender}`, floor: step("floor", payload.id, { payload }) },
  sign: (input) => step("sign", input.payload.id, input),
  broadcast: (attempt) => step("broadcast", keyOf(attempt), { attempt }),
  observe: (input) => step("observe", input.payload.id, input),
  // the chain server has the policy of the world
  replace: ({ attempts, payload, prepared }) => signing("replace", payload.id, { attempts, payload, prepared }),
  ...(options.lane === "Counter"
    ? {
      fill: ({ attempts, payload, prepared, sequence }) =>
        signing("fill", payload.id, { attempts, payload, prepared, sequence })
    }
    : {})
}

const transactions = TransactionWorkflow.make({
  name: "Simulated",
  submission,
  policy: {
    rebroadcastAfter: Duration.millis(options.policy.rebroadcastAfterMillis),
    replaceAfter: Duration.millis(options.policy.replaceAfterMillis),
    feeMultiplier: 1.25,
    feeCap: undefined,
    maxAttempts: options.policy.maxAttempts
  },
  pollInterval: "50 millis",
  retry: Schedule.spaced("100 millis"),
  hookRetry: Schedule.spaced(Duration.millis(options.hookRetryMillis))
})

// The hook of an application: one row per event, written through the `SqlClient` of the journal. The table has no
// unique index, so that a second write of an event shows
const hooks = TransactionHooks.layerTransactional((event) =>
  Effect.gen(function*() {
    if (!transactions.isEvent(event)) return yield* Effect.die("an event of another workflow")
    const sql = yield* SqlClient.SqlClient
    yield* step<void>(`hook:${event._tag}:before`, event.key, {})
    yield* sql`
      INSERT INTO hook_events (idempotency_key, business_key, tag, hash, attempt, runner)
      VALUES (
        ${event.idempotencyKey}, ${event.key}, ${event._tag},
        ${event._tag === "Signed" ? event.signed.hash : null}, ${event.attempt}, ${process.pid}
      )
    `
    // the row is written and not committed
    yield* step<void>(`hook:${event._tag}:after`, event.key, {})
  })
)

const Cluster = NodeClusterSocket.layer({
  storage: "sql",
  shardingConfig: {
    ...Wire.shardingConfig,
    runnerAddress: Option.some(RunnerAddress.RunnerAddress.make({ host: "127.0.0.1", port: options.port }))
  }
}).pipe(Layer.orDie)

const Clocks = options.durableClocks ? Layer.succeed(DurableClock.InMemoryThreshold, Duration.zero) : Layer.empty

const Runner = transactions.layer.pipe(
  Layer.provide(hooks),
  Layer.provide(Clocks),
  Layer.provideMerge(Sequencer.layerSql({ pollInterval: "50 millis" })),
  Layer.provideMerge(ClusterWorkflowEngine.layer),
  Layer.provideMerge(Cluster),
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(options.postgres), maxConnections: 10 }))
)

// a runner must not outlive the test process, whose end closes this pipe
process.stdin.on("end", () => process.exit(0))
process.stdin.resume()

Effect.runFork(
  Effect.scoped(Effect.gen(function*() {
    yield* Layer.build(Runner)
    yield* Effect.sync(() => console.log("ready"))
    return yield* Effect.never
  }))
)
