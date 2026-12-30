/**
 * Deletes the journal of the executions of a `TransactionWorkflow` that completed longer ago than a configured
 * duration, and the `Sequencer` rows that ended before. `effect/cluster` keeps the rows of a workflow for ever, and its
 * `MessageRetention` also deletes the journal of suspended executions, which then sign again. The rules are in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#transaction-workflow).
 *
 * @example
 * ```ts
 * import type * as Submission from "@effect-blockchain/core/Submission"
 * import * as Retention from "@effect-blockchain/workflow/Retention"
 * import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
 * import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
 * import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
 * import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
 * import * as SingleRunner from "effect/cluster/SingleRunner"
 * import * as Digest from "effect/crypto/Digest"
 * import * as Effect from "effect/Effect"
 * import * as Layer from "effect/Layer"
 * import * as SqlClient from "effect/sql/SqlClient"
 *
 * interface Attempt extends Submission.Attempt<string, string> {}
 *
 * declare const submission: Submission.Submission<{ readonly to: string }, { readonly fee: bigint }, Attempt, string>
 * declare const policy: Submission.Policy
 * // the `SqlClient` of the application on PostgreSQL, as `PgClient.layer` of `@effect/sql-pg` builds it
 * declare const SqlLive: Layer.Layer<SqlClient.SqlClient>
 *
 * const transfers = TransactionWorkflow.make({ name: "Transfers", submission, policy })
 *
 * // the engine: one runner, whose journal and shard locks are in the `cluster_*` tables
 * const EngineLive = ClusterWorkflowEngine.layer.pipe(
 *   Layer.provideMerge(SingleRunner.layer({ runnerStorage: "sql" })),
 *   Layer.provide(Digest.layerWebCrypto)
 * )
 *
 * // the sequencer and the retention job, which deletes a journal 30 days after its execution completed
 * const StorageLive = Retention.layer({ workflows: [transfers], after: "30 days" }).pipe(
 *   Layer.provideMerge(Sequencer.layerSql()),
 *   Layer.provideMerge(EngineLive),
 *   Layer.provideMerge(SqlLive)
 * )
 *
 * // the hook writes through the `SqlClient` of the journal: its row commits with the journal entry of the event
 * const HooksLive = TransactionHooks.layerTransactional((event) =>
 *   Effect.gen(function*() {
 *     const sql = yield* SqlClient.SqlClient
 *     yield* sql`
 *       INSERT INTO transfer_events (idempotency_key, transfer, status)
 *       VALUES (${event.idempotencyKey}, ${event.key}, ${event._tag})
 *     `
 *   })
 * )
 *
 * // every runner of the application builds this layer once
 * const TransfersLive = transfers.layer.pipe(Layer.provide(HooksLive), Layer.provideMerge(StorageLive))
 * ```
 *
 * @since 0.1.0
 */
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as ClusterSchema from "effect/cluster/ClusterSchema"
import * as EntityAddress from "effect/cluster/EntityAddress"
import * as EntityId from "effect/cluster/EntityId"
import * as EntityType from "effect/cluster/EntityType"
import * as MessageStorage from "effect/cluster/MessageStorage"
import * as Sharding from "effect/cluster/Sharding"
import * as Singleton from "effect/cluster/Singleton"
import * as Snowflake from "effect/cluster/Snowflake"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as SqlClient from "effect/sql/SqlClient"
import type * as SqlError from "effect/sql/SqlError"
import type * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import * as SqlSchema from "./internal/sqlSchema.ts"
import * as Sequencer from "./Sequencer.ts"

/**
 * The options of {@link layer}.
 *
 * @since 0.1.0
 * @category models
 */
