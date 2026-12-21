// The `TransactionWorkflow` the suites against a node share: the local validator and devnet.
import * as Submission from "@effect-blockchain/core/Submission"
import type * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import type * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import type { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"

export type TransferEvent = TransactionHooks.TransactionEvent<
  SolanaSubmission.SolanaAttempt,
  SolanaTransactionHash,
  SolanaRpc.SolanaTransactionError,
  SolanaSubmission.SolanaSubmissionError
>

// The real `TransactionWorkflow` over the `SolanaSubmission` of `signer`, on the memory engine, with hooks that
// record every event after `onEvent` handled it. `submission` wraps the adapter, to lose a broadcast on its way to the
// node. `pollInterval` (default 200 millis) also spaces the retries
export const workflowOf = Effect.fnUntraced(function*(options: {
  readonly signer: SolanaSigner.SolanaSigner
  readonly policy?: Submission.PolicyOptions | undefined
  readonly pollInterval?: Duration.Input | undefined
  readonly onEvent?: ((event: TransferEvent) => Effect.Effect<void>) | undefined
  readonly submission?:
    | ((submission: SolanaSubmission.SolanaSubmission) => SolanaSubmission.SolanaSubmission)
    | undefined
}) {
  const events: Array<TransferEvent> = []
  const pollInterval = options.pollInterval ?? "200 millis"
  const onEvent = options.onEvent ?? (() => Effect.void)
  const transactions = TransactionWorkflow.make({
    name: "SolanaTransfers",
    submission: (options.submission ?? ((submission) => submission))(
      SolanaSubmission.make({ signer: options.signer })
    ),
    policy: yield* Submission.makePolicy(options.policy),
    pollInterval,
    retry: Schedule.spaced(pollInterval),
    isFinal: SolanaSubmission.isFinal
  })
  const hooks = TransactionHooks.layer((event) =>
    transactions.isEvent(event)
      ? Effect.tap(onEvent(event), () => Effect.sync(() => void events.push(event)))
      : Effect.die("an event of another workflow")
  )
  return {
    transactions,
    events,
    tags: (key: string) => events.filter((event) => event.key === key).map((event) => event._tag),
    signed: (key: string) =>
      events.flatMap((event) => event.key === key && event._tag === "Signed" ? [event.signed] : []),
    layer: transactions.layer.pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory),
      Layer.provide([Sequencer.layerMemory, hooks])
    )
  }
})
