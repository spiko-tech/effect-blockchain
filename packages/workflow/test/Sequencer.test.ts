import type * as Submission from "@effect-blockchain/core/Submission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"

const counter = (floor: bigint | Effect.Effect<bigint, string>) => ({
  _tag: "Counter" as const,
  key: "evm:1:0xabc",
  floor: typeof floor === "bigint" ? Effect.succeed(floor) : floor
})

const lease = (floor: bigint) => ({ _tag: "Lease" as const, key: "stellar:GABC", floor: Effect.succeed(floor) })

const test = <A, E>(name: string, body: (sequencer: Sequencer.Sequencer["Service"]) => Effect.Effect<A, E>) =>
  it.effect(name, () => Effect.flatMap(Sequencer.Sequencer, body).pipe(Effect.provide(Sequencer.layerMemory)))

describe("Sequencer.layerMemory", () => {
  test("answers the same sequence for the same key, without reading the floor again", (sequencer) =>
    Effect.gen(function*() {
      let reads = 0
      const lane = counter(Effect.sync(() => BigInt(7 + reads++)))
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBe(BigInt(7))
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBe(BigInt(7))
      expect(reads).toBe(1)
    }))

  test("gives a Counter lane the highest of the floor and the last allocation plus 1", (sequencer) =>
    Effect.gen(function*() {
      expect(yield* sequencer.allocate({ lane: counter(BigInt(5)), key: "a" })).toBe(BigInt(5))
      // the chain has not seen the first transaction yet
      expect(yield* sequencer.allocate({ lane: counter(BigInt(5)), key: "b" })).toBe(BigInt(6))
      // a transaction sent outside the sequencer moved the floor
      expect(yield* sequencer.allocate({ lane: counter(BigInt(9)), key: "c" })).toBe(BigInt(9))
      expect(yield* sequencer.allocations("evm:1:0xabc")).toStrictEqual([
        { lane: "Counter", laneKey: "evm:1:0xabc", key: "a", sequence: BigInt(5) },
        { lane: "Counter", laneKey: "evm:1:0xabc", key: "b", sequence: BigInt(6) },
        { lane: "Counter", laneKey: "evm:1:0xabc", key: "c", sequence: BigInt(9) }
      ])
    }))

  test("allocates on a lane while the floor of another one is being read", (sequencer) =>
    Effect.gen(function*() {
      const stalled = yield* Effect.forkChild(sequencer.allocate({ lane: counter(Effect.never), key: "a" }))
      yield* Effect.yieldNow
      expect(yield* sequencer.allocate({ lane: lease(BigInt(3)), key: "b" })).toBe(BigInt(3))
      yield* sequencer.release({ lane: lease(BigInt(3)), key: "b" })
      yield* Fiber.interrupt(stalled)
    }))

  test("keeps a released Counter sequence counted as used", (sequencer) =>
    Effect.gen(function*() {
      const lane = counter(BigInt(0))
      yield* sequencer.allocate({ lane, key: "a" })
      yield* sequencer.release({ lane, key: "a" })
      yield* sequencer.release({ lane, key: "a" })
      expect(yield* sequencer.allocate({ lane, key: "b" })).toBe(BigInt(1))
      expect(yield* sequencer.allocations(lane.key)).toHaveLength(1)
    }))

  test("stores nothing when the floor fails", (sequencer) =>
    Effect.gen(function*() {
      expect(yield* Effect.flip(sequencer.allocate({ lane: counter(Effect.fail("down")), key: "a" }))).toBe("down")
      expect(yield* sequencer.allocate({ lane: counter(BigInt(3)), key: "a" })).toBe(BigInt(3))
    }))

  test("allocates nothing on a None lane", (sequencer) =>
    Effect.gen(function*() {
      const lane: Submission.Lane = { _tag: "None" }
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBeUndefined()
      expect(yield* sequencer.abandon({ lane, key: "a" })).toBe(true)
      yield* sequencer.release({ lane, key: "a" })
    }))

  test("gives a Lease lane to one key at a time, at its floor", (sequencer) =>
    Effect.gen(function*() {
      expect(yield* sequencer.allocate({ lane: lease(BigInt(4)), key: "a" })).toBe(BigInt(4))
      expect(yield* sequencer.allocate({ lane: lease(BigInt(4)), key: "a" })).toBe(BigInt(4))
      const waiting = yield* Effect.forkChild(sequencer.allocate({ lane: lease(BigInt(5)), key: "b" }), {
        startImmediately: true
      })
      yield* Effect.yieldNow
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* sequencer.release({ lane: lease(BigInt(5)), key: "a" })
      expect(yield* Fiber.join(waiting)).toBe(BigInt(5))
      expect(yield* sequencer.allocations("stellar:GABC")).toStrictEqual([
        { lane: "Lease", laneKey: "stellar:GABC", key: "b", sequence: BigInt(5) }
      ])
    }))

  test("frees a Lease lane on abandon", (sequencer) =>
    Effect.gen(function*() {
      yield* sequencer.allocate({ lane: lease(BigInt(4)), key: "a" })
      expect(yield* sequencer.abandon({ lane: lease(BigInt(4)), key: "a" })).toBe(true)
      expect(yield* sequencer.allocate({ lane: lease(BigInt(4)), key: "b" })).toBe(BigInt(4))
    }))

  test("gives the last Counter sequence back on abandon, and keeps one that would leave a gap", (sequencer) =>
    Effect.gen(function*() {
      const lane = counter(BigInt(0))
      yield* sequencer.allocate({ lane, key: "a" })
      yield* sequencer.allocate({ lane, key: "b" })
      // sequence 1 is allocated: giving 0 back would leave a gap
      expect(yield* sequencer.abandon({ lane, key: "a" })).toBe(false)
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBe(BigInt(0))
      expect(yield* sequencer.abandon({ lane, key: "b" })).toBe(true)
      expect(yield* sequencer.abandon({ lane, key: "b" })).toBe(true)
      expect(yield* sequencer.allocate({ lane, key: "c" })).toBe(BigInt(1))
      // a key that allocated nothing leaves no gap
      expect(yield* sequencer.abandon({ lane, key: "unknown" })).toBe(true)
    }))

  test("refuses to allocate a key whose allocation ended", (sequencer) =>
    Effect.gen(function*() {
      const lane = counter(BigInt(0))
      yield* sequencer.allocate({ lane, key: "a" })
      yield* sequencer.release({ lane, key: "a" })
      expect(yield* Effect.flip(sequencer.allocate({ lane, key: "a" }))).toStrictEqual(
        new Sequencer.AllocationEnded({ key: "a" })
      )
      // released, so it was used: it cannot be given back
      expect(yield* sequencer.abandon({ lane, key: "a" })).toBe(false)
    }))
})
