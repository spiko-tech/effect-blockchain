import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import * as SimulatedWorld from "./stories/SimulatedWorld.ts"
import * as Story from "./stories/Story.ts"
import * as World from "./stories/World.ts"

// the message a story fails with, and what its reporter received
const failureOf = (
  story: Effect.Effect<void, never, World.World | Scope.Scope>,
  world = SimulatedWorld.layerOf("Counter")
) =>
  Effect.gen(function*() {
    const reports: Array<string> = []
    const exit = yield* story.pipe(
      Effect.scoped,
      Effect.provideService(Story.Reporter, (report) => Effect.sync(() => void reports.push(report))),
      Effect.provide(world),
      Effect.exit
    )
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    return { message: error instanceof Error ? error.message : undefined, reports }
  })

// the simulated chain, declared without a way to drop a transaction from its pool
const withoutDrop = Layer.effect(
  World.World,
  Effect.map(World.World, (world) =>
    World.World.of({
      ...world,
      name: "a node without drop",
      capabilities: new Set([...world.capabilities].filter((capability) => capability !== "DropFromPool")),
      absent: { DropFromPool: "its pool cannot be edited" }
    }))
).pipe(Layer.provide(SimulatedWorld.layerOf("Counter")))

describe("World.declare", () => {
  it("adds the capabilities of the lane, and the reason the other lanes are absent", () => {
    const { absent, capabilities } = World.declare({
      lane: "Lease",
      present: World.capabilities.filter((capability) =>
        capability !== "CounterLane" && capability !== "LeaseLane" && capability !== "NoneLane" &&
        capability !== "Sequences" && capability !== "VisiblePool"
      ),
      absent: { VisiblePool: "its pool is hidden" }
    })
    expect(capabilities.has("LeaseLane") && capabilities.has("Sequences")).toBe(true)
    expect(absent).toStrictEqual({
      CounterLane: "the account is on a Lease lane",
      NoneLane: "the account is on a Lease lane",
      VisiblePool: "its pool is hidden"
    })
  })

  it("refuses a capability that is neither present nor absent with a reason, or both", () => {
    expect(() => World.declare({ lane: "None", present: ["ManualBlocks"], absent: {} })).toThrow(
      "VisiblePool is neither present nor absent with a reason"
    )
    expect(() =>
      World.declare({
        lane: "None",
        present: ["ManualBlocks"],
        absent: Object.fromEntries(World.capabilities.map((capability) => [capability, "it has none"]))
      })
    ).toThrow("NoneLane is declared both present and absent (it has none)")
  })
})

