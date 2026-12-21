// What `TransactionWorkflow` relies on in `effect/workflow`, checked on `WorkflowEngine.layerMemory`: an `effect`
// upgrade passes these before it merges (docs/adr/0001-transaction-workflow.md, decision 11).
import { describe, expect, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Activity from "effect/workflow/Activity"
import * as DurableDeferred from "effect/workflow/DurableDeferred"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"

// the engine runs a workflow in its own fibers: waits in real time for what a test cannot join
const eventually = (condition: Effect.Effect<boolean, never, WorkflowEngine.WorkflowEngine>) =>
  Effect.gen(function*() {
    for (let turn = 0; turn < 2000; turn++) {
      if (yield* condition) return
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
    }
    return yield* Effect.die("the condition did not hold within 2 seconds")
  })

const payload = { id: Schema.String }
const idempotencyKey = ({ id }: { readonly id: string }) => id

describe("effect/workflow engine contract", () => {
  it.effect("reads the first result back when an activity name is used again", () => {
    const Reuse = Workflow.make("Reuse", { payload, idempotencyKey, success: Schema.Array(Schema.Number) })
    let executions = 0
    const count = (name: string) =>
      Activity.make({ name, success: Schema.Number, execute: Effect.sync(() => ++executions) })
    const handler = Reuse.toLayer(Effect.fnUntraced(function*() {
      return [yield* count("observe"), yield* count("observe"), yield* count("observe/2"), yield* count("observe/3")]
    }))
    return Effect.gen(function*() {
      expect(yield* Reuse.execute({ id: "a" })).toStrictEqual([1, 1, 2, 3])
      expect(executions).toBe(3)
    }).pipe(Effect.provide(handler.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
  })

  it.effect("stores a signal sent before the execution starts, and keeps the first of two", () => {
    const Signals = Workflow.make("Signals", { payload, idempotencyKey, success: Schema.String })
    const Signal = DurableDeferred.make("signal", { success: Schema.String })
    const handler = Signals.toLayer(() => DurableDeferred.await(Signal))
    return Effect.gen(function*() {
      const token = DurableDeferred.tokenFromExecutionId(Signal, {
        workflow: Signals,
        executionId: yield* Signals.executionId({ id: "a" })
      })
      yield* DurableDeferred.succeed(Signal, { token, value: "first" })
      yield* DurableDeferred.succeed(Signal, { token, value: "second" })
      expect(yield* Signals.execute({ id: "a" })).toBe("first")
    }).pipe(Effect.provide(handler.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
  })

  it.effect("journals the winner of a race between an activity and a signal, and replays the body once", () => {
    const Race = Workflow.make("Race", { payload, idempotencyKey, success: Schema.String })
    const Signal = DurableDeferred.make("signal")
    let runs = 0
    let observing = false
    const handler = Race.toLayer(Effect.fnUntraced(function*() {
      runs += 1
      const winner = yield* DurableDeferred.raceAll({
        name: "wait/1",
        success: Schema.String,
        error: Schema.Never,
        effects: [
          Activity.make({
            name: "observe/1",
            success: Schema.String,
            execute: Effect.andThen(Effect.sync(() => void (observing = true)), Effect.never)
          }),
          Effect.as(DurableDeferred.await(Signal), "signal")
        ]
      })
      // read back on replay, without racing again
      return yield* Activity.make({ name: "after", success: Schema.String, execute: Effect.succeed(winner) })
    }))
    return Effect.gen(function*() {
      const fiber = yield* Effect.forkChild(Race.execute({ id: "a" }), { startImmediately: true })
      const executionId = yield* Race.executionId({ id: "a" })
      yield* eventually(Effect.sync(() => observing))
      // a running execution cannot be told from an unknown one
      expect(yield* Race.poll(executionId)).toStrictEqual(Option.none())
      yield* DurableDeferred.succeed(Signal, {
        token: DurableDeferred.tokenFromExecutionId(Signal, { workflow: Race, executionId }),
        value: undefined
      })
      expect(yield* Fiber.join(fiber)).toBe("signal")
      expect(runs).toBe(2)
    }).pipe(Effect.provide(handler.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
  })

  it.effect("suspends on a failing activity with SuspendOnFailure, and runs it again on resume", () => {
    const Suspending = Workflow.make("Suspending", {
      payload,
      idempotencyKey,
      success: Schema.Number,
      annotations: Context.make(Workflow.SuspendOnFailure, true)
    })
    let executions = 0
    const handler = Suspending.toLayer(() =>
      Activity.make({
        name: "flaky",
        success: Schema.Number,
        execute: Effect.suspend(() => ++executions === 1 ? Effect.die("a bad deploy") : Effect.succeed(executions))
      })
    )
    return Effect.gen(function*() {
      const executionId = yield* Suspending.execute({ id: "a" }, { discard: true })
      yield* eventually(Effect.map(Suspending.poll(executionId), Option.isSome))
      const suspended = yield* Suspending.poll(executionId)
      expect(Option.map(suspended, (result) => result._tag)).toStrictEqual(Option.some("Suspended"))
      yield* Suspending.resume(executionId)
      expect(yield* Suspending.execute({ id: "a" })).toBe(2)
    }).pipe(Effect.provide(handler.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
  })
})
