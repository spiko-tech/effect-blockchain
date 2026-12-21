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
const send = transfers.workflow.execute({ key: "payment-42", intent: { to: "0xabc", amount: BigInt(1) } })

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

## Limits

- `Sequencer.layerMemory` is the only sequencer: a restart forgets its allocations. A SQL sequencer comes next.
- The engine keeps the journal of an execution for ever, and deduplicates a business key only as long as it does. Never point `MessageRetention` at a workflow: it deletes the journal of suspended executions, which then sign again (effect 4.2.0, `cluster/MessageRetention.ts`).
- The signed bytes of each attempt are stored in clear in the journal.
- `Workflow.interrupt` is an operator kill switch: it sends no `fill` transaction and leaves the sequence allocated.
- An application that adds its own `Workflow.withCompensation` must not suspend inside it: effect 4.2.0 then replays the execution in a loop that never settles.

## License

MIT
