// The `TransactionWorkflow` the suites against a node share: the local devnet and Sepolia.
import * as Submission from "@effect-blockchain/core/Submission"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import type * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import type * as Arr from "effect/Array"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"

export type Event = TransactionHooks.TransactionEvent<
  StarknetSubmission.StarknetSubmissionAttempt,
  StarknetSubmission.StarknetSubmissionAttempt["hash"],
  StarknetSubmission.StarknetSubmissionFailure,
  StarknetSubmission.StarknetSubmissionError
>

export const payloadOf = (...calls: Arr.NonEmptyArray<StarknetRelayer.StarknetCall>) => ({ calls })

// The real `TransactionWorkflow` over the `StarknetSubmission` of `signer`, on the memory engine and the memory
// sequencer, with hooks that record every event after `onEvent` handled it. Each call gets its own engine and its own
// sequencer. `pollInterval` also spaces the retries
export const workflowOf = Effect.fnUntraced(function*(options: {
  readonly signer: StarknetSigner.StarknetSigner
  readonly policy?: Submission.PolicyOptions | undefined
  readonly pollInterval: Duration.Input
  readonly onEvent?:
    | ((event: Event) => Effect.Effect<TransactionHooks.HookDecision | void, unknown>)
    | undefined
}) {
  const { pollInterval, signer } = options
  const onEvent = options.onEvent ?? (() => Effect.void)
  const relayer = yield* StarknetRelayer.StarknetRelayer
  const submission = StarknetSubmission.make({ network: "StarknetSepolia", signer })
  const transactions = TransactionWorkflow.make({
    name: "StarknetTransfers",
    submission,
    policy: yield* Submission.makePolicy(options.policy),
    pollInterval,
    retry: Schedule.spaced(pollInterval),
    isFinal: StarknetSubmission.isFinal
  })
  const events: Array<Event> = []
  const hooks = TransactionHooks.layer((event) => {
    if (!transactions.isEvent(event)) return Effect.die("an event of another workflow")
    return Effect.tap(onEvent(event), () => Effect.sync(() => void events.push(event)))
  })
  const dependencies = yield* Layer.build(
    transactions.layer.pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory),
      Layer.provideMerge(Layer.merge(Sequencer.layerMemory, hooks))
    )
  )
  const lane = submission.lane(payloadOf({ contractAddress: signer.address, entrypoint: "none", calldata: [] }))
  return {
    relayer,
    execute: (key: string, payload: StarknetSubmission.StarknetSubmissionPayload) =>
      transactions.workflow.execute({ key, payload }).pipe(Effect.provide(dependencies)),
    tags: (key: string) => events.filter((event) => event.key === key).map((event) => event._tag),
    nonce: relayer.fetchNonce({ address: signer.address }),
    allocations: Effect.flatMap(
      Sequencer.Sequencer,
      (sequencer) => sequencer.allocations(lane._tag === "None" ? "" : lane.key)
    ).pipe(Effect.provide(dependencies))
  }
})
