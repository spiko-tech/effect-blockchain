/**
 * One on-chain transaction as a durable execution of `effect/workflow`, over the `Submission` of a chain: it signs,
 * stores each hash before its broadcast, observes every attempt, replaces or signs again the ones that do not land,
 * and ends with an {@link Outcome}. The steps and the rules of a `Submission` are in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#transaction-workflow).
 *
 * @example
 * ```ts
 * import type * as Submission from "@effect-blockchain/core/Submission"
 * import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
 * import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
 * import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
 * import * as Effect from "effect/Effect"
 * import * as Layer from "effect/Layer"
 * import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
 *
 * interface Transfer {
 *   readonly to: string
 *   readonly amount: bigint
 * }
 * interface Attempt extends Submission.Attempt<string, string> {}
 *
 * // a chain adapter provides the submission, and `Submission.makePolicy` the policy
 * declare const submission: Submission.Submission<Transfer, { readonly fee: bigint }, Attempt, string>
 * declare const policy: Submission.Policy
 *
 * const transfers = TransactionWorkflow.make({ name: "Transfers", submission, policy })
 *
 * // succeeds with the outcome once the transaction is final
 * const send = transfers.workflow.execute({ key: "payment-42", payload: { to: "0xabc", amount: BigInt(1) } })
 *
 * // from anywhere that has the engine: stop the submission, or replace attempt 1 now
 * const stop = TransactionWorkflow.cancel(transfers, { key: "payment-42" })
 * const hurry = TransactionWorkflow.bump(transfers, { key: "payment-42", attempt: 1 })
 *
 * // production replaces the engine with `ClusterWorkflowEngine.layer` over SQL storage
 * const TransfersLive = transfers.layer.pipe(
 *   Layer.provideMerge(WorkflowEngine.layerMemory),
 *   Layer.provide([Sequencer.layerMemory, TransactionHooks.layerNoop])
 * )
 *
 * const main = send.pipe(Effect.provide(TransfersLive))
 * ```
 *
 * @since 0.1.0
 */
import * as Submission from "@effect-blockchain/core/Submission"
import * as Arr from "effect/Array"
import * as Clock from "effect/Clock"
import * as ClusterSchema from "effect/cluster/ClusterSchema"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Activity from "effect/workflow/Activity"
import * as DurableDeferred from "effect/workflow/DurableDeferred"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import * as Retention from "./Retention.ts"
import * as Sequencer from "./Sequencer.ts"
import * as TransactionHooks from "./TransactionHooks.ts"

/**
 * The chain steps whose error `isFinal` is asked about: `Submission.Step`. `replace` and `fill` sign, and count as
 * `sign`.
 *
 * @since 0.1.0
 * @category models
 */
export type Step = Submission.Step

/**
 * How an execution ended, by `_tag`. `attempts` holds every attempt signed for the payload, in order.
 *
 * - `Confirmed`: the attempt `hash` succeeded in `block`. It can be any of `attempts`, an older one mined after its
 *   replacement or after a cancel included.
 * - `Failed`: the attempt `hash` failed in `block` for `reason`.
 * - `SequenceTaken`: at the confirmed `block`, a transaction that is none of the attempts used the sequence. `usedBy`
 *   is its hash, on the chains whose adapter finds it.
 * - `Rejected`: `prepare` failed with `error`. Nothing was signed and no sequence was taken.
 * - `Cancelled`: the `cancel` signal, or a hook's refusal, stopped the submission and no attempt landed. `sequence`
 *   tells what became of its sequence, and `filler` is the `fill` transaction when one was signed.
 * - `Abandoned`: the submission stopped for `cause` and no attempt landed.
 *
 * @since 0.1.0
 * @category models
 */
export type Outcome<A, Hash, Reason = unknown, E = never> =
  | { readonly _tag: "Confirmed"; readonly hash: Hash; readonly block: bigint; readonly attempts: ReadonlyArray<A> }
  | {
    readonly _tag: "Failed"
    readonly hash: Hash
    readonly block: bigint
    readonly reason: Reason
    readonly attempts: ReadonlyArray<A>
  }
  | {
    readonly _tag: "SequenceTaken"
    readonly block: bigint
    readonly usedBy?: Hash | undefined
    readonly attempts: ReadonlyArray<A>
  }
  | { readonly _tag: "Rejected"; readonly error: E }
  | {
    readonly _tag: "Cancelled"
    readonly attempts: ReadonlyArray<A>
    readonly sequence: TransactionHooks.SequenceDisposition
    readonly filler: A | undefined
  }
  | {
    readonly _tag: "Abandoned"
    readonly cause: TransactionHooks.AbandonCause<E>
    readonly attempts: ReadonlyArray<A>
    readonly sequence: TransactionHooks.SequenceDisposition
    readonly filler: A | undefined
  }

const SequenceDisposition = Schema.Literals(["None", "Released", "Filled", "Taken", "Gap"])

/**
 * The schema of an {@link Outcome} over the schemas of a `Submission`: the success schema of the workflow.
 *
 * @since 0.1.0
 * @category schemas
 */
export const Outcome = <A, Hash, Reason, E>(schemas: {
  readonly attempt: Schema.Codec<A, unknown>
  readonly hash: Schema.Codec<Hash, unknown>
  readonly reason: Schema.Codec<Reason, unknown>
  readonly error: Schema.Codec<E, unknown>
}): Schema.Codec<Outcome<A, Hash, Reason, E>, unknown> => {
  const attempts = Schema.Array(schemas.attempt)
  const ended = { attempts, sequence: SequenceDisposition, filler: Schema.UndefinedOr(schemas.attempt) }
  return Schema.Union([
    Schema.TaggedStruct("Confirmed", { hash: schemas.hash, block: Schema.BigInt, attempts }),
    Schema.TaggedStruct("Failed", { hash: schemas.hash, block: Schema.BigInt, reason: schemas.reason, attempts }),
    Schema.TaggedStruct("SequenceTaken", { block: Schema.BigInt, usedBy: Schema.optional(schemas.hash), attempts }),
    Schema.TaggedStruct("Rejected", { error: schemas.error }),
    Schema.TaggedStruct("Cancelled", ended),
    Schema.TaggedStruct("Abandoned", {
      ...ended,
      cause: Schema.Union([
        Schema.TaggedStruct("Expired", {}),
        Schema.TaggedStruct("StepFailed", {
          step: Schema.Literals(["sequence", "sign", "broadcast"]),
          error: schemas.error
        })
      ])
    })
  ])
}

