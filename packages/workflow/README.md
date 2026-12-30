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

## Limits

- Deduplication by business key lasts as long as the journal: once `Retention` has deleted it, the same key starts a new execution, which signs a new transaction and reuses the execution id and the `idempotencyKey` values of the first. Count `after` in days, and store the outcome in the final hook when a key must stay unique for longer.
- Never point `MessageRetention` at a workflow: it deletes the journal of suspended executions, which then sign again (effect 4.2.0, `cluster/MessageRetention.ts`).
- `Sequencer.layerSql` and `Retention` run on PostgreSQL only, and fail at startup on another dialect.
- The tests run PostgreSQL 17 with one runner (`SingleRunner`) that is stopped as SIGTERM stops it, and with two runner processes of which one is stopped by `kill -9` at each step, or stopped by SIGSTOP for longer than `shardLockExpiration` and continued, with signals sent from a third process. More than two runners, a network partition between a live runner and PostgreSQL, and other SQL dialects were not run.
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
