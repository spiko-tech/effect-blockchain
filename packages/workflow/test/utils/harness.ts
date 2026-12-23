// What every scenario test shares: a simulated chain, the workflow over it on the memory engine, the hook events it
// emitted and the journal key of every activity it asked the engine for.
import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as Context from "effect/Context"
import * as WebCrypto from "effect/crypto/WebCrypto"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Schedule from "effect/Schedule"
import * as TestClock from "effect/testing/TestClock"
import * as Tracer from "effect/Tracer"
import * as Activity from "effect/workflow/Activity"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { createHash } from "node:crypto"

export type Event = TransactionHooks.TransactionEvent<SimulatedChain.SimulatedAttempt, string, string>

export interface HarnessOptions extends SimulatedChain.SimulatedChainOptions {
  readonly policy?: Submission.PolicyOptions | undefined
  // wraps the submission of the chain, to count or to fail its steps
  readonly submission?:
    | ((submission: SimulatedChain.SimulatedSubmission) => SimulatedChain.SimulatedSubmission)
    | undefined
  readonly onEvent?: ((event: Event) => Effect.Effect<TransactionHooks.HookDecision | void, unknown>) | undefined
  readonly retry?: Schedule.Schedule<unknown> | undefined
  readonly isFinal?:
    | ((error: SimulatedChain.SimulatedChainError, step: TransactionWorkflow.Step) => boolean)
    | undefined
}

// The journal key `name/attempt` of every activity the engine was asked for, by run of the workflow body. The engine
// reads a result back by this key, so a key asked twice in one run is a name used for two steps
export const recordActivities = () => {
  const runs = new Map<object, Array<string>>()
  let spans = 0
  const native = Tracer.Tracer.defaultValue()
  // the spans of the activities and the ones opened under them: a chain adapter opens its own inside a step
  const inside = new WeakSet<object>()
  const tracer = Tracer.make({
    span(options) {
      spans += 1
      const span = native.span(options)
      const nested = Option.isSome(options.parent) && inside.has(options.parent.value)
      const context = Fiber.getCurrent()?.context
      const instance = context === undefined
        ? undefined
        : Context.getOrUndefined(context, WorkflowEngine.WorkflowInstance)
      if (context !== undefined && instance !== undefined && !options.name.startsWith("WorkflowEngine.")) {
        inside.add(span)
        if (nested) return span
        // one map per run: `WorkflowInstance.initial` builds it, and the copies a race makes share it
        const keys = runs.get(instance.awaitedDeferreds) ?? []
        runs.set(instance.awaitedDeferreds, keys)
        keys.push(`${options.name}/${Context.get(context, Activity.CurrentAttempt)}`)
      }
      return span
    }
  })
  return {
    tracer,
    spans: () => spans,
    names: () => [...new Set([...runs.values()].flat())],
    reused: () => [...runs.values()].flatMap((keys) => keys.filter((key, index) => keys.indexOf(key) !== index))
  }
}

// Execution ids and idempotency keys are SHA-256 digests. WebCrypto computes them on another thread, at a time
// `settle` cannot know: this one answers in the same turn of the event loop
export const hashing = WebCrypto.layer(
  {
    subtle: { digest: async (_: string, data: Uint8Array) => createHash("sha256").update(data).digest() }
  } as unknown as typeof globalThis.crypto
)

// The workflows run in fibers of the engine: waits, in real time, until they opened no span for a few turns of the
// event loop, which is when they all sleep on the test clock or are done
export const settleOf = (spans: () => number) =>
  Effect.promise(async () => {
    let seen = -1
    for (let quiet = 0; quiet < 4;) {
      await new Promise((resolve) => setTimeout(resolve, 1))
      if (spans() === seen) quiet += 1
      else {
        quiet = 0
        seen = spans()
      }
    }
  })

export const make = Effect.fnUntraced(function*(options: HarnessOptions) {
  const chain = yield* SimulatedChain.make(options)
  const policy = yield* Submission.makePolicy(options.policy)
  const events: Array<Event> = []
  const activities = recordActivities()
  const transactions = TransactionWorkflow.make({
    name: "Simulated",
    submission: (options.submission ?? ((submission) => submission))(chain.submission),
    policy,
    retry: options.retry,
    isFinal: options.isFinal
  })
  const hooks = TransactionHooks.layer((event) => {
    if (!transactions.isEvent(event)) return Effect.die("an event of another workflow")
    const handled = options.onEvent?.(event) ?? Effect.void
    return Effect.tap(handled, () => Effect.sync(() => void events.push(event)))
  })
  const settle = settleOf(activities.spans)
  const until = Effect.fnUntraced(function*(condition: () => boolean) {
    for (let elapsed = 0; elapsed < 600; elapsed++) {
      yield* settle
      if (condition()) return
      yield* TestClock.adjust("1 second")
    }
    return yield* Effect.die("the condition did not hold within 10 minutes of the test clock")
  })
  const intent = (id: string, outcome: SimulatedChain.SimulatedIntent["outcome"] = "Success") => ({
    sender: "alice",
    id,
    outcome
  })
  return {
    chain,
    policy,
    transactions,
    events,
    activities,
    intent,
    // the tags of the events of `key`, in order
    tags: (key: string) => events.filter((event) => event.key === key).map((event) => event._tag),
    signed: (key: string) =>
      events.flatMap((event) => event.key === key && event._tag === "Signed" ? [event.signed] : []),
    // starts the execution of `key` in the background
    start: (key: string, outcome?: SimulatedChain.SimulatedIntent["outcome"]) =>
      Effect.forkChild(transactions.workflow.execute({ key, intent: intent(key, outcome) })),
    settle,
    // lets `seconds` pass on the test clock, one at a time so that each poll and each timer fires in order
    pass: Effect.fnUntraced(function*(seconds: number) {
      yield* settle
      for (let elapsed = 0; elapsed < seconds; elapsed++) {
        yield* TestClock.adjust("1 second")
        yield* settle
      }
    }),
    // lets the test clock pass until `condition` holds, and fails after 10 minutes of it
    until,
    // lets the test clock pass until `fiber` is done, and answers its result
    finish: <A, E>(fiber: Fiber.Fiber<A, E>) =>
      Effect.andThen(until(() => fiber.pollUnsafe() !== undefined), Fiber.join(fiber)),
    engine: WorkflowEngine.layerMemory,
    dependencies: Layer.mergeAll(Sequencer.layerMemory, hooks, Layer.succeed(Tracer.Tracer, activities.tracer), hashing)
  }
})

export type Harness = Effect.Success<ReturnType<typeof make>>

export type Requirements = Layer.Success<ReturnType<typeof layer>>

// the layer of a test that never restarts its handler
export const layer = (harness: Harness) =>
  harness.transactions.layer.pipe(
    Layer.provideMerge(harness.engine),
    Layer.provideMerge(harness.dependencies)
  )