export interface Options {
  /**
   * The workflows whose executions are deleted: each value `TransactionWorkflow.make` returned. An execution of a
   * workflow that is not listed stays in the index and keeps its journal.
   */
  readonly workflows: ReadonlyArray<{ readonly workflow: Workflow.Any }>
  /**
   * How long a completed execution keeps its journal, and an ended allocation its `Sequencer` row. A journal is
   * kept at least 1 minute after the last message of its execution, whatever the duration: see {@link layer}.
   */
  readonly after: Duration.Input
  /** How often the job runs, 1 hour by default. It also runs when a runner starts. */
  readonly interval?: Duration.Input | undefined
  /** How many index rows one query of the job reads, 200 by default. */
  readonly batchSize?: number | undefined
  /** The prefix of the table names, `transaction_workflow` by default: the one `Sequencer.layerSql` takes. */
  readonly prefix?: string | undefined
  /** Whether the layer creates its tables, `true` by default. With `false`, `Migrations.layer` runs them first. */
  readonly migrate?: boolean | undefined
}

/**
 * What one run of the job did: `executions` journals deleted, `kept` executions left in the index because the engine
 * does not answer `Complete` for them or their workflow is not listed, and `allocations` rows of the `Sequencer`
 * deleted.
 *
 * @since 0.1.0
 * @category models
 */
export interface Swept {
  readonly executions: number
  readonly kept: number
  readonly allocations: number
}

/**
 * The index of completed executions and the job that reads it. `TransactionWorkflow` calls `record` from the last
 * activity of an execution when the service is in the context of its layer, and stores nothing otherwise.
 *
 * @since 0.1.0
 * @category services
 */
export class Retention extends Context.Service<Retention, {
  /**
   * Stores that the execution `executionId` of `workflow` completed now. A second call moves the completion time
   * forward.
   */
  readonly record: (execution: { readonly workflow: string; readonly executionId: string }) => Effect.Effect<void>
  /** Runs the job once, now. */
  readonly sweep: Effect.Effect<Swept>
}>()("@effect-blockchain/workflow/Retention") {}

// the entity types `ClusterWorkflowEngine` stores an execution under (effect 4.2.0, `cluster/ClusterWorkflowEngine.ts`)
const workflowEntity = (workflow: Workflow.Any) => `Workflow/${workflow._tag}`
const clockEntity = "Workflow/-/DurableClock"

// the requests a workflow entity receives (effect 4.2.0, `makeWorkflowEntity` in `cluster/ClusterWorkflowEngine.ts`)
const workflowRequests = ["run", "deferred", "activity", "resume", "parent"]

// How long the journal of an execution must have been settled before it is deleted. A runner keeps a workflow entity
// in memory, with the results of its signals and of its races, for 10 to 20 seconds after the reply to its last
// request (effect 4.2.0, `entityMaxIdleTime` in `cluster/ClusterWorkflowEngine.ts` and `cluster/internal/
// entityReaper.ts`). The rest is the margin for the clocks of the runners, which stamp the replies
const settleTime = Duration.toMillis(Duration.minutes(1))

// as in `Sequencer.layerSql`: `record` runs in an activity, whose defect would end the execution for good
const transient = { schedule: Schedule.min([Schedule.exponential("100 millis"), Schedule.spaced("30 seconds")]) }

