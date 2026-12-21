/**
 * The service that allocates what a `Submission.Lane` asks for, once per submission: the next nonce of a `Counter`
 * lane, the exclusive use of a `Lease` lane, nothing on a `None` lane. The lanes are in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission).
 *
 * @example
 * ```ts
 * import type * as Submission from "@effect-blockchain/core/Submission"
 * import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
 * import * as Effect from "effect/Effect"
 *
 * declare const lane: Submission.Lane
 *
 * const program = Effect.gen(function*() {
 *   const sequencer = yield* Sequencer.Sequencer
 *   // the same sequence however often `payment-42` allocates
 *   const sequence = yield* sequencer.allocate({ lane, key: "payment-42" })
 *   // sign and broadcast at `sequence`, then, once the submission ended:
 *   yield* sequencer.release({ lane, key: "payment-42" })
 * }).pipe(Effect.provide(Sequencer.layerMemory))
 * ```
 *
 * @since 0.1.0
 */
import type * as Submission from "@effect-blockchain/core/Submission"
import * as BigInt_ from "effect/BigInt"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"

/**
 * `allocate` was called with a `key` whose allocation already ended, by `release` or by `abandon`. A key names one
 * submission and is never used for a second one.
 *
 * @since 0.1.0
 * @category errors
 */
export class AllocationEnded extends Schema.TaggedError<AllocationEnded>()("AllocationEnded", {
  key: Schema.String
}) {}

/**
 * One allocation that is still held, as `allocations` lists it. `sequence` is the nonce of a `Counter` lane or the
 * sequence number a `Lease` was taken at.
 *
 * @since 0.1.0
 * @category models
 */
export interface Allocation {
  readonly lane: "Counter" | "Lease"
  readonly laneKey: string
  readonly key: string
  readonly sequence: bigint
}

/**
 * Allocates sequences per lane and per submission. `key` names one submission, and `lane` is the one its
 * `Submission.lane` answers. `TransactionWorkflow` passes the execution id of the submission as its `key`.
 *
 * **Contract of a layer**
 *
 * A layer stores one row per allocation: the `key` (unique), the lane key, the lane tag, the sequence and a state
 * (held, released or abandoned). The row is the only state, so that one table is enough.
 *
 * - `allocate` reads the row of `key` first, and answers its sequence when the row is held. Otherwise it reads
 *   `floor`, computes the sequence and inserts the row, all under a lock on the lane and in one transaction. A crash
 *   after the commit and before the caller signs therefore loses nothing: the caller allocates again with the same
 *   `key` and reads the same sequence. A crash before the commit stored nothing.
 * - The last sequence of a `Counter` lane is the highest sequence among its rows that are not abandoned, released
 *   rows included: a released sequence can belong to a transaction that is still in the mempool. A released row may
 *   be deleted once `floor` is above its sequence.
 * - A `Lease` lane is held while one of its rows is held.
 * - `release` and `abandon` are safe to call again after they succeeded, and for a `key` that allocated nothing.
 *
 * @since 0.1.0
 * @category services
 */
export class Sequencer extends Context.Service<Sequencer, {
  /**
   * Answers the sequence of `key` on `lane`, allocating it on the first call: the highest of `floor` and the last
   * allocation plus 1 on a `Counter` lane, `floor` on a `Lease` lane once no other key holds the lane, and
   * `undefined` on a `None` lane, where nothing is stored. On a held `Lease` lane it waits for the `release` of the
   * holder. Fails with the error of `floor`, and with {@link AllocationEnded} when the allocation of `key` ended.
   */
  readonly allocate: <E = never, R = never>(options: {
    readonly lane: Submission.Lane<E, R>
    readonly key: string
  }) => Effect.Effect<bigint | undefined, E | AllocationEnded, R>
  /**
   * Ends the allocation of `key` once its submission ended: a `Lease` lane is free again, and a `Counter` sequence
   * stays counted as used.
   */
  readonly release: (options: {
    readonly lane: Submission.Lane<unknown, unknown>
    readonly key: string
  }) => Effect.Effect<void>
  /**
   * Gives back the sequence of `key` when no transaction was broadcast at it, and answers whether the lane has no
   * gap. `true`: the allocation ended and the sequence is allocated again, which is always the case on a `Lease` or
   * `None` lane and for a `key` that allocated nothing. `false`: a later sequence of the `Counter` lane is allocated,
   * so the sequence would leave a gap. The allocation is then unchanged: the caller sends a `fill` transaction at
   * the sequence and calls `release`.
   */
  readonly abandon: (options: {
    readonly lane: Submission.Lane<unknown, unknown>
    readonly key: string
  }) => Effect.Effect<boolean>
  /**
   * Lists the allocations still held on the lane `laneKey`, by sequence. An allocation that stays listed after its
   * submission stopped, such as an execution an operator interrupted, holds a sequence no transaction uses.
   */
  readonly allocations: (laneKey: string) => Effect.Effect<ReadonlyArray<Allocation>>
}>()("@effect-blockchain/workflow/Sequencer") {}

