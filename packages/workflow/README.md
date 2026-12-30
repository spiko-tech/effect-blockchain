# `@effect-blockchain/workflow`

One on-chain transaction as a durable execution of [`effect/workflow`](https://github.com/Effect-TS/effect/tree/main/packages/effect/src/workflow): the execution stores each signed hash before its broadcast, observes every attempt, replaces or signs again the ones that do not land, and resumes from its journal after a restart without signing twice. It runs over the `Submission` interface of `@effect-blockchain/core` and imports no chain package.

## Installation

```bash
pnpm add @effect-blockchain/workflow effect@~4.2.0
```

The peer dependency on `effect` is restricted to the 4.2 line. `effect/workflow` and `effect/cluster` are marked `@stability unstable`: the format they persist has changed between minor releases, and this package is tested against 4.2.0 only. Pin `effect` to an exact version in an application that has executions in flight.

## Submitting a transaction

`TransactionWorkflow.make` takes the `Submission` of a chain and a `Submission.Policy`, and returns the workflow and the layer of its handler, which needs a `Sequencer`, a `TransactionHooks` and a `WorkflowEngine`. The business `key` is the idempotency key: a second `execute` with the same key joins the first execution.

```ts
import type * as Submission from "@effect-blockchain/core/Submission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"

interface Transfer {
  readonly to: string
  readonly amount: bigint
}
interface Attempt extends Submission.Attempt<string, string> {}

// a chain adapter provides the submission, and `Submission.makePolicy` the policy
declare const submission: Submission.Submission<Transfer, { readonly fee: bigint }, Attempt, string>
declare const policy: Submission.Policy

const transfers = TransactionWorkflow.make({ name: "Transfers", submission, policy })

// succeeds with the outcome once the transaction is final
const send = transfers.workflow.execute({ key: "payment-42", payload: { to: "0xabc", amount: BigInt(1) } })

// from anywhere that has the engine: stop the submission, or replace attempt 1 now
const stop = TransactionWorkflow.cancel(transfers, { key: "payment-42" })
const hurry = TransactionWorkflow.bump(transfers, { key: "payment-42", attempt: 1 })

// production replaces the engine with `ClusterWorkflowEngine.layer` over SQL storage
const TransfersLive = transfers.layer.pipe(
  Layer.provideMerge(WorkflowEngine.layerMemory),
  Layer.provide([Sequencer.layerMemory, TransactionHooks.layerNoop])
)

const main = send.pipe(Effect.provide(TransfersLive))
```

The execution succeeds with an `Outcome`: `Confirmed`, `Failed`, `SequenceTaken`, `Rejected`, `Cancelled` or `Abandoned`. The steps, the signals, the outcomes and how the errors of the chain are handled are in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#transaction-workflow).

## Hooks

`TransactionHooks` receives every event of a submission as an activity, delivered at least once with a stable `idempotencyKey`. The `Signed` event of an attempt is awaited before its broadcast, so the application knows every hash that can land.

```ts
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as Effect from "effect/Effect"

declare const saveHash: (key: string, hash: unknown, idempotencyKey: string) => Effect.Effect<void>
declare const saveStatus: (key: string, status: string, attempt: number) => Effect.Effect<void>

const HooksLive = TransactionHooks.layer((event) =>
  event._tag === "Signed"
    // stored before the broadcast: the hash is known even when the process stops right after
    ? saveHash(event.key, event.signed.hash, event.idempotencyKey)
    : saveStatus(event.key, event._tag, event.attempt)
)
```

## Production wiring

In production the engine is `ClusterWorkflowEngine` over SQL storage, the sequencer is `Sequencer.layerSql`, and `Retention.layer` deletes the journal of the executions that completed longer ago than `after`. They share the `SqlClient` of the application on PostgreSQL, and create their tables when the layers are built: `cluster_*` for the engine, `transaction_workflow_allocations`, `transaction_workflow_attempts` and `transaction_workflow_executions` for this package. `Migrations.run` creates the tables of this package from a deploy step instead, with `migrate: false` on the two layers.

```ts
import type * as Submission from "@effect-blockchain/core/Submission"
import * as Retention from "@effect-blockchain/workflow/Retention"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
import * as SingleRunner from "effect/cluster/SingleRunner"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as SqlClient from "effect/sql/SqlClient"

interface Attempt extends Submission.Attempt<string, string> {}

declare const submission: Submission.Submission<{ readonly to: string }, { readonly fee: bigint }, Attempt, string>
declare const policy: Submission.Policy
// the `SqlClient` of the application on PostgreSQL, as `PgClient.layer` of `@effect/sql-pg` builds it
declare const SqlLive: Layer.Layer<SqlClient.SqlClient>

const transfers = TransactionWorkflow.make({ name: "Transfers", submission, policy })

// the engine: one runner, whose journal and shard locks are in the `cluster_*` tables
const EngineLive = ClusterWorkflowEngine.layer.pipe(
  Layer.provideMerge(SingleRunner.layer({ runnerStorage: "sql" })),
  Layer.provide(Digest.layerWebCrypto)
)

// the sequencer and the retention job, which deletes a journal 30 days after its execution completed
const StorageLive = Retention.layer({ workflows: [transfers], after: "30 days" }).pipe(
  Layer.provideMerge(Sequencer.layerSql()),
  Layer.provideMerge(EngineLive),
  Layer.provideMerge(SqlLive)
)

// the hook writes through the `SqlClient` of the journal: its row commits with the journal entry of the event
const HooksLive = TransactionHooks.layerTransactional((event) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`
      INSERT INTO transfer_events (idempotency_key, transfer, status)
      VALUES (${event.idempotencyKey}, ${event.key}, ${event._tag})
    `
  })
)

// every runner of the application builds this layer once
const TransfersLive = transfers.layer.pipe(Layer.provide(HooksLive), Layer.provideMerge(StorageLive))
```

`Sequencer.layerSql` never gives one sequence of a `Counter` lane twice and one `Lease` lane to two holders, and keeps one signed transaction per attempt of an execution, across processes: the locks are in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#transaction-workflow). A hook of `TransactionHooks.layerTransactional` that writes through the same `SqlClient` commits its row with the journal entry of its event, so a delivery that is rolled back leaves no row. A hook that fails with a typed error commits what it wrote before failing: make each write idempotent on `idempotencyKey`.

## Several runners

Several runner processes share the executions of one PostgreSQL database: each one builds `ClusterWorkflowEngine` over `NodeClusterSocket.layer` of `@effect/platform-node` with SQL storage and its own `runnerAddress`, the address the other runners reach it at. A process that only submits and signals sets `clientOnly`: it is assigned no shard and runs no execution.

```ts
import type * as Submission from "@effect-blockchain/core/Submission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as NodeClusterSocket from "@effect/platform-node/NodeClusterSocket"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
import * as RunnerAddress from "effect/cluster/RunnerAddress"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as SqlClient from "effect/sql/SqlClient"

interface Attempt extends Submission.Attempt<string, string> {}

declare const submission: Submission.Submission<{ readonly to: string }, { readonly fee: bigint }, Attempt, string>
declare const policy: Submission.Policy
// the `SqlClient` of the application on PostgreSQL, and a hook that writes through it
declare const SqlLive: Layer.Layer<SqlClient.SqlClient>
declare const HooksLive: Layer.Layer<TransactionHooks.TransactionHooks, never, SqlClient.SqlClient>
// the address the other pods reach this pod at: its IP, which changes with each pod
declare const podIp: string

const transfers = TransactionWorkflow.make({ name: "Transfers", submission, policy })

// a runner pod: its own `runnerAddress`, and the journal and the shard locks in PostgreSQL
const RunnerLive = transfers.layer.pipe(
  Layer.provide(HooksLive),
  Layer.provideMerge(Sequencer.layerSql()),
  Layer.provideMerge(ClusterWorkflowEngine.layer),
  Layer.provideMerge(
    NodeClusterSocket.layer({
      storage: "sql",
      shardingConfig: { runnerAddress: Option.some(RunnerAddress.make(podIp, 34431)) }
    })
  ),
  Layer.provideMerge(SqlLive),
  Layer.orDie
)

// SIGTERM interrupts the layer: the runner gives its executions to the other pods before the process ends
const runner = () => NodeRuntime.runMain(Layer.launch(RunnerLive))

// an API pod: a member of the cluster that is assigned no shard and runs no execution
const ClientLive = ClusterWorkflowEngine.layer.pipe(
  Layer.provideMerge(NodeClusterSocket.layer({ clientOnly: true, storage: "sql" })),
  Layer.provideMerge(SqlLive),
  Layer.orDie
)

// both are stored in PostgreSQL, whether a runner is alive or not: the runner that holds the execution reads them
const submit = transfers.workflow.execute({ key: "payment-42", payload: { to: "0xabc" } }, { discard: true })
const stop = TransactionWorkflow.cancel(transfers, { key: "payment-42" })

const api = Effect.andThen(submit, stop).pipe(Effect.provide(ClientLive))
```

A runner that joins receives part of the shards, and the executions in flight on them move to it. A runner that receives SIGTERM gives its shards to the others before its process ends, and the executions of a killed runner wait for its shard locks. In each case the executions end on the runners that are left, with what [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#several-runners) lists: one transaction per business key, no sequence given twice, each transactional hook row written once. A `cancel`, a `bump` or an `execute` sent meanwhile from a client-only process is stored, and the runner that takes the execution reads it.

The time an execution spends without a runner, measured with 3 and 4 runners on PostgreSQL 17 and 15 (effect 4.2.0) with the defaults of `ShardingConfig`:

| its runner                       | time without a runner                                         | set by                                  |
| -------------------------------- | ------------------------------------------------------------- | --------------------------------------- |
| receives SIGTERM                 | 15 to 18 seconds while it observes a transaction, else 1 to 5 | `entityTerminationTimeout`, 15 seconds  |
| stays alive while a runner joins | about 1 second, 2 at most                                     | `refreshAssignmentsInterval`, 3 seconds |
| is killed                        | 4 seconds as a median, up to 38                               | `shardLockExpiration`, 35 seconds       |

A rolling deployment needs three things:

- The runner ends on SIGTERM by the interruption of its layer, as `NodeRuntime.runMain(Layer.launch(RunnerLive))` does. It then waits up to `entityTerminationTimeout` for the executions it runs, interrupts the ones that are left, releases its shards and exits. An execution that observes a transaction until it lands does not end by itself, so the stop lasts the whole time: 15 to 16 seconds with the defaults.
- The termination grace period of the pod is longer than `entityTerminationTimeout` plus the time the other finalizers of the application take. A pod killed at the end of its grace period is a killed runner: its executions wait for `shardLockExpiration`.
- An activity interrupted at `entityTerminationTimeout` runs again on the next runner, as after a kill: `sign` must give the same transaction for the same input, or the chain must accept only one transaction per sequence. An `entityTerminationTimeout` above the longest activity (a `broadcast` or an `observe` call and its retries) lets each one end where it started.

## Limits

- Deduplication by business key lasts as long as the journal: once `Retention` has deleted it, the same key starts a new execution, which signs a new transaction and reuses the execution id and the `idempotencyKey` values of the first. Count `after` in days, and store the outcome in the final hook when a key must stay unique for longer.
- Never point `MessageRetention` at a workflow: it deletes the journal of suspended executions, which then sign again (effect 4.2.0, `cluster/MessageRetention.ts`).
- `Sequencer.layerSql` and `Retention` run on PostgreSQL only, and fail at startup on another dialect.
- The tests run PostgreSQL 17 and 15 with one runner (`SingleRunner`) that is stopped as SIGTERM stops it, and with 2 to 5 runner processes that join, leave on SIGTERM and are stopped by `kill -9` at each step and all at once, or stopped by SIGSTOP for longer than `shardLockExpiration` and continued, with signals sent from a client-only process. More than 5 runners, runners on several hosts, a network partition between a live runner and PostgreSQL, and other SQL dialects were not run.
- The executions of a killed runner wait for `shardLockExpiration` of `ShardingConfig`, 35 seconds by default, before another runner takes them.
- A runner killed while it signs makes the next runner sign again: the execution continues with the transaction recorded first in `transaction_workflow_attempts`, so `sign` can give other bytes each time.
- A runner that stops running for longer than `shardLockExpiration` and runs again signs nothing of its own for the executions another runner took: the three properties and what stays open are in [Stale runners](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#stale-runners). Set `idle_in_transaction_session_timeout` on the PostgreSQL sessions of the runners, below `shardLockExpiration` minus `shardLockRefreshInterval`: without it the executions of a runner paused inside a transaction wait for 10 minutes instead of `shardLockExpiration`. After the paused runner runs again an execution can still wait for 10 minutes, with nothing signed twice, in 2 of 180 stories on a busy machine: the cause in effect 4.2.0 and the statement that ends the wait are in the same section.
- A runner of 0.2.0 does not read the stored winner of a race back: stop every runner of 0.2.0 before relying on these properties.
- A `cancel` sent while `prepare`, `sequence` or `sign` keeps failing is read before the next retry, at most 30 seconds later with the default `retry` schedule.
- `Retention` deletes a journal only once the last message of its execution was answered more than 1 minute ago, by the clocks of the runners, which must agree within 40 seconds. A signal stored during the few milliseconds of that deletion stays for the next execution of the business key: do not send a signal to an execution that completed longer ago than `after`.
- A hook whose `hookRetry` schedule ends suspends its execution for good on `ClusterWorkflowEngine`: keep the default schedule, which never ends.
- The signed bytes of each attempt are stored in clear in the journal.
- `Workflow.interrupt` is an operator kill switch: it sends no `fill` transaction and leaves the sequence allocated.
- An application that adds its own `Workflow.withCompensation` must not suspend inside it: effect 4.2.0 then replays the execution in a loop that never settles.

## License

MIT