/**
 * The options of {@link make}.
 *
 * @since 0.1.0
 * @category models
 */
export interface Options<
  Name extends string,
  Payload,
  Prepared,
  A extends Submission.Attempt<Hash, unknown>,
  Hash,
  Reason,
  E,
  R
> {
  /**
   * The tag of the workflow, which names its executions in the engine's storage. It never changes while executions
   * are in flight: a breaking change of a `Submission` schema ships under a new name.
   */
  readonly name: Name
  readonly submission: Submission.Submission<Payload, Prepared, A, Hash, Reason, E, R>
  readonly policy: Submission.Policy
  /** How often `observe` is read while nothing changes, 2 seconds by default. */
  readonly pollInterval?: Duration.Input | undefined
  /**
   * The schedule a failed chain step is retried on, inside its activity. By default the delay doubles from 1 second
   * up to 30 seconds and the step is retried for ever, except `broadcast`, `replace` and `fill`, which are retried
   * twice. `prepare`, `sequence` and `sign` read the `cancel` signal before each retry, so the longest delay of the
   * schedule is also how long a cancel can wait while one of them keeps failing.
   */
  readonly retry?: Schedule.Schedule<unknown> | undefined
  /**
   * The schedule a failed hook is delivered again on, with `Activity.retry`. By default the delay doubles from 1
   * second up to 1 minute, for ever. When the schedule ends, the execution fails and stays suspended for good:
   * `ClusterWorkflowEngine` stores each failed delivery as a result, which `workflow.resume` reads back (effect
   * 4.2.0). A schedule that ends is for tests.
   */
  readonly hookRetry?: Schedule.Schedule<unknown> | undefined
  /**
   * Whether `error` proves that `step` can never succeed, which ends its retries at once. For `broadcast` it must
   * also prove that no node took the transaction. By default every error of `prepare` is final and no other is.
   */
  readonly isFinal?: ((error: E, step: Step) => boolean) | undefined
}

/**
 * What an execution takes: the business `key`, which is its idempotency key, and the `payload` to send. A second
 * execution with the same `key` joins the first one and its `payload` is ignored.
 *
 * @since 0.2.0
 * @category models
 */
export interface Input<Payload> {
  readonly key: string
  readonly payload: Payload
}

/**
 * What {@link make} returns.
 *
 * @since 0.1.0
 * @category models
 */
export interface TransactionWorkflow<
  Name extends string,
  Payload,
  A extends Submission.Attempt<Hash, unknown>,
  Hash,
  Reason,
  E,
  R
> {
  /**
   * The workflow: `workflow.execute({ key, payload })` succeeds with the {@link Outcome}, and with
   * `{ discard: true }` it returns the execution id at once. It carries `Workflow.SuspendOnFailure`, so a failure,
   * which is a defect or a bad deploy, suspends the execution until `workflow.resume`.
   */
  readonly workflow: Workflow.Workflow<
    Name,
    Schema.Struct<{ readonly key: Schema.String; readonly payload: Schema.Codec<Payload, unknown> }>,
    Schema.Codec<Outcome<A, Hash, Reason, E>, unknown>,
    Schema.Never
  >
  /** Registers the handler of the workflow in the engine. */
  readonly layer: Layer.Layer<
    never,
    never,
    WorkflowEngine.WorkflowEngine | Sequencer.Sequencer | TransactionHooks.TransactionHooks | R
  >
  /** The execution id of the business `key`, the same as `workflow.executionId` gives for its payload. */
  readonly executionId: (key: string) => Effect.Effect<string>
  /** Whether `event` comes from this workflow, which gives it the chain's types. */
  readonly isEvent: (
    event: TransactionHooks.TransactionEvent
  ) => event is TransactionHooks.TransactionEvent<A, Hash, Reason, E>
}

/**
 * What the signals need of a {@link TransactionWorkflow}: its workflow and the execution id of a business key.
 *
 * @since 0.1.0
 * @category models
 */
export interface Signalled {
  readonly workflow: Workflow.Any
  readonly executionId: (key: string) => Effect.Effect<string>
}

const CancelSignal = DurableDeferred.make("cancel")

const bumpSignal = (attempt: number) => DurableDeferred.make(`bump/${attempt}`)

const signal = (
  self: Signalled,
  key: string,
  deferred: DurableDeferred.DurableDeferred<Schema.Void>
): Effect.Effect<void, never, WorkflowEngine.WorkflowEngine> =>
  Effect.flatMap(self.executionId(key), (executionId) =>
    DurableDeferred.succeed(deferred, {
      token: DurableDeferred.tokenFromExecutionId(deferred, { workflow: self.workflow, executionId }),
      value: undefined
    }))

