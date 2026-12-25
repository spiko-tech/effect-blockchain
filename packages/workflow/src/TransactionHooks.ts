/**
 * The business callbacks of a `TransactionWorkflow`: one handler receives every event of a submission, each as an
 * activity of the execution, so that the application can store hashes and statuses in its own database.
 *
 * @example
 * ```ts
 * import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
 * import * as Effect from "effect/Effect"
 *
 * declare const saveHash: (key: string, hash: unknown, idempotencyKey: string) => Effect.Effect<void>
 * declare const saveStatus: (key: string, status: string, attempt: number) => Effect.Effect<void>
 *
 * const HooksLive = TransactionHooks.layer((event) =>
 *   event._tag === "Signed"
 *     // stored before the broadcast: the hash is known even when the process stops right after
 *     ? saveHash(event.key, event.signed.hash, event.idempotencyKey)
 *     : saveStatus(event.key, event._tag, event.attempt)
 * )
 * ```
 *
 * @since 0.1.0
 */
import type * as Submission from "@effect-blockchain/core/Submission"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

/**
 * What every event carries: the `workflow` name and the business `key` of the execution, the number of attempts
 * signed so far for the payload (0 before the first, and the `n` of the `bump/n` signal that replaces the current
 * attempt), and an `idempotencyKey` that is the same each time the event is delivered again.
 *
 * @since 0.1.0
 * @category models
 */
export interface EventBase {
  readonly workflow: string
  readonly key: string
  readonly attempt: number
  readonly idempotencyKey: string
}

/**
 * What became of the sequence of a submission that ended without landing: `None` when none was allocated, `Released`
 * when it was given back unused, `Filled` when a `fill` transaction used it, `Taken` when a transaction that is no
 * attempt used it, and `Gap` when it stays unused on a `Counter` lane whose later sequences are allocated and whose
 * chain has no `fill`.
 *
 * @since 0.1.0
 * @category models
 */
export type SequenceDisposition = "None" | "Released" | "Filled" | "Taken" | "Gap"

/**
 * Why a submission no longer replaces its attempts while it keeps observing them: the policy's `maxAttempts` or
 * `feeCap` is reached.
 *
 * @since 0.1.0
 * @category models
 */
export type StuckReason = "MaxAttempts" | "FeeCapReached"

/**
 * Why a submission was abandoned: every attempt expired and the policy allows no further one, or a step failed with
 * a final `error`.
 *
 * @since 0.1.0
 * @category models
 */
export type AbandonCause<E = unknown> =
  | { readonly _tag: "Expired" }
  | { readonly _tag: "StepFailed"; readonly step: "sequence" | "sign" | "broadcast"; readonly error: E }

/**
 * One event of a submission, by `_tag`, in the order a submission emits them:
 *
 * - `Prepared`: the payload passed `prepare`, and no sequence is taken yet.
 * - `Signed`: an attempt is signed and not yet broadcast. `filler` is `true` for a `fill` transaction.
 * - `Broadcast`: the attempt `hash` was sent for the first time.
 * - `Replaced`: the attempt `hash` was sent to replace the attempt `replaced`.
 * - `Included`: the attempt `hash` is in `block`, which is not confirmed yet.
 * - `Reorganized`: the attempt `hash` is no longer in the block of its `Included` event, as a node that reached that
 *   block shows.
 * - `Expired`: no attempt can land any more.
 * - `Stuck`: the submission stops replacing its attempts for `reason` and keeps observing them.
 * - `Confirmed`, `Failed`, `SequenceTaken`, `Cancelled`, `Rejected` and `Abandoned` are final and mirror the outcome
 *   of the execution: see {@link isFinal}. `SequenceTaken` holds `usedBy`, the hash of the transaction that used the
 *   sequence, on the chains whose adapter finds it (EVM and Starknet).
 *
 * The order holds inside one execution. On a `Lease` lane the lease is released before the final event is emitted, so
 * the `Signed` event of the next execution of the account can arrive before the final event of the previous one.
 *
 * @since 0.1.0
 * @category models
 */
export type TransactionEvent<
  A extends Submission.Attempt<unknown, unknown> = Submission.Attempt<unknown, unknown>,
  Hash = unknown,
  Reason = unknown,
  E = unknown
> =
  & EventBase
  & (
    | { readonly _tag: "Prepared" }
    | { readonly _tag: "Signed"; readonly signed: A; readonly filler: boolean }
    | { readonly _tag: "Broadcast"; readonly hash: Hash }
    | { readonly _tag: "Replaced"; readonly hash: Hash; readonly replaced: Hash }
    | { readonly _tag: "Included"; readonly hash: Hash; readonly block: bigint }
    | { readonly _tag: "Reorganized"; readonly hash: Hash }
    | { readonly _tag: "Expired" }
    | { readonly _tag: "Stuck"; readonly reason: StuckReason }
    | { readonly _tag: "Confirmed"; readonly hash: Hash; readonly block: bigint }
    | { readonly _tag: "Failed"; readonly hash: Hash; readonly block: bigint; readonly reason: Reason }
    | { readonly _tag: "SequenceTaken"; readonly block: bigint; readonly usedBy?: Hash | undefined }
    | { readonly _tag: "Cancelled"; readonly sequence: SequenceDisposition }
    | { readonly _tag: "Rejected"; readonly error: E }
    | { readonly _tag: "Abandoned"; readonly cause: AbandonCause<E>; readonly sequence: SequenceDisposition }
  )