interface Row {
  readonly lane: "Counter" | "Lease"
  readonly laneKey: string
  readonly sequence: bigint
  state: "Held" | "Released" | "Abandoned"
}

/**
 * A {@link Sequencer} that keeps its allocations in memory, for tests and for a single process that needs no
 * recovery: a restart forgets every allocation.
 *
 * @since 0.1.0
 * @category layers
 */
export const layerMemory: Layer.Layer<Sequencer> = Layer.effect(
  Sequencer,
  Effect.sync(() => {
    const rows = new Map<string, Row>()
    // the last sequence allocated on each `Counter` lane
    const last = new Map<string, bigint>()
    // completed when the `Lease` lane is released
    const leases = new Map<string, Deferred.Deferred<void>>()
    // one lock per lane: `floor` reads the chain, and a slow read must not hold the other lanes
    const locks = new Map<string, Semaphore.Semaphore>()
    const locked = (laneKey: string) => {
      const lock = locks.get(laneKey) ?? Semaphore.makeUnsafe(1)
      locks.set(laneKey, lock)
      return lock.withPermits(1)
    }

    const stored = (key: string): Effect.Effect<bigint | undefined, AllocationEnded> => {
      const row = rows.get(key)
      if (row === undefined) return Effect.succeed(undefined)
      return row.state === "Held" ? Effect.succeed(row.sequence) : Effect.fail(new AllocationEnded({ key }))
    }

    const allocate: Sequencer["Service"]["allocate"] = Effect.fnUntraced(function*({ key, lane }) {
      if (lane._tag === "None") return undefined
      while (true) {
        const taken = yield* locked(lane.key)(Effect.gen(function*() {
          const sequence = yield* stored(key)
          if (sequence !== undefined) return { sequence }
          const held = lane._tag === "Lease" ? leases.get(lane.key) : undefined
          if (held !== undefined) return { held }
          const floor = yield* lane.floor
          // the lock is the lane's: the same key may have been allocated on another lane meanwhile
          const raced = yield* stored(key)
          if (raced !== undefined) return { sequence: raced }
          const previous = last.get(lane.key)
          const next = lane._tag === "Lease" || previous === undefined
            ? floor
            : BigInt_.max(floor, previous + BigInt(1))
          rows.set(key, { lane: lane._tag, laneKey: lane.key, sequence: next, state: "Held" })
          if (lane._tag === "Lease") leases.set(lane.key, Deferred.makeUnsafe())
          else last.set(lane.key, next)
          return { sequence: next }
        }))
        if (taken.sequence !== undefined) return taken.sequence
        yield* Deferred.await(taken.held)
      }
    })

    const end = (row: Row, state: "Released" | "Abandoned") =>
      Effect.suspend(() => {
        row.state = state
        if (row.lane !== "Lease") return Effect.void
        const held = leases.get(row.laneKey)
        leases.delete(row.laneKey)
        return held === undefined ? Effect.void : Deferred.succeed(held, undefined)
      })

    const abandonRow = (row: Row): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        if (row.state === "Abandoned") return Effect.succeed(true)
        if (row.state === "Released") return Effect.succeed(false)
        if (row.lane === "Counter") {
          if (last.get(row.laneKey) !== row.sequence) return Effect.succeed(false)
          // the highest sequence still counted below this one, or none: `floor` then decides alone
          const below = [...rows.values()].filter((each) =>
            each !== row && each.laneKey === row.laneKey && each.state !== "Abandoned"
          ).map((each) => each.sequence)
          if (below.length === 0) last.delete(row.laneKey)
          else last.set(row.laneKey, below.reduce((a, b) => BigInt_.max(a, b)))
        }
        return Effect.as(end(row, "Abandoned"), true)
      })

    return Sequencer.of({
      allocate,
      release: ({ key }) =>
        Effect.suspend(() => {
          const known = rows.get(key)
          if (known === undefined) return Effect.void
          return locked(known.laneKey)(
            Effect.suspend(() => known.state === "Held" ? end(known, "Released") : Effect.void)
          )
        }),
      abandon: ({ key }) =>
        Effect.suspend(() => {
          const row = rows.get(key)
          if (row === undefined) return Effect.succeed(true)
          return locked(row.laneKey)(abandonRow(row))
        }),
      allocations: (laneKey) =>
        Effect.sync(() =>
          [...rows].filter(([, row]) => row.laneKey === laneKey && row.state === "Held")
            .map(([key, row]) => ({ lane: row.lane, laneKey, key, sequence: row.sequence }))
            .sort((a, b) => Number(a.sequence - b.sequence))
        )
    })
  })
)