/**
 * Sends the `cancel` signal to the execution of `key`. The signal is stored: it can be sent before the execution
 * starts, and a second one changes nothing.
 *
 * Before any broadcast, the execution stops and gives its sequence back, or fills it when later sequences of its
 * `Counter` lane are allocated. A `prepare`, a `sequence` or a `sign` that keeps failing stops before its next retry,
 * and a wait for a `Lease` lane stops at once. After a broadcast, the attempts can still land: the execution stops replacing them,
 * sends the `fill` transaction when the lane is a `Counter` and the chain has `fill`, keeps observing, and ends with
 * `Cancelled` or with the outcome of the attempt that landed first. On a `Counter` lane where no `fill` transaction
 * can be signed, the last attempt is still sent again after `rebroadcastAfter` of `NotFound`: only an attempt can use
 * the sequence, which holds the later ones back.
 *
 * A process that runs no execution sends it as a client-only member of the cluster.
 *
 * @example
 * ```ts
 * import type * as Submission from "@effect-blockchain/core/Submission"
 * import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
 * import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
 * import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
 * import * as NodeClusterSocket from "@effect/platform-node/NodeClusterSocket"
 * import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
 * import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
 * import * as RunnerAddress from "effect/cluster/RunnerAddress"
 * import * as Effect from "effect/Effect"
 * import * as Layer from "effect/Layer"
 * import * as Option from "effect/Option"
 * import type * as SqlClient from "effect/sql/SqlClient"
 *
 * interface Attempt extends Submission.Attempt<string, string> {}
 *
 * declare const submission: Submission.Submission<{ readonly to: string }, { readonly fee: bigint }, Attempt, string>
 * declare const policy: Submission.Policy
 * // the `SqlClient` of the application on PostgreSQL, and a hook that writes through it
 * declare const SqlLive: Layer.Layer<SqlClient.SqlClient>
 * declare const HooksLive: Layer.Layer<TransactionHooks.TransactionHooks, never, SqlClient.SqlClient>
 * // the address the other pods reach this pod at: its IP, which changes with each pod
 * declare const podIp: string
 *
 * const transfers = TransactionWorkflow.make({ name: "Transfers", submission, policy })
 *
 * // a runner pod: its own `runnerAddress`, and the journal and the shard locks in PostgreSQL
 * const RunnerLive = transfers.layer.pipe(
 *   Layer.provide(HooksLive),
 *   Layer.provideMerge(Sequencer.layerSql()),
 *   Layer.provideMerge(ClusterWorkflowEngine.layer),
 *   Layer.provideMerge(
 *     NodeClusterSocket.layer({
 *       storage: "sql",
 *       shardingConfig: { runnerAddress: Option.some(RunnerAddress.make(podIp, 34431)) }
 *     })
 *   ),
 *   Layer.provideMerge(SqlLive),
 *   Layer.orDie
 * )
 *
 * // SIGTERM interrupts the layer: the runner gives its executions to the other pods before the process ends
 * const runner = () => NodeRuntime.runMain(Layer.launch(RunnerLive))
 *
 * // an API pod: a member of the cluster that is assigned no shard and runs no execution
 * const ClientLive = ClusterWorkflowEngine.layer.pipe(
 *   Layer.provideMerge(NodeClusterSocket.layer({ clientOnly: true, storage: "sql" })),
 *   Layer.provideMerge(SqlLive),
 *   Layer.orDie
 * )
 *
 * // both are stored in PostgreSQL, whether a runner is alive or not: the runner that holds the execution reads them
 * const submit = transfers.workflow.execute({ key: "payment-42", payload: { to: "0xabc" } }, { discard: true })
 * const stop = TransactionWorkflow.cancel(transfers, { key: "payment-42" })
 *
 * const api = Effect.andThen(submit, stop).pipe(Effect.provide(ClientLive))
 * ```
 *
 * @since 0.1.0
 * @category signals
 */
export const cancel = (
  self: Signalled,
  options: { readonly key: string }
): Effect.Effect<void, never, WorkflowEngine.WorkflowEngine> => signal(self, options.key, CancelSignal)

/**
 * Sends the `bump/<attempt>` signal to the execution of `key`: it replaces the attempt number `attempt` now, without
 * waiting for `replaceAfter`, when that attempt is the current one and the policy still allows a replacement.
 * `attempt` is the `attempt` of the last event the hooks received. The signal is stored and can be sent early.
 *
 * @since 0.1.0
 * @category signals
 */
export const bump = (
  self: Signalled,
  options: { readonly key: string; readonly attempt: number }
): Effect.Effect<void, never, WorkflowEngine.WorkflowEngine> => signal(self, options.key, bumpSignal(options.attempt))

type StepResult<T, E> =
  | { readonly _tag: "Done"; readonly value: T; readonly at: number }
  | { readonly _tag: "StepFailed"; readonly error: E; readonly at: number }
  // the `cancel` signal was read between two tries of a step that kept failing
  | { readonly _tag: "Cancelled"; readonly at: number }

const sameObservation = (a: Submission.Observation<unknown>, b: Submission.Observation<unknown>): boolean =>
  a._tag === b._tag &&
  ("hash" in a && "hash" in b ? Equal.equals(a.hash, b.hash) : true) &&
  ("block" in a && "block" in b ? a.block === b.block : true)

// the retries of `broadcast`, `replace` and `fill` inside their activity: the attempts are observed meanwhile
const BOUNDED_RETRIES = 2

// how many broadcasts of a `fill` transaction may fail in a row while no attempt can land
const FILL_BROADCASTS = 3

const defaultRetry = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")])

const defaultHookRetry = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")])

type EventBody<T> = T extends unknown ? Omit<T, keyof TransactionHooks.EventBase> : never

