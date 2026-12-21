---
title: "ADR 0001: transaction workflow"
permalink: /adr/0001-transaction-workflow
nav_exclude: true
---

# ADR 0001: transaction workflow on effect/workflow

- Status: proposed
- Date: 2026-12-21
- Scope: the design of `@effect-blockchain/workflow` and the result of a spike against `effect` 4.2.0.

## Context

A `<Chain>Relayer` signs, broadcasts and follows a transaction inside one process. When the process stops, the nonce,
the signed bytes and the list of attempt hashes are lost, and the caller has to decide alone whether to send again.
The transaction workflow initiative makes one on-chain transaction a durable execution: sign, journal the hash,
broadcast, observe every attempt hash, replace or sign again when the transaction is stuck or expired, and finish on
confirmation.

The execution engine is `effect/workflow` with `effect/cluster`, both inside the `effect` package and both marked
`@stability unstable`. This ADR records the planned design, what a throwaway spike showed about the engine, and the
decisions that follow.

## Design

- `core/Submission` is the interface a chain implements: `prepare`, `sign`, `broadcast`, `observe`, `replace`. The
  core package imports no chain.
- `<Chain>Submission` modules in `evm`, `solana`, `stellar` and `starknet` implement it over the existing
  `<Chain>Relayer`.
- `@effect-blockchain/workflow` depends on `core` and `effect` only. It exports `TransactionWorkflow.make(submission,
  policy)`, `TransactionHooks` (business callbacks that run as activities) and `Sequencer` (a nonce counter per signer
  for EVM and Starknet, an exclusive lease on a source account for Stellar), with an SQL version over `effect/sql` and
  an in-memory version.
- One execution exists per business key: `idempotencyKey` is the business id.
- Steps: `prepare` (simulate, before any nonce) -> `sequence` -> `sign/n` (journaled before the broadcast) -> hook
  `Signed` -> `broadcast/n` -> `observe/n` (in memory until a status change or a deadline) -> replace, broadcast
  again, sign again after a proven expiry, or finish. After a nonce is allocated, a cancel or an abandon sends a
  filler transaction that consumes the nonce.
- The application provides the engine: `ClusterWorkflowEngine` over SQL storage in production,
  `WorkflowEngine.layerMemory` in tests.

## Method

The spike is a set of small scripts run with Node 24.22.1 against `effect` 4.2.0, `@effect/sql-pg` 4.2.0 and
`@effect/platform-node` 4.2.0. The SQL database is PostgreSQL 15 (`postgres:15-alpine`) in Docker. Each scenario used
its own database. The scripts are throwaway and are not in the repository; each section quotes the relevant excerpt
and the observed output.

Each finding is marked **[run]** when the spike observed it, or **[read]** when it comes from the source of
`effect` 4.2.0 only. Source paths are relative to `node_modules/effect/src`.

In the outputs, `sign@313896` means that the body of the activity `sign` ran in process 313896. These marks are rows
in a table that the activity writes, so they survive a killed process.

## Findings

### 1. Replay after a crash

**[run]** A completed activity is not run again, and its result is identical on replay. An activity cut in the middle
is run again in full. The workflow signs, then broadcasts for 60 seconds, and the process is stopped during the
broadcast.

```ts
const signed = yield* Activity.make({
  name: "sign/1",
  success: Schema.String,
  execute: mark(id, "sign").pipe(Effect.as("sig-" + crypto.randomUUID()))
})
const hash = yield* Activity.make({ name: "broadcast/1", success: Schema.String, execute: broadcast(signed) })
```

`kill -9` during the broadcast, then a restart of the same program:

```
[pid 313896] signed = sig-947c643b-0b38-46b5-9063-8454d510b3f4      (then kill -9)
[pid 314145] signed = sig-947c643b-0b38-46b5-9063-8454d510b3f4
[pid 314145] marks ["sign@313896","broadcast:start@313896","broadcast:start@314145","broadcast:end@314145"]
```

The restarted single runner resumed the execution 0.1 s after start. `SIGTERM` gives the same marks; the difference
is in finding 3. Activities are therefore at-least-once: a broadcast can run twice with the same signed bytes.