describe("Story", () => {
  it("names each capability a world lacks, with the reason", () => {
    const world = {
      name: "a node without drop",
      capabilities: new Set<World.Capability>(["VisiblePool"]),
      absent: { DropFromPool: "its pool cannot be edited" }
    }
    expect(Story.unmet({ requires: ["VisiblePool"] }, world)).toStrictEqual([])
    expect(Story.unmet({ requires: ["VisiblePool", "DropFromPool", "Reorganise"] }, world)).toStrictEqual([
      "a node without drop lacks DropFromPool: its pool cannot be edited",
      "a node without drop lacks Reorganise: no reason given"
    ])
  })

  it.effect("reports the steps run and the step that failed", () =>
    Effect.gen(function*() {
      const { message, reports } = yield* failureOf(Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aTransactionPendingInThePool("payment-1")
        yield* when.aBlockIsProduced()
        yield* then.theOutcomeIs("payment-1", { _tag: "Cancelled" })
      }))
      const steps = [
        "Steps of the story:",
        "  + given a transaction of payment-1 pending in the pool",
        "  + when a block is produced",
        "  x then the outcome of payment-1 is Cancelled"
      ].join("\n")
      expect(message?.startsWith(`${steps}\n\n`)).toBe(true)
      expect(message).toContain("Confirmed")
      // the end check is skipped: the failure reports only itself
      expect(reports).toStrictEqual([steps])
    }))

  it.effect("fails at the end on an execution still running", () =>
    Effect.gen(function*() {
      const { message } = yield* failureOf(Effect.gen(function*() {
        const { given } = yield* Story.make()
        yield* given.aTransactionPendingInThePool("payment-1")
      }))
      expect(message).toContain("The story ends with work it did not account for:")
      expect(message).toContain("  - the execution of payment-1 is still running")
      expect(message).toContain("  + given a transaction of payment-1 pending in the pool")
    }))

  it.effect("fails at the end on an outcome no step asserted", () =>
    Effect.gen(function*() {
      const { message } = yield* failureOf(Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aTransactionPendingInThePool("payment-1")
        yield* when.aBlockIsProduced()
        yield* given.aTransactionPendingInThePool("payment-2")
        yield* when.aBlockIsProduced()
        yield* then.theOriginalIsMined("payment-2")
      }))
      expect(message).toContain("  - no step asserted the outcome of payment-1")
      expect(message).not.toContain("outcome of payment-2")
      expect(message).not.toContain("still running")
      expect(message).not.toContain("no step observed")
    }))

  it.effect("fails at the end on an attempt no step observed", () =>
    Effect.gen(function*() {
      const { message } = yield* failureOf(Effect.gen(function*() {
        const { then, when } = yield* Story.make()
        yield* when.theExecutionIsCancelled("payment-1")
        yield* when.aTransactionIsSubmitted("payment-1")
        yield* then.theOutcomeIs("payment-1", { _tag: "Cancelled" })
      }))
      expect(message).toMatch(/ {2}- no step observed attempt 1 of payment-1 \(0x[0-9a-f]+\)/)
      expect(message).not.toContain("no step asserted")
    }))

  // the story as a test body, on the world of a lane
  const passes = (
    story: Effect.Effect<void, never, World.World | Scope.Scope>,
    world: Layer.Layer<World.World>
  ) => story.pipe(Effect.scoped, Effect.provide(world))

  it.effect("waits for the cancel of an execution whose activity names another one already used", () =>
    passes(
      Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aTransactionThatNeverReachesTheNode("payment-1")
        yield* given.aTransactionThatNeverReachesTheNode("payment-2")
        // each cancel starts `observe/2` in its own execution: the second one adds no name to the session
        yield* when.theExecutionIsCancelled("payment-2")
        yield* when.theExecutionIsCancelled("payment-1")
        yield* when.theChainPassesTheValidityOf("payment-1")
        yield* then.itEndsCancelledWithoutAFiller("payment-1", "None")
        yield* then.itEndsCancelledWithoutAFiller("payment-2", "None")
        yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Expired", "Cancelled"])
        yield* then.theHooksWereTold("payment-2", ["Prepared", "Signed", "Broadcast", "Expired", "Cancelled"])
      }),
      SimulatedWorld.layerOf("None")
    ))

  it.effect("accepts a replacement the hooks were told before the step that asserts it", () =>
    passes(
      Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aTransactionPendingInThePool("payment-1")
        yield* when.theFeeIsBumped("payment-1")
        // the wait for another transaction leaves the workflow the time to replace: `Replaced` is told by then
        yield* given.aTransactionPendingInThePool("payment-2")
        yield* then.aReplacementIsPendingInThePool("payment-1")
        yield* when.aBlockIsProduced()
        yield* then.theReplacementIsMined("payment-1")
        yield* then.theOriginalIsMined("payment-2")
      }),
      SimulatedWorld.layerOf("Counter")
    ))

  it.effect("refuses a step whose capability the world lacks", () =>
    Effect.gen(function*() {
      const { message } = yield* failureOf(
        Effect.gen(function*() {
          const { given, when } = yield* Story.make()
          yield* given.aTransactionPendingInThePool("payment-1")
          yield* when.theNodeDropsTheTransaction("payment-1")
        }),
        withoutDrop
      )
      expect(message).toContain("  x when the node drops the transaction of payment-1 from its pool")
      expect(message).toContain("a node without drop lacks DropFromPool: the story must list it in `requires`")
    }))
})
