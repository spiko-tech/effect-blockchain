// What the PostgreSQL contract tests share: a simulated chain, which outlives the runners as a real chain does, and
// runners that run the workflow over it on `ClusterWorkflowEngine`, with `SqlMessageStorage`, `SqlRunnerStorage` and
// `SingleRunner` on a database of their own.
import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import * as Retention from "@effect-blockchain/workflow/Retention"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
import type * as ShardingConfig from "effect/cluster/ShardingConfig"
import * as SingleRunner from "effect/cluster/SingleRunner"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as SqlClient from "effect/sql/SqlClient"
import * as Postgres from "./postgres.ts"

export type Event = TransactionHooks.TransactionEvent<SimulatedChain.SimulatedAttempt, string, string>

export interface WorldOptions extends SimulatedChain.SimulatedChainOptions {
  readonly policy?: Submission.PolicyOptions | undefined
  // wraps the submission of the chain, to count or to hold its steps
  readonly submission?:
    | ((submission: SimulatedChain.SimulatedSubmission) => SimulatedChain.SimulatedSubmission)
    | undefined
  // runs in the hook activity before the event is recorded, with the `SqlClient` of the runner
  readonly onEvent?:
    | ((event: Event) => Effect.Effect<TransactionHooks.HookDecision | void, unknown, SqlClient.SqlClient>)
    | undefined
  readonly transactionalHooks?: boolean | undefined
  readonly retry?: Schedule.Schedule<unknown> | undefined
  readonly hookRetry?: Schedule.Schedule<unknown> | undefined
  readonly isFinal?:
    | ((error: SimulatedChain.SimulatedChainError, step: TransactionWorkflow.Step) => boolean)
    | undefined
  readonly retention?: { readonly after: Duration.Input; readonly interval?: Duration.Input | undefined } | undefined
  readonly shardingConfig?: Partial<ShardingConfig.ShardingConfig["Service"]> | undefined
}

const pg = (database: string) =>
  PgClient.layer({
    url: Redacted.make(Object.assign(new URL(Postgres.url), { pathname: `/${database}` }).toString()),
    maxConnections: 10
  })

export const make = Effect.fnUntraced(function*(options: WorldOptions) {
  const database = Postgres.prefix("workflow")
  // each world has its database: `SingleRunner` takes every shard of the tables it finds
  const admin = Context.get(yield* Layer.build(pg("postgres")), SqlClient.SqlClient)
  yield* Effect.orDie(Effect.acquireRelease(
    admin`CREATE DATABASE ${admin(database)}`,
    () => Effect.ignore(admin`DROP DATABASE ${admin(database)} WITH (FORCE)`)
  ))

  const chain = yield* SimulatedChain.make(options)
  const policy = yield* Submission.makePolicy(options.policy)
  const events: Array<Event> = []
  const transactions = TransactionWorkflow.make({
    name: "Simulated",
    submission: (options.submission ?? ((submission) => submission))(chain.submission),
    policy,
    pollInterval: "20 millis",
    retry: options.retry,
    hookRetry: options.hookRetry ?? Schedule.spaced("50 millis"),
    isFinal: options.isFinal
  })
  const handle = (event: TransactionHooks.TransactionEvent) => {
    if (!transactions.isEvent(event)) return Effect.die("an event of another workflow")
    return Effect.tap(options.onEvent?.(event) ?? Effect.void, () => Effect.sync(() => void events.push(event)))
  }
  const hooks = options.transactionalHooks === true
    ? TransactionHooks.layerTransactional(handle)
    : TransactionHooks.layer(handle)

  // the wiring of a production runner, as the README gives it
  const Cluster = SingleRunner.layer({
    runnerStorage: "sql",
    shardingConfig: { entityTerminationTimeout: "200 millis", ...options.shardingConfig }
  }).pipe(Layer.provide(Digest.layerWebCrypto), Layer.orDie)
  const Engine = ClusterWorkflowEngine.layer.pipe(Layer.provideMerge(Cluster))
  const Storage = Sequencer.layerSql({ pollInterval: "50 millis" }).pipe(
    Layer.provideMerge(Engine),
    Layer.provideMerge(pg(database))
  )
  const Retained = options.retention === undefined
    ? Storage
    : Retention.layer({ workflows: [transactions], ...options.retention }).pipe(Layer.provideMerge(Storage))
  const Runner = transactions.layer.pipe(Layer.provide(hooks), Layer.provideMerge(Retained))

  const payload = (id: string) => ({ sender: "alice", id, outcome: "Success" as const })

  return {
    chain,
    transactions,
    events,
    payload,
    input: (key: string) => ({ key, payload: payload(key) }),
    tags: (key: string) => events.filter((event) => event.key === key).map((event) => event._tag),
    signed: (key: string) =>
      events.flatMap((event) => event.key === key && event._tag === "Signed" ? [event.signed] : []),
    // Starts a runner, which resumes the executions the database holds. `stop` shuts it down as SIGTERM does: its
    // activities are interrupted
    start: Effect.gen(function*() {
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
      const context = yield* Layer.buildWithScope(Runner, scope)
      return {
        // `Retention` is there when the world has a `retention`
        run: <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof Runner> | Retention.Retention>) =>
          Effect.provide(effect, context as Context.Context<Layer.Success<typeof Runner> | Retention.Retention>),
        stop: Scope.close(scope, Exit.void)
      }
    })
  }
})

export type World = Effect.Success<ReturnType<typeof make>>

// the rows the engine holds for one execution
export const journalRows = (executionId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ readonly rows: string }>`SELECT COUNT(*) AS rows FROM cluster_messages WHERE entity_id = ${executionId}`,
      (rows) => Number(rows[0]?.rows)
    ))