**[read]** The window between the end of an activity and the save of its reply has the same outcome: the request is
delivered again and the body runs again (`cluster/ClusterWorkflowEngine.ts`, handler `activity`).

### 2. Activity identity in loops

**[run]** The journal key of an activity is `<executionId>/activity/<name>/<attempt>`. `attempt` is
`Activity.CurrentAttempt`, which only `Activity.retry` increments. A loop that reuses a name reads the first result
back and does not execute again:

```ts
for (let i = 1; i <= 3; i++) same.push(yield* Activity.make({ name: "observe", ... }))        // [1,1,1], 1 execution
for (let i = 1; i <= 3; i++) indexed.push(yield* Activity.make({ name: `observe/${i}`, ... })) // [2,3,4], 3 executions
```

```
activity/observe/1      (name "observe", attempt 1)
activity/observe/1/1    (name "observe/1", attempt 1)
activity/flaky/1, activity/flaky/2, activity/flaky/3   (Activity.retry, the third attempt succeeds)
```

Memory and SQL engines behave the same. The reuse is silent: no error and no warning.

Recommendation: every activity name is `<step>/<n>`, where `n` is the workflow's own attempt counter (`sign/3`,
`broadcast/3`, `observe/3`), and steps that run once per execution use a fixed name (`prepare`, `sequence`). All names
keep the same number of segments, so `name/attempt` keys cannot collide.

### 3. A long in-memory activity, and `DurableClock.sleep`

**[run]** Nothing times out a long activity. One `observe/1` activity ran for 690 s (longer than the 10 minute claim
window of `SqlMessageStorage`), executed once, and left two rows (`run` and `activity/observe/1/1`).

**[run]** Graceful shutdown: after `SIGTERM` the activity keeps running for `entityTerminationTimeout` (15 s by
default), then its fiber is interrupted. The process took 16 s to exit. The next start runs the activity again in
full.

**[run]** Shard rebalance: with two runners (`NodeClusterSocket.layer({ storage: "sql" })`), runner B joined while
runner A ran eight 45 s activities. Fifteen seconds later A interrupted the six activities whose shards moved, and B
ran them again from the start. `sign` was not run again.

```
b sign@A  observe:start@A  observe:start@B
a sign@A  observe:start@A  observe:end@A
```

**[run]** Hard kill of a runner in a two-runner cluster: the other runner took over its executions about 35 s later,
which matches `shardLockExpiration`.

**[run]** Polls separated by `DurableClock.sleep`, three polls with 3 s sleeps:

| sleep                                             | rows per poll                                   | body replays | total time |
| ------------------------------------------------- | ----------------------------------------------- | ------------ | ---------- |
| at or under `InMemoryThreshold` (default 60 s)    | 2 (`poll/n`, `activity/DurableClock/wait/n`)    | 0            | 6.4 s      |
| over the threshold (`inMemoryThreshold: 0`)       | 3 (`poll/n`, clock entity `run`, `deferred`)    | 1 per wake   | 8.2 s      |

A sleep at or under the threshold is itself an in-memory activity, so it has the shutdown behaviour above. A sleep
over the threshold suspends the execution, survives a restart without re-running anything, and costs one row more and
about 1 s of wake latency.

Conclusion: one in-memory `observe/n` activity per transition gives the smallest journal. It must be read-only,
because shutdown, rebalance and replay run it again.

### 4. `ClusterSchema.WithTransaction`

**[run]** With `SqlMessageStorage`, an activity annotated with `ClusterSchema.WithTransaction` runs inside the SQL
transaction that also saves its journal reply, provided the activity uses the same `SqlClient` as the storage.

```ts
const hook = Activity.make({ name: "hook/Signed", execute: insertBusinessRow }).annotate(
  ClusterSchema.WithTransaction,
  true
)
```

The activity inserts a business row, then the process kills itself before the activity returns. After the restart:

| annotation        | `txid_current()` before and after the insert | rows after crash and restart | executions |
| ----------------- | -------------------------------------------- | ---------------------------- | ---------- |
| `WithTransaction` | 997, 997 (one transaction)                   | 1 (the first was rolled back) | 2          |
| none              | 1018, 1020 (autocommit)                      | 2                            | 2          |

