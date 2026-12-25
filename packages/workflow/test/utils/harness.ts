// What every scenario test shares: a simulated chain, the workflow over it on the memory engine, the hook events it
// emitted and the journal key of every activity it asked the engine for.
import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as Arr from "effect/Array"
import * as Context from "effect/Context"
import * as WebCrypto from "effect/crypto/WebCrypto"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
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

// One activity of an execution, by its journal key `name/attempt`. `ended` is whether it gave its result, which the
// journal then holds: an activity a race interrupted, as an observation a signal ends, never does. `result` is that
// result, `undefined` until then
export interface RecordedActivity {
  readonly name: string
  readonly ended: boolean
  readonly result: unknown
}

// The journal key `name/attempt` of every activity the engine was asked for, by run of the workflow body. The engine
// reads a result back by this key, so a key asked twice in one run is a name used for two steps. `of` gives the
// activities of one execution, in the order the workflow started them, and `took` whether it acted on a signal
export const recordActivities = () => {
  type Opened = { readonly name: string; exit: Exit.Exit<unknown, unknown> | undefined }
  const runs = new Map<object, Array<string>>()
  // every activity span opened, by execution id: a replay of the body opens the span of an activity again
  const executions = new Map<string, Array<Opened>>()
  // Every read of a durable deferred by an execution. `done`: the engine answered its result. `racing`: the read was
  // an arm of a race, next to this activity
  const reads: Array<{
    readonly executionId: string
    deferred: string | undefined
    done: boolean
    readonly racing: Opened | undefined
    readonly nested: boolean
  }> = []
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
      // `await` and `deferredResult` of a durable deferred both ask the engine, in a span that carries the name of the
      // deferred and closes with the result as an `Option` (effect 4.2.0, `workflow/WorkflowEngine.ts`, `makeUnsafe`)
      if (instance !== undefined && options.name === "WorkflowEngine.deferredResult") {
        const read: (typeof reads)[number] = {
          executionId: instance.executionId,
          deferred: undefined,
          done: false,
          // a race forks the activity before the wait for the signal
          racing: nested
            ? undefined
            : Arr.findLast(executions.get(instance.executionId) ?? [], (each) => each.exit === undefined).pipe(
              Option.getOrUndefined
            ),
          nested
        }
        reads.push(read)
        const end = span.end.bind(span)
        span.end = (endTime, exit) => {
          const name = span.attributes.get("name")
          read.deferred = typeof name === "string" ? name : undefined
          read.done = Exit.isSuccess(exit) && Option.isOption(exit.value) && Option.isSome(exit.value)
          end(endTime, exit)
        }
      }
      if (context !== undefined && instance !== undefined && !options.name.startsWith("WorkflowEngine.")) {
        inside.add(span)
        if (nested) return span
        // one map per run: `WorkflowInstance.initial` builds it, and the copies a race makes share it
        const keys = runs.get(instance.awaitedDeferreds) ?? []
        runs.set(instance.awaitedDeferreds, keys)
        const name = `${options.name}/${Context.get(context, Activity.CurrentAttempt)}`
        keys.push(name)
        // the span of an activity closes with the exit of the activity (effect 4.2.0, `workflow/internal/activity.ts`)
        const opened: Opened = { name, exit: undefined }
        const started = executions.get(instance.executionId) ?? []
        executions.set(instance.executionId, started)
        started.push(opened)
        const end = span.end.bind(span)
        span.end = (endTime, exit) => {
          opened.exit = exit
          end(endTime, exit)
        }
      }
      return span
    }
  })
  return {
    tracer,
    spans: () => spans,
    names: () => [...new Set([...runs.values()].flat())],
    reused: () => [...runs.values()].flatMap((keys) => keys.filter((key, index) => keys.indexOf(key) !== index)),
    // Whether the execution read the durable deferred `deferred` as done and acted on it. A read inside an activity
    // is its answer. A read that is an arm of a race acts once the race is over and the activity next to it did not
    // end: the signal won. Two signals that are both done when the race starts cannot be told apart
    took: (executionId: string, deferred: string): boolean =>
      reads.some((read) =>
        read.executionId === executionId && read.deferred === deferred && read.done &&
        (read.nested || (read.racing?.exit !== undefined && !Exit.isSuccess(read.racing.exit)))
      ),
    of: (executionId: string): ReadonlyArray<RecordedActivity> => {
      const opened = executions.get(executionId) ?? []
      return [...new Set(opened.map((each) => each.name))].map((name) => {
        const done = opened.find((each) => each.name === name && each.exit !== undefined && Exit.isSuccess(each.exit))
        return done?.exit !== undefined && Exit.isSuccess(done.exit)
          ? { name, ended: true, result: done.exit.value }
          : { name, ended: false, result: undefined }
      })
    }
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
  const payload = (id: string, outcome: SimulatedChain.SimulatedPayload["outcome"] = "Success") => ({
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
    payload,
    // the tags of the events of `key`, in order
    tags: (key: string) => events.filter((event) => event.key === key).map((event) => event._tag),
    signed: (key: string) =>
      events.flatMap((event) => event.key === key && event._tag === "Signed" ? [event.signed] : []),
    // starts the execution of `key` in the background
    start: (key: string, outcome?: SimulatedChain.SimulatedPayload["outcome"]) =>
      Effect.forkChild(transactions.workflow.execute({ key, payload: payload(key, outcome) })),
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
