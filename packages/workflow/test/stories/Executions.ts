// The part of a `World.Session` every chain shares: the real `TransactionWorkflow` over the `Submission` of a chain,
// on the memory engine and the memory sequencer, with hooks that record every event. A world adds its node to it.
import type * as Submission from "@effect-blockchain/core/Submission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import { recordActivities } from "@effect-blockchain/workflow/test/utils/harness"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import type * as Schedule from "effect/Schedule"
import * as Tracer from "effect/Tracer"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import type * as World from "./World.ts"

export interface Options<Intent, Prepared, A extends Submission.Attempt<Hash, unknown>, Hash, Reason, E, R> {
  // the tag of the workflow
  readonly name: string
  readonly submission: Submission.Submission<Intent, Prepared, A, Hash, Reason, E, R>
  readonly policy: Submission.Policy
  readonly pollInterval?: Duration.Input | undefined
  readonly retry?: Schedule.Schedule<unknown> | undefined
  readonly isFinal?: ((error: E, step: TransactionWorkflow.Step) => boolean) | undefined
  // the intent of a business key: every key sends the same kind of transaction
  readonly intentOf: (key: string) => Intent
  readonly attemptOf: (attempt: A) => World.Attempt
  // the answer of the node that a broadcast error carries
  readonly answerOf: (error: E) => Exclude<World.Answer, "Accepted">
  // the services of the chain, and what the engine needs beside them
  readonly layer: Layer.Layer<R>
  // waits in the time of the world
  readonly until: (
    spans: () => number
  ) => (what: string, condition: Effect.Effect<boolean>) => Effect.Effect<void>
}

type Shared = Pick<
  World.Session,
  | "start"
  | "release"
  | "cancel"
  | "bump"
  | "outcome"
  | "executions"
  | "attempts"
  | "filler"
  | "events"
  | "activities"
  | "statusOf"
  | "broadcastAgain"
  | "nextSequence"
  | "until"
>

export interface Executions<A> extends Shared {
  // the attempt of the chain behind a `World.Attempt`
  readonly raw: (attempt: World.Attempt) => A
}