A hook that shares the database is therefore exactly-once in its effect on that database.

**[run]** A typed failure or a defect in the activity is a result: it is journaled, and the transaction **commits**
with the rows written before the failure. A lost process rolls back. **[read]** A failed reply save also rolls back
(`cluster/internal/entityManager.ts`, `transaction.settle`).

**[read]** `MessageStorage.layerMemory` implements `withTransaction` as a context flag
(`cluster/MessageStorage.ts`, `MemoryTransaction`), and `WorkflowEngine.layerMemory` never reads the annotation. With
these the annotation changes nothing, so tests on the memory engine do not exercise the rollback.

### 5. Interruption and compensation

**[run]** `Workflow.interrupt` is a request that takes effect at the next activity boundary or suspension. A running
activity finishes first. Interrupt requested at 3 s while `observe/1` (8 s) runs:

```
+3.3s  >>> Workflow.interrupt returned
+8.4s  observe/1 returned to the body
+8.4s  COMPENSATION starts for broadcast/1 cause: Cause([Interrupt])
+8.5s  activity filler/1 EXECUTES            (the activity after observe/1 in the body never executes)
+9.5s  FINALIZER sees Failure
+11.3s poll: Complete Failure Cause([Interrupt])
```

**[run]** After the interrupt, the body runs no new activity, but `Workflow.withCompensation` and
`Workflow.addFinalizer` do run, and activities inside a compensation execute and are journaled.

**[run]** A compensation cannot suspend. A `DurableClock.sleep` over the in-memory threshold inside a compensation
ends with an interrupt on the memory engine, and puts `ClusterWorkflowEngine` in a replay loop that never settles
(reproduction in finding 11).

Recommendation: model cancel as a signal (finding 6). A filler transaction needs sign, broadcast and a long observe,
which is ordinary workflow code and may suspend. `TransactionWorkflow` uses no `withCompensation` for on-chain work.
`Workflow.interrupt` stays an operator kill switch, documented as leaving the nonce unconsumed.

### 6. External signals

**[run]** A `DurableDeferred` raced against the observe activity gives "bump now" and "cancel":

```ts
const outcome = yield* DurableDeferred.raceAll({
  name: `observe-or-signal/${n}`,
  success: Schema.String,
  error: Schema.Never,
  effects: [
    observe(n),
    Effect.as(DurableDeferred.await(Cancel), "cancel"),
    Effect.as(DurableDeferred.await(Bump(n)), "bump")
  ]
})
// operator side
yield* DurableDeferred.succeed(Cancel, {
  token: DurableDeferred.tokenFromExecutionId(Cancel, { workflow, executionId }),
  value: undefined
})
```

```
+3.1s >>> operator sends bump/1 and, early, bump/2
+3.2s activity observe/1 fiber interrupted
+3.2s attempt 1 outcome: bump          attempt 2 outcome: bump   (bump/2 was already stored)
+6.2s >>> operator sends cancel (twice)
+6.2s attempt 3 outcome: cancel
+7.2s result: cancelled at attempt 3, nonce consumed by the filler | body runs: 3
```

- The signal interrupts the in-memory observe at once, and the body replays (one replay per signal).
- The race result is journaled as `deferred/raceAll/observe-or-signal/n`, so a replay does not race again.
- A signal sent before the workflow awaits it is stored and read later. A duplicate is dropped: the first completion
  of a deferred name wins.
- After the cancel, the filler activities run as ordinary activities.
- Same result on `WorkflowEngine.layerMemory`, `TestRunner` and SQL. On the memory engine the losing observe activity
  started once more during the replay before it was interrupted, which is another reason to keep it read-only.

A deferred completes once per name, so a repeatable command needs the attempt in its name (`bump/3`), and the sender
must know the current attempt. The token is derivable from the workflow and the business key
(`DurableDeferred.tokenFromPayload`), so no token has to be stored.