/**
 * Builds the workflow that submits one transaction over `submission`, and the layer of its handler. The layer needs
 * a `Sequencer`, a `TransactionHooks`, the requirements of `submission` and a `WorkflowEngine`.
 *
 * **Steps**
 *
 * `prepare`, hook `Prepared`, `sequence`, then for each attempt `sign/n`, hook `Signed`, `broadcast/n` and hook
 * `Broadcast`. The execution then repeats `observe/t`, raced with the `cancel` and `bump/n` signals, continues with
 * the first winner stored for that race, and decides:
 *
 * - a final observation ends the execution;
 * - `NotFound` for `rebroadcastAfter` sends the last attempt again (`rebroadcast/r`);
 * - no inclusion for `replaceAfter`, or a `bump`, calls `replace` (`replace/r`). `NotReplaceableYet` waits another
 *   `replaceAfter`. `FeeCapReached` and `maxAttempts` emit `Stuck`: the attempts stay observed and are no longer
 *   replaced;
 * - `Expired` signs again with the expired attempts as `previous`, or ends with `Abandoned` at `maxAttempts`;
 * - an attempt that leaves its block emits `Reorganized` and is observed again. `observe` receives the last
 *   observation, so that a chain adapter answers that an attempt left its block only on the evidence of an endpoint
 *   that reached that block.
 *
 * **Errors of the chain**
 *
 * Each chain step retries its error on `retry` inside its activity, until `isFinal` accepts the error or the
 * schedule ends. `prepare`, `sequence` and `sign` also read the `cancel` signal before each retry, and a cancel ends
 * the execution with `Cancelled` as it does before any broadcast. Without a cancel they wait through an outage of
 * any length. The last error is then handled per step:
 *
 * - `prepare`: the execution ends with `Rejected`;
 * - `sequence` (the `floor` of the lane) and `sign`: it ends with `Abandoned` after giving its sequence back;
 * - `broadcast`: it is retried twice only, so that a node that keeps failing holds neither the observation nor a
 *   `cancel`. An error that `isFinal` accepts, while no attempt is in flight, ends with `Abandoned`. Any other is
 *   ignored: the node may hold the transaction, so the attempt is observed, and broadcast again every
 *   `rebroadcastAfter` until a broadcast succeeds. `Broadcast` and `Replaced` are emitted after the first one that
 *   does;
 * - `replace`: it is retried twice only. Nothing is signed, the attempts stay observed, and `replace` is called again
 *   `replaceAfter` later;
 * - `fill`: it is retried twice only, and nothing is signed. While an attempt can still land, the attempts stay
 *   observed and `fill` is called again every `rebroadcastAfter`, until an error that `isFinal` accepts or an
 *   `Unreplaceable`. A `fill` transaction that its `Signed` hook refuses, or whose broadcast fails with an error that
 *   `isFinal` accepts, is not sent again. Once no attempt can land, a `fill` that fails, or a `fill` transaction whose
 *   broadcast failed 3 times in a row and that the node still does not know afterwards, ends the execution with the
 *   sequence as a `Gap`;
 * - `observe`: the activity fails and the execution suspends until `workflow.resume`, as the state of the
 *   transaction is unknown.
 *
 * **One transaction per attempt**
 *
 * `sign/n`, `replace/r` and `fill/f` record what they signed with `Sequencer.record` before they answer, and answer
 * the transaction recorded first for that position of the execution. A step that two runners run, as when one of
 * them stopped running for longer than its shard lock and runs again, gives one transaction to both. A step whose
 * earlier attempts are not the recorded ones dies and signs nothing.
 *
 * **Persisted contract**
 *
 * Activity names and the schemas of `submission` are stored by the engine. The signed bytes of each attempt are
 * stored in clear in the result of `sign/n`, and in the row the `Sequencer` records.
 *
 * @since 0.1.0
 * @category constructors
 */
export const make = <
  const Name extends string,
  Payload,
  Prepared,
  A extends Submission.Attempt<Hash, unknown>,
  Hash,
  Reason = unknown,
  E = never,
  R = never