export const make = Effect.fnUntraced(function*<
  Intent,
  Prepared,
  A extends Submission.Attempt<Hash, unknown>,
  Hash,
  Reason,
  E,
  R
>(options: Options<Intent, Prepared, A, Hash, Reason, E, R>) {
  type ChainEvent = TransactionHooks.TransactionEvent<A, Hash, Reason, E>
  const { attemptOf, intentOf, submission } = options
  const scope = yield* Effect.scope
  const activities = recordActivities()
  const until = options.until(activities.spans)
  const transactions = TransactionWorkflow.make({
    name: options.name,
    submission,
    policy: options.policy,
    pollInterval: options.pollInterval,
    retry: options.retry,
    isFinal: options.isFinal
  })

  const events: Array<ChainEvent> = []
  // Every attempt signed, by key and hash, from the moment its `Signed` hook is entered: a held execution has one
  // before its event is recorded
  const raws = new Map<string, { readonly key: string; readonly filler: boolean; readonly attempt: A }>()
  // the executions whose `Signed` hook waits: `reached` is done when the hook is entered
  const holds = new Map<
    string,
    { readonly reached: Deferred.Deferred<void>; readonly released: Deferred.Deferred<void> }
  >()
  const hooks = TransactionHooks.layer((event) => {
    if (!transactions.isEvent(event)) return Effect.die("an event of another workflow")
    if (event._tag === "Signed") {
      raws.set(`${event.key} ${attemptOf(event.signed).hash}`, {
        key: event.key,
        filler: event.filler,
        attempt: event.signed
      })
    }
    const hold = event._tag === "Signed" && !event.filler && event.attempt === 1 ? holds.get(event.key) : undefined
    const held = hold === undefined
      ? Effect.void
      : Effect.andThen(Deferred.succeed(hold.reached, undefined), Deferred.await(hold.released))
    return Effect.andThen(held, Effect.sync(() => void events.push(event)))
  })
  const context = yield* Layer.buildWithScope(
    transactions.layer.pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory),
      Layer.provideMerge(Layer.mergeAll(Sequencer.layerMemory, hooks, Layer.succeed(Tracer.Tracer, activities.tracer))),
      Layer.provideMerge(options.layer)
    ),
    scope
  )

  type Outcome = TransactionWorkflow.Outcome<A, Hash, Reason, E>
  const fibers = new Map<string, Fiber.Fiber<Outcome>>()
  const fiberOf = (key: string) => {
    const fiber = fibers.get(key)
    if (fiber === undefined) throw new Error(`no execution was started for ${key}`)
    return fiber
  }
  const outcomeOf = (outcome: Outcome): World.Outcome => {
    if (outcome._tag === "Rejected") return { _tag: "Rejected" }
    const attempts = outcome.attempts.map(attemptOf)
    switch (outcome._tag) {
      case "Confirmed":
      case "Failed":
        return { _tag: outcome._tag, hash: String(outcome.hash), block: outcome.block, attempts }
      case "SequenceTaken":
        return { _tag: "SequenceTaken", block: outcome.block, attempts }
      default:
        return {
          _tag: outcome._tag,
          attempts,
          sequence: outcome.sequence,
          filler: outcome.filler === undefined ? undefined : attemptOf(outcome.filler)
        }
    }
  }
  const eventOf = (event: ChainEvent): World.Event => ({
    _tag: event._tag,
    key: event.key,
    attempt: event.attempt,
    ...("hash" in event ? { hash: String(event.hash) } : {}),
    ...("replaced" in event ? { replaced: String(event.replaced) } : {}),
    ...("block" in event ? { block: event.block } : {}),
    ...("reason" in event ? { reason: event.reason } : {}),
    ...("sequence" in event ? { sequence: event.sequence } : {}),
    ...(event._tag === "Signed" ? { signed: attemptOf(event.signed), filler: event.filler } : {})
  })
  const signed = (key: string, filler: boolean) =>
    [...raws.values()].flatMap((each) => each.key === key && each.filler === filler ? [attemptOf(each.attempt)] : [])
  const raw = (attempt: World.Attempt) => {
    const found = [...raws.values()].find((each) => attemptOf(each.attempt).hash === attempt.hash)
    if (found === undefined) throw new Error(`${attempt.hash} is no attempt of this session`)
    return found.attempt
  }
  // the lane and the status of an attempt do not read the intent
  const lane = submission.lane(intentOf(""))

  return {
    raw,
    until,
    start: (key, { holdBeforeBroadcast = false } = {}) =>
      Effect.gen(function*() {
        if (holdBeforeBroadcast) {
          holds.set(key, { reached: yield* Deferred.make<void>(), released: yield* Deferred.make<void>() })
        }
        const fiber = yield* transactions.workflow.execute({ key, intent: intentOf(key) }).pipe(
          Effect.provide(context),
          Effect.forkIn(scope)
        )
        fibers.set(key, fiber)
        const hold = holds.get(key)
        if (hold !== undefined) {
          yield* until(`the Signed hook of ${key}`, Effect.map(Deferred.isDone(hold.reached), (done) => done))
        }
      }),
    release: (key) =>
      Effect.suspend(() => {
        const hold = holds.get(key)
        if (hold === undefined) return Effect.die(`the execution of ${key} is not held`)
        return Effect.asVoid(Deferred.succeed(hold.released, undefined))
      }),
    cancel: (key) => TransactionWorkflow.cancel(transactions, { key }).pipe(Effect.provide(context)),
    bump: (key, attempt) => TransactionWorkflow.bump(transactions, { key, attempt }).pipe(Effect.provide(context)),
    outcome: (key) =>
      Effect.suspend(() => {
        const fiber = fiberOf(key)
        return until(`the end of the execution of ${key}`, Effect.sync(() => fiber.pollUnsafe() !== undefined)).pipe(
          Effect.andThen(Fiber.join(fiber)),
          Effect.map(outcomeOf)
        )
      }),
    // an execution the closing scope interrupted did not end
    executions: () =>
      [...fibers].map(([key, fiber]) => {
        const exit = fiber.pollUnsafe()
        return { key, ended: exit !== undefined && Exit.isSuccess(exit) }
      }),
    attempts: (key) => signed(key, false),
    filler: (key) => signed(key, true)[0],
    events: (key) => events.filter((event) => event.key === key).map(eventOf),
    activities,
    statusOf: (attempt) =>
      Effect.suspend(() =>
        submission.observe({ intent: intentOf(""), attempts: [raw(attempt)], sequence: attempt.sequence })
      ).pipe(
        Effect.map((observation) => observation._tag),
        Effect.orDie,
        Effect.provide(context)
      ),
    broadcastAgain: (attempt) =>
      Effect.suspend(() => submission.broadcast(raw(attempt))).pipe(
        Effect.match({ onSuccess: () => "Accepted" as const, onFailure: options.answerOf }),
        Effect.provide(context)
      ),
    nextSequence: lane._tag === "None"
      ? Effect.succeed(undefined)
      : lane.floor.pipe(Effect.orDie, Effect.provide(context))
  } satisfies Executions<A>
})