**[read]** The spike sent signals from the process that owns the execution. From another process the signal is a
persisted message, read by the owner through runner-to-runner notification or the storage poll
(`entityMessagePollInterval`, 10 s by default).

### 7. `execute` twice with the same idempotency key

**[run]** Two concurrent `execute` calls and a third after completion, with the same key and three different
payloads, ran the body once (payload of the first call) and returned the same result three times. The later payloads
are ignored without an error.

**[run]** `execute(payload, { discard: true })` returns the execution id at once, equal to
`workflow.executionId(payload)`. A second discard with the same key starts nothing.

**[run]** `poll(executionId)` returns `None` for an unknown execution **and** for an execution in its first run, and
`Some(Complete(exit))` at the end. `poll` cannot tell "running" from "unknown". A suspended execution returns
`Some(Suspended)`; the spike observed this for a `SuspendOnFailure` suspension (finding 10).

### 8. Journal growth and retention

**[run]** SQL storage writes one row in `cluster_messages` per request and one row in `cluster_replies` per final
reply. An execution writes:

| event                                   | `cluster_messages` rows                                |
| --------------------------------------- | ------------------------------------------------------ |
| the execution                           | 1 (`run`)                                              |
| each activity attempt                   | 1 (`activity`)                                         |
| each `raceAll`, each received signal    | 1 (`deferred`)                                         |
| each durable sleep                      | 2 (clock entity `run`, `deferred`)                     |
| each activity interrupted by a signal   | 1 (interrupt envelope)                                 |

Measured for 3 attempts with two bumps, a cancel and a 3-activity filler: 22 messages, 19 replies, 1.1 kB of request
payload. Estimate for the planned flow with 3 attempts: `run`, `prepare`, `sequence`, 3 x (`sign`, hook `Signed`,
`broadcast`, `observe`, `raceAll`), one final hook, so about 19 message rows and as many reply rows, plus 2 rows per
extra observed transition and 1 or 2 per signal. The signed bytes are stored in clear in the reply of `sign/n`.

**[read]** Nothing deletes these rows. The only cleanup in 4.2.0 is `MessageRetention`, whose documentation says not
to use it for workflow entities.

**[run]** The spike confirmed why. `MessageRetention` with a 2 s retention on the entity type `Workflow/S8` deleted
the rows of a completed execution and of a **suspended** one, request by request:

```
completed execution, same key again: sig#1-a1e5858e -> sig#3-cf30b362 (RE-EXECUTED)
suspended execution after wake returns sig#4-e4696a4e | sign executions in total: 4
```

The suspended execution signed a second time when it woke. Deduplication by business key lasts only as long as the
`run` row.

**[run]** `MessageStorage.clearAddress(address)` deletes all rows of one execution and leaves the others.

### 9. Deployment

**[run]** Production wiring, single runner, on PostgreSQL:

```ts
const Engine = ClusterWorkflowEngine.layer.pipe(
  Layer.provideMerge(SingleRunner.layer({ runnerStorage: "sql" })),
  Layer.provide(Digest.layerWebCrypto),
  Layer.provideMerge(PgClient.layer({ ... }))
)
const Main = TransactionWorkflowLive.pipe(Layer.provide(Engine))
```

`SingleRunner.layer` includes `SqlMessageStorage` and `SqlRunnerStorage`. They run their own migrations and create
`cluster_messages`, `cluster_replies`, `cluster_runners`, `cluster_locks` and two migration tables. The only driver
package is `@effect/sql-pg`. A restarted single runner resumed executions in 0.1 s.

**[run]** Multi-runner: `NodeClusterSocket.layer({ storage: "sql", shardingConfig: { runnerAddress } })` from
`@effect/platform-node` replaces `SingleRunner.layer`. Each runner needs an address the others can reach. Rebalance
and takeover behave as in finding 3.

**[run]** Tests: `WorkflowEngine.layerMemory` alone, or `ClusterWorkflowEngine.layer` over `TestRunner.layer` for the
cluster code path without SQL. The signal scenario passed on both. Neither exercises `WithTransaction` (finding 4).