/**
 * Whether `event` is the last one of its execution: `Confirmed`, `Failed`, `SequenceTaken`, `Cancelled`, `Rejected`
 * or `Abandoned`. An application that needs the outcome after the execution's journal is deleted stores it here.
 *
 * @example
 * import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
 *
 * declare const event: TransactionHooks.TransactionEvent
 *
 * const status = TransactionHooks.isFinal(event) ? `done: ${event._tag}` : `attempt ${event.attempt}`
 *
 * @since 0.1.0
 * @category events
 */
export const isFinal = (event: Pick<TransactionEvent, "_tag">): boolean =>
  event._tag === "Confirmed" || event._tag === "Failed" || event._tag === "SequenceTaken" ||
  event._tag === "Cancelled" || event._tag === "Rejected" || event._tag === "Abandoned"

/**
 * The answer of a handler. `Refuse` is a business refusal, reported as a value: on `Prepared` and on `Signed` it
 * cancels the submission as the `cancel` signal does, before the step the event guards. On every other event the
 * answer is ignored.
 *
 * @since 0.1.0
 * @category models
 */
export const HookDecision = Schema.Literals(["Proceed", "Refuse"])

/**
 * @since 0.1.0
 * @category models
 */
export type HookDecision = typeof HookDecision.Type

/**
 * A handler failed to process an event, for `cause`, which is its error or its defect. The workflow delivers the event
 * again on its hook schedule, and the step the event guards waits.
 *
 * @since 0.1.0
 * @category errors
 */
export class HookError extends Schema.TaggedError<HookError>()("HookError", {
  cause: Schema.Defect()
}) {}

/**
 * Receives the events of every `TransactionWorkflow` of the application: `event.workflow` tells them apart, and the
 * `isEvent` of a workflow narrows an event to its chain types.
 *
 * Each event is one activity, delivered at least once: a handler stores `idempotencyKey` to recognise a second
 * delivery. With `transactional`, the activity carries `ClusterSchema.WithTransaction`: see
 * {@link layerTransactional}.
 *
 * @since 0.1.0
 * @category services
 */
export class TransactionHooks extends Context.Service<TransactionHooks, {
  readonly handle: (event: TransactionEvent) => Effect.Effect<HookDecision, HookError>
  readonly transactional: boolean
}>()("@effect-blockchain/workflow/TransactionHooks") {}

/**
 * A handler as an application writes it: it answers nothing to proceed, or a {@link HookDecision}, and any failure
 * or defect becomes a {@link HookError}.
 *
 * @since 0.1.0
 * @category models
 */
export type Handler<E, R> = (event: TransactionEvent) => Effect.Effect<HookDecision | void, E, R>

const make = (transactional: boolean) => <E, R>(handle: Handler<E, R>): Layer.Layer<TransactionHooks, never, R> =>
  Layer.effect(
    TransactionHooks,
    Effect.map(Effect.context<R>(), (context) =>
      TransactionHooks.of({
        transactional,
        handle: (event) =>
          Effect.suspend(() => handle(event)).pipe(
            Effect.map((decision) => decision ?? "Proceed"),
            // A defect too: `Activity.retry` stores the failure of a delivery as its result (effect 4.2.0,
            // `workflow/Workflow.ts`, `intoResult`), so a defect that is not delivered again would end the hook for
            // good, and `workflow.resume` would read it back
            Effect.catchDefect((defect) => Effect.fail(defect)),
            Effect.mapError((cause) => new HookError({ cause })),
            Effect.provideContext(context)
          )
      }))
  )

/**
 * Builds a {@link TransactionHooks} from `handle`, delivering each event at least once: an event is delivered again
 * when the process stops before its activity is journaled, and when `handle` fails or dies.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer: <E, R>(handle: Handler<E, R>) => Layer.Layer<TransactionHooks, never, R> = make(false)

/**
 * Builds a {@link TransactionHooks} whose activities carry `ClusterSchema.WithTransaction`, so that what `handle`
 * writes and the journal entry of the event commit together, and a crash in between rolls both back.
 *
 * This holds only on `ClusterWorkflowEngine` with `SqlMessageStorage`, when `handle` writes through the same
 * `SqlClient` as the storage. With any other engine or storage, `WorkflowEngine.layerMemory` included, the layer
 * behaves as {@link layer}. A failure of `handle` is a journaled result and commits what `handle` wrote before it
 * (effect 4.2.0, `cluster/internal/entityManager.ts`): report a business refusal with `"Refuse"` and write nothing
 * before failing.
 *
 * @since 0.1.0
 * @category layers
 */
export const layerTransactional: <E, R>(handle: Handler<E, R>) => Layer.Layer<TransactionHooks, never, R> = make(true)

/**
 * A {@link TransactionHooks} that proceeds on every event and stores nothing.
 *
 * @since 0.1.0
 * @category layers
 */
export const layerNoop: Layer.Layer<TransactionHooks> = Layer.succeed(
  TransactionHooks,
  TransactionHooks.of({ transactional: false, handle: () => Effect.succeed("Proceed") })
)
