// The contract of a `Sequencer` layer: `Sequencer.test.ts` runs it on `layerMemory` and `Sequencer.postgres.test.ts` on
// `layerSql`. Each test builds its own layer, so the SQL one gets its own tables.
import type * as Submission from "@effect-blockchain/core/Submission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"

const counter = (floor: bigint | Effect.Effect<bigint, string>) => ({
  _tag: "Counter" as const,
  key: "evm:1:0xabc",
  floor: typeof floor === "bigint" ? Effect.succeed(floor) : floor
})

const lease = (floor: bigint | Effect.Effect<bigint, string>) => ({
  _tag: "Lease" as const,
  key: "stellar:GABC",
  floor: typeof floor === "bigint" ? Effect.succeed(floor) : floor
})

// waits in real time, for what happens in the database or in another fiber
const pause = (millis: number) => Effect.promise(() => new Promise((resolve) => setTimeout(resolve, millis)))

export const suite = (makeLayer: () => Layer.Layer<Sequencer.Sequencer>) => {
  const test = <A, E>(name: string, body: (sequencer: Sequencer.Sequencer["Service"]) => Effect.Effect<A, E>) =>
    it.live(name, () => Effect.flatMap(Sequencer.Sequencer, body).pipe(Effect.provide(makeLayer())))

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
      yield* pause(50)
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
      yield* pause(50)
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

  test("reads the floor of a Lease lane once the lane is free, and frees the lane when the floor fails", (sequencer) =>
    Effect.gen(function*() {
      let floor = BigInt(4)
      const lane = lease(Effect.sync(() => floor))
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBe(BigInt(4))
      const waiting = yield* Effect.forkChild(sequencer.allocate({ lane, key: "b" }), { startImmediately: true })
      yield* pause(50)
      // the transaction of the holder moves the floor before the lane is released
      floor = BigInt(5)
      yield* sequencer.release({ lane, key: "a" })
      expect(yield* Fiber.join(waiting)).toBe(BigInt(5))
      yield* sequencer.release({ lane, key: "b" })
      expect(yield* Effect.flip(sequencer.allocate({ lane: lease(Effect.fail("down")), key: "c" }))).toBe("down")
      expect(yield* sequencer.allocations(lane.key)).toStrictEqual([])
      expect(yield* sequencer.allocate({ lane, key: "d" })).toBe(BigInt(5))
    }))

  test("prunes ended allocations and keeps the last sequence of a Counter lane", (sequencer) =>
    Effect.gen(function*() {
      const lane = counter(BigInt(0))
      for (const key of ["a", "b", "c", "d"]) yield* sequencer.allocate({ lane, key })
      yield* sequencer.release({ lane, key: "a" })
      yield* sequencer.release({ lane, key: "b" })
      expect(yield* sequencer.abandon({ lane, key: "d" })).toBe(true)
      yield* sequencer.allocate({ lane: lease(BigInt(7)), key: "l" })
      yield* sequencer.release({ lane: lease(BigInt(7)), key: "l" })
      // nothing ended before the epoch
      expect(yield* sequencer.prune({ endedBefore: 0 })).toBe(0)
      // `a`, `d` and `l` go, `b` stays as the highest released sequence, and `c` is held
      expect(yield* sequencer.prune({ endedBefore: Date.now() + 60_000 })).toBe(3)
      expect(yield* sequencer.prune({ endedBefore: Date.now() + 60_000 })).toBe(0)
      expect(yield* sequencer.allocations(lane.key)).toStrictEqual([
        { lane: "Counter", laneKey: lane.key, key: "c", sequence: BigInt(2) }
      ])
      // the lane goes on above its last sequence, whatever the floor says
      expect(yield* sequencer.abandon({ lane, key: "c" })).toBe(true)
      expect(yield* sequencer.allocate({ lane, key: "e" })).toBe(BigInt(2))
      // every key that ended before is forgotten, the one whose row was kept for the lane included
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBe(BigInt(3))
      expect(yield* sequencer.allocate({ lane, key: "b" })).toBe(BigInt(4))
    }))

  test("lets the only key of a Counter lane allocate again after a prune, above its last sequence", (sequencer) =>
    Effect.gen(function*() {
      const lane = counter(BigInt(5))
      const later = { endedBefore: Date.now() + 60_000 }
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBe(BigInt(5))
      yield* sequencer.release({ lane, key: "a" })
      expect(yield* Effect.flip(sequencer.allocate({ lane, key: "a" }))).toStrictEqual(
        new Sequencer.AllocationEnded({ key: "a" })
      )
      expect(yield* sequencer.prune(later)).toBe(0)
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBe(BigInt(6))
      yield* sequencer.release({ lane, key: "a" })
      // the row kept before is now below the last one of the lane
      expect(yield* sequencer.prune(later)).toBe(1)
      expect(yield* sequencer.prune(later)).toBe(0)
      expect(yield* sequencer.allocate({ lane, key: "a" })).toBe(BigInt(7))
    }))

  const signed = (hash: string, kind: Sequencer.AttemptKind = "Sign"): Sequencer.RecordedAttempt => ({
    kind,
    hash,
    attempt: `{"hash":"${hash}"}`
  })

  test("answers the first transaction recorded for a position to every later caller", (sequencer) =>
    Effect.gen(function*() {
      expect(yield* sequencer.record({ key: "a", position: 1, attempt: signed("h1"), previous: [] }))
        .toStrictEqual(signed("h1"))
      // the same step ran again and signed other bytes
      expect(yield* sequencer.record({ key: "a", position: 1, attempt: signed("other"), previous: [] }))
        .toStrictEqual(signed("h1"))
      // the kind stored is answered too: the caller sees that another step signed the position
      expect(yield* sequencer.record({ key: "a", position: 1, attempt: signed("filler", "Fill"), previous: [] }))
        .toStrictEqual(signed("h1"))
      // another key has its own positions
      expect(yield* sequencer.record({ key: "b", position: 1, attempt: signed("other"), previous: [] }))
        .toStrictEqual(signed("other"))
    }))

  test("records a replacement after the attempts the caller holds, and refuses another history", (sequencer) =>
    Effect.gen(function*() {
      yield* sequencer.record({ key: "a", position: 1, attempt: signed("h1"), previous: [] })
      const replacement = signed("h2", "Replace")
      expect(yield* sequencer.record({ key: "a", position: 2, attempt: replacement, previous: [signed("h1")] }))
        .toStrictEqual(replacement)
      // a runner that holds another first attempt signs nothing the others continue from
      expect(
        yield* Effect.flip(
          sequencer.record({ key: "a", position: 2, attempt: signed("x2", "Replace"), previous: [signed("x1")] })
        )
      ).toStrictEqual(new Sequencer.AttemptsDiverged({ key: "a", position: 1 }))
      expect(
        yield* Effect.flip(
          sequencer.record({
            key: "a",
            position: 3,
            attempt: signed("x3", "Replace"),
            previous: [signed("h1"), signed("x2", "Replace")]
          })
        )
      ).toStrictEqual(new Sequencer.AttemptsDiverged({ key: "a", position: 2 }))
      // nothing of the refused history is stored
      expect(
        yield* sequencer.record({
          key: "a",
          position: 3,
          attempt: signed("h3", "Replace"),
          previous: [signed("h1"), replacement]
        })
      ).toStrictEqual(signed("h3", "Replace"))
    }))

  test("stores the earlier attempts of an execution that signed them before it recorded any", (sequencer) =>
    Effect.gen(function*() {
      // an execution started on a version that recorded nothing replaces its second attempt
      const previous = [signed("h1"), signed("h2", "Replace")]
      expect(yield* sequencer.record({ key: "a", position: 3, attempt: signed("h3", "Replace"), previous }))
        .toStrictEqual(signed("h3", "Replace"))
      expect(yield* sequencer.record({ key: "a", position: 1, attempt: signed("other"), previous: [] }))
        .toStrictEqual(signed("h1"))
      expect(
        yield* Effect.flip(
          sequencer.record({ key: "a", position: 2, attempt: signed("x2", "Replace"), previous: [signed("other")] })
        )
      ).toStrictEqual(new Sequencer.AttemptsDiverged({ key: "a", position: 1 }))
      // a caller that holds fewer attempts than the position it records holds no history of the submission
      expect(yield* Effect.flip(sequencer.record({ key: "c", position: 2, attempt: signed("h2"), previous: [] })))
        .toStrictEqual(new Sequencer.AttemptsDiverged({ key: "c", position: 1 }))
    }))

  test("answers one transaction to callers that record the same position at once", (sequencer) =>
    Effect.gen(function*() {
      const answers = yield* Effect.forEach(
        Array.from({ length: 16 }, (_, index) => signed(`h${index}`)),
        (attempt) => sequencer.record({ key: "a", position: 1, attempt, previous: [] }),
        { concurrency: "unbounded" }
      )
      expect(new Set(answers.map((answer) => answer.hash)).size).toBe(1)
    }))

  test("forgets the transactions of a key, and of that key only", (sequencer) =>
    Effect.gen(function*() {
      yield* sequencer.record({ key: "a", position: 1, attempt: signed("h1"), previous: [] })
      yield* sequencer.record({ key: "b", position: 1, attempt: signed("h1"), previous: [] })
      yield* sequencer.forget({ key: "a" })
      yield* sequencer.forget({ key: "never-recorded" })
      expect(yield* sequencer.record({ key: "a", position: 1, attempt: signed("again"), previous: [] }))
        .toStrictEqual(signed("again"))
      expect(yield* sequencer.record({ key: "b", position: 1, attempt: signed("again"), previous: [] }))
        .toStrictEqual(signed("h1"))
    }))
}