| setup                   | packages besides `effect`                 | restart resumes | another runner takes over |
| ----------------------- | ----------------------------------------- | --------------- | ------------------------- |
| `SingleRunner` + SQL    | `@effect/sql-pg`                          | 0.1 s           | no                        |
| `NodeClusterSocket`     | `@effect/sql-pg`, `@effect/platform-node` | not run         | about 35 s                |
| `layerMemory`           | none                                      | no              | no                        |
| `TestRunner`            | none                                      | no              | no                        |

### 10. Changing workflow code while executions are in flight

**[run]** Replay looks results up by name, and the order of the calls is irrelevant. An execution was suspended under
version 1
(`sign/1`, then a deferred), then woken under a changed version:

| change in the new version                         | result on replay                                                       |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| none                                              | `sign/1` read back, completes                                          |
| activity added before `sign/1`                    | the new activity executes, `sign/1` is read back                       |
| code after `sign/1` removed                       | completes, the old rows stay                                           |
| `sign/1` renamed `sign-v2/1`                      | **signs again**, the old result is ignored                             |
| success schema of `sign/1` changed                | the execution completes with `Die(SchemaError)`, a terminal failure    |
| payload schema gained a required field            | `execute` dies with `MalformedMessage`, the stored run cannot decode   |

**[run]** With the annotation `Workflow.SuspendOnFailure`, the schema change suspends the execution
(`Suspended { failed: true }`) where it failed terminally before. After a rollback to the old code and
`workflow.resume(executionId)`, it completed with the original signature.

Recommendation: activity names and their schemas are a persisted contract. Additive changes are safe. A name is never
reused for another meaning and never renamed. Result and payload schemas only gain optional fields. A breaking change
ships as a new workflow tag (`TransactionWorkflow/2`) while the old tag stays registered until its executions finish.
`TransactionWorkflow` carries `SuspendOnFailure` and returns business outcomes (confirmed, reverted, cancelled) as
success values, so that a failure always means a bug or a bad deploy and waits for an operator.

### 11. Bugs and sharp edges, effect 4.2.0

1. **Bug, [run].** A durable suspension inside a compensation, after `Workflow.interrupt`, makes
   `ClusterWorkflowEngine` replay the body in a loop that never settles.

   ```ts
   const W = Workflow.make("Repro", { payload: { id: Schema.String }, idempotencyKey: (p) => p.id })
   const WLive = W.toLayer(Effect.fn(function*() {
     runs++
     yield* Activity.make({ name: "step", execute: Effect.void }).pipe(
       W.withCompensation(() =>
         DurableClock.sleep({ name: "in-compensation", duration: "2 seconds", inMemoryThreshold: 0 })
       )
     )
     yield* DurableClock.sleep({ name: "wait", duration: "1 minute", inMemoryThreshold: 0 })
   }))
   // execute with discard, wait 1 s, W.interrupt(id), wait 10 s
   ```

   Body runs after 10 s: 3194 on SQL storage, 37403 on `TestRunner`; `poll` stays `None`. To report upstream.
2. **Sharp edge, [run].** A reused activity name returns the first result without any diagnostic (finding 2).
3. **Sharp edge, [run].** `MessageRetention` pointed at a workflow entity type signs again (finding 8). The layer
   accepts any entity, so only its documentation prevents this.
4. **Missing feature, [read].** No retention exists for workflow executions.
5. **Sharp edge, [run].** A failure inside a `WithTransaction` activity commits the activity's writes (finding 4).
6. **Sharp edge, [run].** `Workflow.interrupt` waits for the running activity, with no bound (finding 5).
7. **Sharp edge, [run].** `poll` returns `None` for a running execution (finding 7).
8. **Sharp edge, [run].** A second `execute` with the same key and another payload is accepted and ignored
   (finding 7).
9. **Sharp edge, [run].** A single runner logs `No healthy runners available` every 3 s during graceful shutdown.
   It is noise.
10. **Sharp edge, [run].** The module `RunnerAddress` exports `make(host, port)` while the class has
    `RunnerAddress.make({ host, port })`. The wrong one fails at construction with a schema error.

## Decisions