>(
  options: Options<Name, Payload, Prepared, A, Hash, Reason, E, R>
): TransactionWorkflow<Name, Payload, A, Hash, Reason, E, R> => {
  const { name, policy, submission } = options
  const { schemas } = submission
  const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? Duration.seconds(2))
  const retry = options.retry ?? defaultRetry
  const hookRetry = options.hookRetry ?? defaultHookRetry
  const isFinal = options.isFinal ?? ((_: E, step: Step) => step === "prepare")
  const rebroadcastAfter = Duration.toMillis(policy.rebroadcastAfter)
  const replaceAfter = Duration.toMillis(policy.replaceAfter)

  type Observation = Submission.Observation<Hash, Reason>
  type Result = Outcome<A, Hash, Reason, E>
  type Event = EventBody<TransactionHooks.TransactionEvent<A, Hash, Reason, E>>
  type Running = R | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance

  const workflow = Workflow.make(name, {
    payload: { key: Schema.String, payload: schemas.payload },
    idempotencyKey: (payload) => payload.key,
    success: Outcome(schemas),
    annotations: Context.make(Workflow.SuspendOnFailure, true)
  })

  // the execution id only reads the tag and the key: a workflow of the same tag gives it without a payload
  const keyed = Workflow.make(name, { payload: { key: Schema.String }, idempotencyKey: (payload) => payload.key })

  const stepResult = <T>(value: Schema.Codec<T, unknown>): Schema.Codec<StepResult<T, E>, unknown> =>
    Schema.Union([
      Schema.TaggedStruct("Done", { value, at: Schema.Number }),
      Schema.TaggedStruct("StepFailed", { error: schemas.error, at: Schema.Number }),
      Schema.TaggedStruct("Cancelled", { at: Schema.Number })
    ])

  const stamp = <T extends object>(result: T) => Effect.map(Clock.currentTimeMillis, (at) => ({ ...result, at }))

  // A race whose winner every runner of the execution continues with. `DurableDeferred.raceAll` stores the winner
  // under the name of the race, where the first one stored stays, and answers its own winner even when another one
  // is stored (effect 4.2.0, `recordHeld` and `recordExit` in `workflow/DurableDeferred.ts`). A runner that stopped
  // running for longer than its shard lock and runs again next to the runner that took the execution over would
  // then continue from a winner no replay reads, and store the races that follow under names of that history. The
  // winner is therefore read back after it is stored
  const race = <T, R2>(
    name: string,
    success: Schema.Codec<T, unknown>,
    effects: Arr.NonEmptyReadonlyArray<Effect.Effect<T, never, R2>>
  ) =>
    Effect.gen(function*() {
      const engine = yield* WorkflowEngine.WorkflowEngine
      const mine = yield* DurableDeferred.raceAll({ name, success, error: Schema.Never, effects })
      const stored = yield* engine.deferredResult(
        DurableDeferred.make(`raceAll/${name}`, { success, error: Schema.Never })
      )
      return Option.isSome(stored) && Exit.isSuccess(stored.value) ? stored.value.value : mine
    })

  const attemptJson = Schema.toCodecJson(schemas.attempt)
  const hashJson = Schema.toCodecJson(schemas.hash)
  const encodeAttempt = Schema.encodeEffect(attemptJson)
  const decodeAttempt = Schema.decodeUnknownEffect(attemptJson)
  const encodeHash = Schema.encodeEffect(hashJson)

  // an attempt as the `Sequencer` stores it: the JSON the journal holds of it
  const recordedOf = (attempt: A, kind: Sequencer.AttemptKind) =>
    Effect.orDie(Effect.all({
      kind: Effect.succeed(kind),
      hash: Effect.map(encodeHash(attempt.hash), (hash) => JSON.stringify(hash)),
      attempt: Effect.map(encodeAttempt(attempt), (encoded) => JSON.stringify(encoded))
    }))

  // Read inside an activity, so that a signal sent from another process is seen: `deferredResult` asks the storage
  const cancelRequested = Effect.flatMap(
    WorkflowEngine.WorkflowEngine,
    (engine) => Effect.map(engine.deferredResult(CancelSignal), Option.isSome)
  )

  // One chain step as an activity that never fails: its retries stay in memory and its last error is a value. A step
  // that signs nothing yet for the chain (`prepare`, `sequence`, `sign`) is retried for as long as `retry` says, and
  // reads the `cancel` signal before each retry: racing the activity with the signal would let a replay of a journal
  // of 0.1.0, which holds no result of that race, end an execution whose attempt is already sent
  const step = <T, R2>(name: string, kind: Step, success: Schema.Codec<T, unknown>, effect: Effect.Effect<T, E, R2>) =>
    Activity.make({
      name,
      success: stepResult(success),
      execute: Effect.suspend(() => {
        let cancelled = false
        return effect.pipe(
          Effect.retry({
            schedule: retry,
            while: (error) => {
              if (isFinal(error, kind)) return false
              // a broadcast that keeps failing must not hold the execution: the attempt is observed, and sent
              // again later, and the observation is raced with the signal
              if (kind === "broadcast") return true
              return Effect.map(cancelRequested, (requested) => {
                cancelled = requested
                return !requested
              })
            },
            ...(kind === "broadcast" ? { times: BOUNDED_RETRIES } : {})
          }),
          Effect.match({
            onSuccess: (value) => ({ _tag: "Done" as const, value }),
            onFailure: (error) => cancelled ? { _tag: "Cancelled" as const } : { _tag: "StepFailed" as const, error }
          }),
          Effect.flatMap(stamp)
        )
      })
    })

  const Replaced = Schema.Union([
    stepResult(schemas.attempt),
    Schema.TaggedStruct("Unreplaceable", {
      reason: Schema.Literals(["FeeCapReached", "NotReplaceableYet"]),
      at: Schema.Number
    })
  ])

  // `replace` or `fill` as an activity that never fails. Its retries are bounded as those of a broadcast, so that a
  // node that keeps failing holds neither the observation nor a `cancel`
  const signing = <R2>(name: string, effect: Effect.Effect<A, Submission.Unreplaceable | E, R2>) =>
    Activity.make({
      name,
      success: Replaced,
      execute: effect.pipe(
        Effect.map((value) => ({ _tag: "Done" as const, value })),
        Effect.catch((error) =>
          error instanceof Submission.Unreplaceable
            ? Effect.succeed({ _tag: "Unreplaceable" as const, reason: error.reason._tag })
            : Effect.fail(error as E)
        ),
        Effect.retry({ schedule: retry, while: (error) => !isFinal(error, "sign"), times: BOUNDED_RETRIES }),
        Effect.catch((error) => Effect.succeed({ _tag: "StepFailed" as const, error })),
        Effect.flatMap(stamp)
      )
    })

  const Observed = Schema.TaggedStruct("Observed", { observation: schemas.observation, at: Schema.Number })

  const Waited = Schema.Union([Observed, Schema.TaggedStruct("Cancel", {}), Schema.TaggedStruct("Bump", {})])

  const cancelArm = Effect.as(DurableDeferred.await(CancelSignal), { _tag: "Cancel" as const })

  const submit = Effect.fnUntraced(function*({ payload, key }: Input<Payload>) {
    const sequencer = yield* Sequencer.Sequencer
    const hooks = yield* TransactionHooks.TransactionHooks
    const lane = submission.lane(payload)
    const fill = lane._tag === "Counter" ? submission.fill : undefined
    // two workflows can share a business key: the execution id names the allocation of this one
    const allocation = { lane, key: (yield* WorkflowEngine.WorkflowInstance).executionId }

    const attempts: Array<A> = []
    // what signed each attempt, as the `Sequencer` records it
    const kinds: Array<Sequencer.AttemptKind> = []
    let filler: A | undefined
    // no `fill` is called any more: a filler is signed, or `fill` can never give one
    let fillClosed = false
    // when the last `fill` failed while an attempt can still land: it is called again `rebroadcastAfter` later
    let fillFailedAt: number | undefined
    // no attempt can land any more: only a filler is waited for
    let fillOnly = false
    // When the last broadcast of an attempt failed, and how many did in a row: it is sent again `rebroadcastAfter`
    // later, whatever is observed
    const failedSends = new Map<A, { readonly at: number; readonly count: number }>()
    // the event of the first successful broadcast of an attempt, until it is emitted
    const announcements = new Map<A, Event>()
    // an attempt a hook refused: it is signed, and never sent
    let withheld: A | undefined
    let sequence: bigint | undefined
    let ending: { readonly _tag: "Cancelled" } | Extract<Result, { _tag: "Abandoned" }>["cause"] | undefined
    let replacing = true
    // the attempt number whose `bump` signal was read
    let bumped = 0
    let observation: Observation = { _tag: "NotFound" }
    let notFoundSince = 0
    let unincludedSince = 0

    // every name is used once per execution: a second use would silently read the first result back (effect 4.2.0,
    // `workflow/WorkflowEngine.ts`, `activityExecute`)
    const counters = new Map<string, number>()
    const numbered = (prefix: string) => {
      const count = (counters.get(prefix) ?? 0) + 1
      counters.set(prefix, count)
      return `${prefix}/${count}`
    }

    // Records the transaction a signing step just signed, before the step answers it, and answers the one every
    // runner continues with: the first one recorded for the position. A step that runs twice, in a runner that was
    // killed and in the next one, or in two runners alive at once, therefore answers one transaction, whatever its
    // signer gives. A position that holds what another step signed, or attempts before it that are not the ones
    // recorded, is a history of the execution that is not the recorded one: the step dies, and signs nothing more
    const recording = (kind: Sequencer.AttemptKind) => (signed: A) =>
      Effect.gen(function*() {
        const position = attempts.length + 1
        const stored = yield* sequencer.record({
          key: allocation.key,
          position,
          attempt: yield* recordedOf(signed, kind),
          previous: yield* Effect.forEach(attempts, (attempt, index) => recordedOf(attempt, kinds[index] ?? "Sign"))
        }).pipe(Effect.orDie)
        if (stored.kind !== kind) {
          return yield* Effect.die(
            new Error(
              `TransactionWorkflow: the transaction ${position} of ${key} is recorded as ${stored.kind}, not ${kind}`
            )
          )
        }
        return yield* Effect.orDie(decodeAttempt(JSON.parse(stored.attempt)))
      })

    const emit = (event: Event) => {
      const hook = numbered(`hook:${event._tag}`)
      const attempt = attempts.length
      const activity = Activity.make({
        name: hook,
        success: TransactionHooks.HookDecision,
        error: TransactionHooks.HookError,
        execute: Effect.flatMap(
          Activity.idempotencyKey(hook),
          (idempotencyKey) => hooks.handle({ ...event, workflow: name, key, attempt, idempotencyKey })
        )
      })
      return (hooks.transactional ? activity.annotate(ClusterSchema.WithTransaction, true) : activity).pipe(
        Activity.retry({ schedule: hookRetry }),
        Effect.orDie
      )
    }

    const end = (cause: NonNullable<typeof ending>) => {
      ending = cause
      replacing = false
    }

    const ended = Effect.fnUntraced(function*(disposition: TransactionHooks.SequenceDisposition) {
      const cause = ending ?? { _tag: "Cancelled" as const }
      if (cause._tag === "Cancelled") {
        yield* emit({ _tag: "Cancelled", sequence: disposition })
        return { _tag: "Cancelled", attempts, sequence: disposition, filler } satisfies Result
      }
      yield* emit({ _tag: "Abandoned", cause, sequence: disposition })
      return { _tag: "Abandoned", cause, attempts, sequence: disposition, filler } satisfies Result
    })

    const preparing = yield* step("prepare", "prepare", schemas.prepared, submission.prepare(payload))
    if (preparing._tag === "Cancelled") {
      end({ _tag: "Cancelled" })
      return yield* ended("None")
    }
    if (preparing._tag === "StepFailed") {
      yield* emit({ _tag: "Rejected", error: preparing.error })
      return { _tag: "Rejected", error: preparing.error } satisfies Result
    }
    const prepared = preparing.value
    if ((yield* emit({ _tag: "Prepared" })) === "Refuse") {
      end({ _tag: "Cancelled" })
      return yield* ended("None")
    }

    const release = Activity.make({ name: "release", execute: sequencer.release(allocation) })

    // sends `attempt`, and emits its announcement after the first broadcast that succeeds
    const send = Effect.fnUntraced(function*(name: string, attempt: A) {
      const sent = yield* step(name, "broadcast", Schema.Null, Effect.as(submission.broadcast(attempt), null))
      if (sent._tag === "StepFailed") {
        failedSends.set(attempt, { at: sent.at, count: (failedSends.get(attempt)?.count ?? 0) + 1 })
        return sent
      }
      failedSends.delete(attempt)
      const announcement = announcements.get(attempt)
      announcements.delete(attempt)
      if (announcement !== undefined) yield* emit(announcement)
      return sent
    })

    // Signs and sends the transaction that only uses the sequence, and answers whether a node may hold it. A hook
    // that refuses it, or a broadcast error that `isFinal` accepts, leaves no filler. A `fill` that failed is called
    // again later, unless its error is final or an `Unreplaceable`.
    const startFiller = Effect.fnUntraced(function*() {
      if (fill === undefined || sequence === undefined || fillClosed) return false
      fillFailedAt = undefined
      const signed = yield* signing(
        numbered("fill"),
        Effect.flatMap(fill({ payload, prepared, sequence, attempts, policy }), recording("Fill"))
      )
      if (signed._tag === "StepFailed" && !isFinal(signed.error, "sign")) {
        fillFailedAt = signed.at
        return false
      }
      fillClosed = true
      if (signed._tag !== "Done") return false
      if ((yield* emit({ _tag: "Signed", signed: signed.value, filler: true })) === "Refuse") return false
      const sent = yield* send("broadcast-fill", signed.value)
      if (sent._tag === "StepFailed" && isFinal(sent.error, "broadcast")) {
        failedSends.delete(signed.value)
        return false
      }
      filler = signed.value
      notFoundSince = sent.at
      return true
    })

    // Ends the allocation when no attempt can land any more. `Filling` means a filler now uses the sequence and is
    // observed like an attempt.
    const giveUp = Effect.fnUntraced(function*() {
      if (lane._tag === "None") return "None" as const
      const reclaimed = yield* Activity.make({
        name: numbered("abandon"),
        success: Schema.Boolean,
        execute: sequencer.abandon(allocation)
      })
      if (reclaimed) return "Released" as const
      if (yield* startFiller()) {
        fillOnly = true
        return "Filling" as const
      }
      yield* release
      return "Gap" as const
    })

    const conclude = Effect.fnUntraced(function*(final: Observation) {
      // before the final hook: a hook that keeps failing would hold the account of a `Lease` lane. The next execution
      // can therefore emit `Signed` before this one emits its final event
      if (lane._tag !== "None") yield* release
      if (final._tag === "SequenceTaken") {
        if (ending !== undefined) return yield* ended("Taken")
        yield* emit(final)
        return { ...final, attempts } satisfies Result
      }
      if (
        (final._tag === "Confirmed" || final._tag === "Failed") && Option.isSome(Submission.landed(final, attempts))
      ) {
        yield* emit(final)
        return { ...final, attempts } satisfies Result
      }
      return yield* ended("Filled")
    })

    const cancelCheck = () =>
      Activity.make({ name: numbered("cancel-check"), success: Schema.Boolean, execute: cancelRequested })

    // Signs an attempt while none is in flight and sends it. It answers the outcome when the submission ended
    // instead, and `undefined` when the attempt is to be observed.
    const signAndBroadcast: () => Effect.Effect<Result | undefined, never, Running> = Effect.fnUntraced(function*() {
      const number = attempts.length + 1
      const signed = yield* step(
        `sign/${number}`,
        "sign",
        schemas.attempt,
        Effect.flatMap(submission.sign({ payload, prepared, sequence, previous: [...attempts] }), recording("Sign"))
      )
      if (signed._tag === "Cancelled") {
        end({ _tag: "Cancelled" })
        return yield* unsent()
      }
      if (signed._tag === "StepFailed") {
        end({ _tag: "StepFailed", step: "sign", error: signed.error })
        return yield* unsent()
      }
      attempts.push(signed.value)
      kinds.push("Sign")
      const decision = yield* emit({ _tag: "Signed", signed: signed.value, filler: false })
      if (decision === "Refuse" || (yield* cancelCheck())) {
        end({ _tag: "Cancelled" })
        return yield* unsent()
      }
      announcements.set(signed.value, { _tag: "Broadcast", hash: signed.value.hash })
      const sent = yield* send(`broadcast/${number}`, signed.value)
      if (sent._tag === "StepFailed" && isFinal(sent.error, "broadcast")) {
        failedSends.delete(signed.value)
        end({ _tag: "StepFailed", step: "broadcast", error: sent.error })
        return yield* unsent()
      }
      observation = { _tag: "NotFound" }
      notFoundSince = sent.at
      unincludedSince = sent.at
      return undefined
    })

    // stops after `cancel` while an attempt can still land: only a filler can make the end certain
    const cancelInFlight = Effect.fnUntraced(function*() {
      end({ _tag: "Cancelled" })
      yield* startFiller()
    })

    const replace = Effect.fnUntraced(function*(current: Arr.NonEmptyReadonlyArray<A>) {
      if (attempts.length >= policy.maxAttempts) {
        replacing = false
        yield* emit({ _tag: "Stuck", reason: "MaxAttempts" })
        return
      }
      const result = yield* signing(
        numbered("replace"),
        Effect.flatMap(submission.replace({ payload, prepared, attempts: current, policy }), recording("Replace"))
      )
      if (result._tag === "Unreplaceable" && result.reason === "FeeCapReached") {
        replacing = false
        yield* emit({ _tag: "Stuck", reason: "FeeCapReached" })
        return
      }
      if (result._tag !== "Done") {
        unincludedSince = result.at
        return
      }
      const replaced = Arr.lastNonEmpty(current)
      attempts.push(result.value)
      kinds.push("Replace")
      if ((yield* emit({ _tag: "Signed", signed: result.value, filler: false })) === "Refuse") {
        withheld = result.value
        return yield* cancelInFlight()
      }
      announcements.set(result.value, { _tag: "Replaced", hash: result.value.hash, replaced: replaced.hash })
      const sent = yield* send(`broadcast/${attempts.length}`, result.value)
      unincludedSince = sent.at
      if (observation._tag === "NotFound") notFoundSince = sent.at
    })

    const observe = (
      name: string,
      all: Arr.NonEmptyReadonlyArray<A>,
      from: Observation,
      deadline: number | undefined
    ) =>
      Activity.make({
        name,
        success: Observed,
        execute: Effect.gen(function*() {
          while (true) {
            // a defect suspends the execution, and `workflow.resume` runs this activity again
            const next = yield* submission.observe({ payload, attempts: all, sequence, last: from }).pipe(
              Effect.retry({ schedule: retry, while: (error) => !isFinal(error, "observe") }),
              Effect.orDie
            )
            const at = yield* Clock.currentTimeMillis
            if (!sameObservation(next, from) || (deadline !== undefined && at >= deadline)) {
              return { _tag: "Observed" as const, observation: next, at }
            }
            yield* Effect.sleep(
              deadline === undefined ? pollInterval : Duration.min(pollInterval, Duration.millis(deadline - at))
            )
          }
        })
      })

    const observeUntilFinal: () => Effect.Effect<Result, never, Running> = Effect.fnUntraced(function*() {
      while (true) {
        const all = filler === undefined ? attempts : [...attempts, filler]
        if (!Arr.isReadonlyArrayNonEmpty(all)) return yield* Effect.die("TransactionWorkflow: nothing to observe")
        // A cancelled submission sends its filler again, and no longer its attempts. On a `Counter` lane that has no
        // filler and will have none, only an attempt can use the sequence, which holds every later one back: the last
        // attempt is still sent again
        const unfillable = lane._tag === "Counter" && filler === undefined && (fill === undefined || fillClosed)
        const resend = filler ??
          (ending === undefined || unfillable
            ? Option.getOrUndefined(Arr.findLast(attempts, (attempt) => attempt !== withheld))
            : undefined)
        const failedAt = resend === undefined ? undefined : failedSends.get(resend)?.at
        const deadlines = [
          ...(observation._tag === "NotFound" && resend !== undefined ? [notFoundSince + rebroadcastAfter] : []),
          ...(failedAt !== undefined ? [failedAt + rebroadcastAfter] : []),
          ...(fillFailedAt !== undefined ? [fillFailedAt + rebroadcastAfter] : []),
          ...(replacing && observation._tag !== "Included" ? [unincludedSince + replaceAfter] : [])
        ]
        const waiting = numbered("observe")
        const signals: Array<Effect.Effect<typeof Waited.Type, never, Running>> = [
          ...(ending === undefined ? [cancelArm] : []),
          ...(replacing && bumped < attempts.length
            ? [Effect.as(DurableDeferred.await(bumpSignal(attempts.length)), { _tag: "Bump" as const })]
            : [])
        ]
        const waited = yield* race(waiting, Waited, [
          observe(waiting, all, observation, deadlines.length === 0 ? undefined : Math.min(...deadlines)),
          ...signals
        ])
        if (waited._tag === "Cancel") {
          yield* cancelInFlight()
          continue
        }
        if (waited._tag === "Bump") {
          bumped = attempts.length
          if (observation._tag !== "Included" && Arr.isReadonlyArrayNonEmpty(attempts)) yield* replace(attempts)
          continue
        }

        const { at, observation: next } = waited
        const previous = observation
        observation = next
        if (!sameObservation(previous, next)) {
          // an attempt in another block left the one it was in, even when it is the same attempt
          if (
            previous._tag === "Included" &&
            !("hash" in next && Equal.equals(next.hash, previous.hash) && next.block === previous.block)
          ) {
            yield* emit({ _tag: "Reorganized", hash: previous.hash })
            unincludedSince = at
          }
          if (next._tag === "Included") yield* emit(next)
          if (next._tag === "NotFound") notFoundSince = at
          if (next._tag === "Expired") yield* emit(next)
        }
        if (Submission.isFinal(next)) return yield* conclude(next)

        if (next._tag === "Expired") {
          if (ending === undefined && attempts.length < policy.maxAttempts) {
            const outcome = yield* signAndBroadcast()
            if (outcome !== undefined) return outcome
            continue
          }
          if (ending === undefined) end({ _tag: "Expired" })
          const disposition = yield* giveUp()
          if (disposition !== "Filling") return yield* ended(disposition)
          observation = { _tag: "NotFound" }
          continue
        }
        // No attempt can land, and the node does not know the filler after its last broadcast failed: the sequence
        // stays unused. A failed broadcast alone proves nothing, as a node can take a transaction and lose its answer
        const fillerSends = filler === undefined ? undefined : failedSends.get(filler)
        if (
          fillOnly && fillerSends !== undefined && fillerSends.count >= FILL_BROADCASTS &&
          next._tag === "NotFound" && at > fillerSends.at
        ) {
          yield* release
          return yield* ended("Gap")
        }
        if (next._tag === "NotFound" && resend !== undefined && at >= notFoundSince + rebroadcastAfter) {
          const sent = yield* send(numbered("rebroadcast"), resend)
          notFoundSince = sent.at
        }
        // read again: the broadcast above may be the one that failed, or the one that made up for it
        const failed = resend === undefined ? undefined : failedSends.get(resend)?.at
        if (resend !== undefined && failed !== undefined && at >= failed + rebroadcastAfter) {
          yield* send(numbered("rebroadcast"), resend)
        }
        if (fillFailedAt !== undefined && at >= fillFailedAt + rebroadcastAfter) yield* startFiller()
        if (
          replacing && next._tag !== "Included" && at >= unincludedSince + replaceAfter &&
          Arr.isReadonlyArrayNonEmpty(attempts)
        ) {
          yield* replace(attempts)
        }
      }
    })

    // ends a submission none of whose attempts was sent
    const unsent: () => Effect.Effect<Result, never, Running> = Effect.fnUntraced(function*() {
      const disposition = yield* giveUp()
      return disposition === "Filling" ? yield* observeUntilFinal() : yield* ended(disposition)
    })

    const sequencing = step(
      "sequence",
      "sequence",
      Schema.UndefinedOr(Schema.BigInt),
      sequencer.allocate(allocation).pipe(
        Effect.catch((error) =>
          error instanceof Sequencer.AllocationEnded ? Effect.die(error) : Effect.fail(error as E)
        )
      )
    )
    // a `Lease` allocation can wait for another submission: `cancel` ends the wait
    const allocated = lane._tag !== "Lease" ? yield* sequencing : yield* race(
      "sequence",
      Schema.Union([stepResult(Schema.UndefinedOr(Schema.BigInt)), Schema.TaggedStruct("Cancel", {})]),
      [sequencing, cancelArm]
    )
    if (allocated._tag === "Cancel" || allocated._tag === "Cancelled") {
      end({ _tag: "Cancelled" })
      return yield* unsent()
    }
    if (allocated._tag === "StepFailed") {
      end({ _tag: "StepFailed", step: "sequence", error: allocated.error })
      return yield* ended("None")
    }
    sequence = allocated.value

    return (yield* signAndBroadcast()) ?? (yield* observeUntilFinal())
  })

  // The last activity: the engine cannot list completed executions, so the retention job reads this index. Without
  // a `Retention` in the context of the layer, nothing is stored and the journal is kept
  const execute = Effect.fnUntraced(function*(payload: Input<Payload>, executionId: string) {
    const outcome = yield* submit(payload)
    const retention = yield* Effect.serviceOption(Retention.Retention)
    if (Option.isSome(retention)) {
      yield* Activity.make({ name: "completed", execute: retention.value.record({ workflow: name, executionId }) })
    }
    return outcome
  })

  return {
    workflow,
    layer: workflow.toLayer(execute),
    executionId: (key) => keyed.executionId({ key }),
    isEvent: (event): event is TransactionHooks.TransactionEvent<A, Hash, Reason, E> => event.workflow === name
  }
}