/**
 * Provides {@link Retention} over PostgreSQL and runs its job on one runner of the cluster at a time, as a
 * `Singleton` of `effect/cluster`: the job is a loop that keeps no row of its own, where a `ClusterCron` would add
 * rows to the storage it cleans.
 *
 * **Index**
 *
 * The engine has no query for completed executions. The last activity of an execution, `completed`, therefore writes
 * one row in `<prefix>_executions`: the workflow name, the execution id and the completion time. The activity is
 * journaled like any other, so a process that stops before the row is written writes it when the execution resumes.
 * An execution that is suspended, running, or ended by `Workflow.interrupt` has no row, and keeps its journal.
 *
 * **Job**
 *
 * The job first calls `Sequencer.prune` for the allocations that ended before `after` ago. Then, for each row older
 * than `after`, it asks the engine for the result of the execution. When it is `Complete` and every message of the
 * execution was answered more than 1 minute ago, the job deletes the index row, the transactions the `Sequencer`
 * recorded for the execution and the journal with `MessageStorage.clearAddress`, in one `REPEATABLE READ` transaction when the storage is `SqlMessageStorage` on the
 * same `SqlClient`. Otherwise it leaves both for the next run. Two runs at once delete a journal once: the second finds no
 * index row and leaves the journal. A failed run is logged and the next one starts `interval` later.
 *
 * **What the duration bounds**
 *
 * - A second `execute` with the same business key joins the first execution while its journal exists, and starts a
 *   new execution afterwards, which signs a new transaction. An application that needs a longer deduplication stores
 *   the outcome in its final hook.
 * - A new execution of a business key has the execution id of the deleted one, and its events carry the same
 *   `idempotencyKey` values. A hook that stores them deletes them with the same retention.
 * - A runner keeps the state of an execution in memory for 10 to 20 seconds after the answer to its last message
 *   (effect 4.2.0, `entityMaxIdleTime` in `cluster/ClusterWorkflowEngine.ts`). A signal sent to a completed
 *   execution is such a message. An `execute` or a `poll` of a completed execution is answered from the storage and
 *   is none. An execution started again from that memory would read results of the deleted one. The job therefore
 *   deletes a journal only once the last message of its execution was answered more than 1 minute ago, and a signal
 *   sent meanwhile postpones the deletion to a later run. The time of an answer is the clock of the runner that
 *   wrote it: the clocks of the runners must agree within 40 seconds.
 * - A signal stored while the transaction that deletes a journal runs, a few milliseconds, is not deleted with it:
 *   nothing here blocks the storage of a message. It stays for the next execution of the business key, as a signal
 *   sent before an execution starts does. Do not send a signal to an execution whose final event was stored longer
 *   ago than `after`.
 *
 * The layer is built once per application, and the layer of each workflow is provided with it.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options: Options): Layer.Layer<
  Retention,
  never,
  | SqlClient.SqlClient
  | MessageStorage.MessageStorage
  | Sharding.Sharding
  | WorkflowEngine.WorkflowEngine
  | Sequencer.Sequencer
> => {
  const after = Duration.toMillis(Duration.fromInputUnsafe(options.after))
  const interval = Duration.fromInputUnsafe(options.interval ?? Duration.hours(1))
  const batchSize = options.batchSize ?? 200
  const workflows = new Map(options.workflows.map(({ workflow }) => [workflow._tag, workflow]))

  const service = Layer.effect(
    Retention,
    Effect.gen(function*() {
      yield* (options.migrate === false ? SqlSchema.requirePostgres : SqlSchema.migrate(options.prefix))
      const sql = (yield* SqlClient.SqlClient).withoutTransforms()
      const storage = yield* MessageStorage.MessageStorage
      const sharding = yield* Sharding.Sharding
      const engine = yield* WorkflowEngine.WorkflowEngine
      const sequencer = yield* Sequencer.Sequencer
      const table = sql(SqlSchema.tables(options.prefix).executions)

      const address = (entityType: string, workflow: Workflow.Any, executionId: string) => {
        const entityId = EntityId.make(executionId)
        return EntityAddress.make({
          entityType: EntityType.make(entityType),
          entityId,
          shardId: sharding.getShardId(entityId, Context.get(workflow.annotations, ClusterSchema.ShardGroup)(entityId))
        })
      }

      const record: Retention["Service"]["record"] = ({ executionId, workflow }) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          sql`
            INSERT INTO ${table} (workflow, execution_id, completed_at) VALUES (${workflow}, ${executionId}, ${now})
            ON CONFLICT (workflow, execution_id) DO UPDATE SET completed_at = EXCLUDED.completed_at
          `).pipe(
            Effect.retry({ ...transient, while: (error: SqlError.SqlError) => error.isRetryable }),
            Effect.orDie
          )

      // the engine takes any registered workflow: its typed signature only adds the services of the result schemas
      const poll = engine.poll as unknown as (
        workflow: Workflow.Any,
        executionId: string
      ) => Effect.Effect<Option.Option<Workflow.Result<unknown, unknown>>>

      // When the last request of the entity was answered, in Unix milliseconds, from the time in the id of its reply.
      // `undefined` while a request has no final reply: the entity may be processing it
      const settledAt = Effect.fnUntraced(function*(entity: EntityAddress.EntityAddress) {
        let last = 0
        for (const tag of workflowRequests) {
          const requests = yield* storage.requestsForAddress({ address: entity, tag })
          if (requests.length === 0) continue
          const ids = requests.map((request) => Snowflake.Snowflake(request.requestId))
          const answered = new Set<string>()
          for (const reply of yield* storage.repliesForUnfiltered(ids)) {
            if (reply._tag !== "WithExit") continue
            answered.add(reply.requestId)
            last = Math.max(last, Snowflake.timestamp(Snowflake.Snowflake(reply.id)))
          }
          if (requests.some((request) => !answered.has(request.requestId))) return undefined
        }
        return last
      })

      // answers whether the journal of the execution was deleted
      const clear = Effect.fnUntraced(function*(name: string, executionId: string, completedAt: string) {
        const workflow = workflows.get(name)
        if (workflow === undefined) return false
        const result = yield* poll(workflow, executionId)
        if (Option.isNone(result) || result.value._tag !== "Complete") return false
        const entity = address(workflowEntity(workflow), workflow, executionId)
        return yield* sql.withTransaction(Effect.gen(function*() {
          // The deletes below then only see the rows `settledAt` read. A signal stored meanwhile, which the runner
          // may already hold in memory, keeps its row: memory and storage agree for the next execution of the key
          yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`
          const settled = yield* settledAt(entity)
          if (settled === undefined || settled > (yield* Clock.currentTimeMillis) - settleTime) return false
          // Another run that deletes the same row fails here, on the snapshot, and leaves the journal, which may by
          // then be the one of a new execution of the same key
          const indexed = yield* sql`
            DELETE FROM ${table}
            WHERE workflow = ${name} AND execution_id = ${executionId} AND completed_at = ${completedAt}
            RETURNING execution_id
          `
          if (indexed.length === 0) return false
          // with the journal: the next execution of the key signs its own transactions
          yield* sequencer.forget({ key: executionId })
          yield* storage.clearAddress(entity)
          yield* storage.clearAddress(address(clockEntity, workflow, executionId))
          return true
        }))
      })

      const sweep: Effect.Effect<Swept> = Effect.gen(function*() {
        const cutoff = (yield* Clock.currentTimeMillis) - after
        // Before the journals: an allocation ends before its execution completes, so every execution deleted below
        // has lost its row, and its key can allocate again
        const allocations = yield* sequencer.prune({ endedBefore: cutoff })
        let executions = 0
        let kept = 0
        let last = { completed: "-1", workflow: "", execution_id: "" }
        while (true) {
          // `completed` is not the name of the column: `ORDER BY` must sort the number, as the index does
          const rows = yield* sql<typeof last>`
            SELECT indexed.workflow, indexed.execution_id, CAST(indexed.completed_at AS TEXT) AS completed
            FROM ${table} AS indexed
            WHERE indexed.completed_at < ${cutoff}
            AND (indexed.completed_at, indexed.workflow, indexed.execution_id)
              > (CAST(${last.completed} AS BIGINT), ${last.workflow}, ${last.execution_id})
            ORDER BY indexed.completed_at, indexed.workflow, indexed.execution_id
            LIMIT ${batchSize}
          `
          const next = rows[rows.length - 1]
          if (next === undefined) break
          last = next
          for (const row of rows) {
            // one execution that cannot be read or deleted must not hold the others
            const cleared = yield* clear(row.workflow, row.execution_id, row.completed).pipe(
              Effect.catchCause((cause) =>
                Effect.as(
                  Effect.logWarning("Retention: an execution was kept", cause).pipe(
                    Effect.annotateLogs({ workflow: row.workflow, executionId: row.execution_id })
                  ),
                  false
                )
              )
            )
            if (cleared) executions += 1
            else kept += 1
          }
        }
        return { executions, kept, allocations }
      }).pipe(Effect.orDie)

      return Retention.of({ record, sweep })
    })
  )

  const job = Singleton.make(
    "@effect-blockchain/workflow/Retention",
    Effect.flatMap(Retention, (retention) =>
      retention.sweep.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.logWarning("Retention: a run failed", cause)
        ),
        Effect.andThen(Effect.sleep(interval)),
        Effect.forever
      ))
  )

  return Layer.provideMerge(job, service)
}