1. **Build on effect/workflow 4.2.0.** See the go or no-go below.
2. **Activity names are `<step>/<n>`** with the workflow's own attempt counter. `Activity.retry` is used only for
   transport retries inside one step. A test asserts that the names of an execution are unique.
3. **`sign/n` returns the signed bytes and the hash, and nothing else signs.** `broadcast/n` is idempotent in every
   `<Chain>Submission`: sending bytes the node already knows is a success.
4. **`observe/n` is one in-memory, read-only activity per transition**, raced against the signals with
   `DurableDeferred.raceAll`. Its deadline lives inside the activity. `DurableClock.sleep` over the threshold is used
   only for waits where nothing is polled.
5. **Cancel and bump are `DurableDeferred` signals**, `cancel` and `bump/<n>`, with tokens derived from the business
   key. The filler transaction is ordinary workflow code after the race. No on-chain work runs in a compensation.
6. **Hooks are at-least-once activities by default.** `TransactionHooks` offers a transactional variant that sets
   `ClusterSchema.WithTransaction`; its exactly-once guarantee is documented as holding only with `SqlMessageStorage`
   on the application's `SqlClient`. A hook reports a business refusal as a value.
7. **The workflow package ships its own retention**: a job that calls `MessageStorage.clearAddress` for executions
   completed for longer than a configured duration. `MessageRetention` is never used. Deduplication beyond that
   duration belongs to the application, which records the outcome in the final hook.
8. **Status comes from hooks**, since `poll` cannot see a running execution. The current attempt number is part of
   that status, which also tells an operator which `bump/<n>` to send.
9. **`SuspendOnFailure` is set and outcomes are success values** (finding 10). Breaking changes use a new workflow
   tag.
10. **The body is deterministic**: time, randomness and I/O only inside activities, because each signal and each wake
    replays it.
11. **`effect` stays pinned to an exact version** in the repository, and the spike scenarios become the engine
    contract tests of the workflow package (crash replay, name reuse, signal race, transactional hook on PostgreSQL,
    changed code). An `effect` upgrade passes them before it merges.
12. **Deployment guidance**: start with `SingleRunner.layer({ runnerStorage: "sql" })`. Multi-runner is supported by
    the same code and adds the 15 s rebalance and 35 s takeover delays.

## Open risks

- Both modules are `@stability unstable`. `MessageRetention` appeared in 4.1.3, and the engine source carries
  compatibility branches for older persisted shapes, so the persisted format has already changed across releases.
- The retention job needs the list of completed executions. The public API has no such query, and the layout of
  `cluster_messages` is private. The job needs its own index of executions, written by the workflow.
- The replay loop of finding 11.1 is avoided by decision 5, and still reachable by an application that adds its own
  compensation. It needs an upstream report and a note in the documentation.
- Not verified by running: a crash during the filler path, `WithTransaction` when the reply save itself fails, MySQL
  and SQLite storage, and more than two runners. Since 0.1.1 the package tests run two runner processes with
  `kill -9` at each step, a crash between the end of an activity and the save of its reply included, and signals sent
  from another process (`test/TransactionWorkflow.runners.test.ts`).
- A graceful shutdown takes up to 15 s per runner while observe activities run, and each deploy runs them again.
  Deployments must allow that delay, and observers must tolerate the restart.
- The sequencer is outside the engine. A crash between `sequence` and `sign/n` must leave the nonce recoverable, which
  the `Sequencer` design has to prove on its own.
- The signed transaction is stored in clear in `cluster_replies`. This is acceptable for public chain data and must
  be stated in the package documentation.

## Go or no-go

**Go**, on `effect` 4.2.0, with decisions 2 to 11 as conditions.

The engine did what the design needs in every scenario that was run: results survive `kill -9`, the signature stays
identical on replay, an in-memory activity of 11.5 minutes is not disturbed, signals interrupt and resume correctly on
three engines, and a transactional hook is exactly-once on PostgreSQL. The defects found are all avoidable by the
design: no suspension in compensations, no `MessageRetention`, unique activity names. The cost accepted with this
choice is an unstable dependency, covered by the exact pin and the contract tests, and a retention job that the
package has to own.
