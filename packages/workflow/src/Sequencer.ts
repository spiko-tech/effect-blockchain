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
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as SqlClient from "effect/sql/SqlClient"
import type * as SqlError from "effect/sql/SqlError"
import * as SqlSchema from "./internal/sqlSchema.ts"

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
 * `record` was called with `previous` attempts that are not the ones stored for `key`: at `position`, another
 * transaction is recorded. The caller holds a history of the submission that no other runner continues from, and
 * signs nothing more.
 *
 * @since 0.3.0
 * @category errors
 */
export class AttemptsDiverged extends Schema.TaggedError<AttemptsDiverged>()("AttemptsDiverged", {
  key: Schema.String,
  position: Schema.Number
}) {}

/**
 * What signed a recorded transaction: `Sign` for `Submission.sign`, `Replace` for `replace` and `Fill` for `fill`.
 *
 * @since 0.3.0
 * @category models
 */
export type AttemptKind = "Sign" | "Replace" | "Fill"

/**
 * One signed transaction of a submission, as `record` stores it. `hash` identifies the transaction and `attempt` is
 * the whole signed attempt, both as text the caller encodes and decodes.
 *
 * @since 0.3.0
 * @category models
 */
export interface RecordedAttempt {
  readonly kind: AttemptKind
  readonly hash: string
  readonly attempt: string
}

/**
 * One allocation that is still held, as `allocations` lists it. `sequence` is the nonce of a `Counter` lane or the
 * sequence number a `Lease` was taken at, and `undefined` while the holder of a `Lease` lane has not read its floor
 * yet.
 *
 * @since 0.1.0
 * @category models
 */
export interface Allocation {
  readonly lane: "Counter" | "Lease"
  readonly laneKey: string
  readonly key: string
  readonly sequence: bigint | undefined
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
 *   `floor`, computes the sequence and stores the row, under a lock on the lane. A crash after the row is stored and
 *   before the caller signs therefore loses nothing: the caller allocates again with the same `key` and reads the
 *   same sequence. A crash before that stored nothing.
 * - The last sequence of a `Counter` lane is the highest sequence among its rows that are not abandoned, released
 *   rows included: a released sequence can belong to a transaction that is still in the mempool.
 * - A `Lease` lane is held while one of its rows is held, and its `floor` is read while the lane is held, since the
 *   transaction of the previous holder moved it.
 * - `record` stores one row per `key` and position, and never changes it: the first transaction recorded for a
 *   position is the only one, across processes.
 * - `release` and `abandon` are safe to call again after they succeeded, and for a `key` that allocated nothing.
 * - `prune` deletes ended rows only, and never the released row with the highest sequence of a `Counter` lane: every
 *   released row it deletes is below that one, so the last sequence of the lane never goes down and no `floor` has
 *   to be read. The row it keeps no longer belongs to its `key`, which is forgotten like the others: it is stored
 *   under a key of the lane, which starts with `@effect-blockchain/workflow/watermark:`.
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
  /**
   * Stores `attempt` as the transaction signed for `key` at `position`, which counts from 1 over every transaction
   * signed for the submission, and answers the one stored there: `attempt` itself, or the transaction another caller
   * recorded first, which the caller then continues with instead of its own. `previous` holds the transactions the
   * caller has for the positions before, in order: the ones not stored yet are stored, and it fails with
   * {@link AttemptsDiverged} when one of them has another `hash` than the one stored. The caller records a
   * transaction before it broadcasts it.
   */
  readonly record: (options: {
    readonly key: string
    readonly position: number
    readonly attempt: RecordedAttempt
    readonly previous: ReadonlyArray<RecordedAttempt>
  }) => Effect.Effect<RecordedAttempt, AttemptsDiverged>
  /**
   * Deletes the transactions recorded for `key`. `Retention` calls it with the journal of the execution, so that a
   * later submission under the same `key` signs its own transactions.
   */
  readonly forget: (options: { readonly key: string }) => Effect.Effect<void>
  /**
   * Deletes the allocations that ended before `endedBefore`, in Unix milliseconds, and answers how many. A `key`
   * that ended before is forgotten: `allocate` no longer fails with {@link AllocationEnded} for it. One released
   * row stays per `Counter` lane, under a key of the lane, and is not counted.
   */
  readonly prune: (options: { readonly endedBefore: number }) => Effect.Effect<number>
}>()("@effect-blockchain/workflow/Sequencer") {}

// Compares what the caller holds with what is stored, position by position, and answers the rows to store, in order,
// and the transaction of `position`. Nothing is to store when an earlier position holds another transaction
const settleRecord = (
  key: string,
  position: number,
  attempt: RecordedAttempt,
  previous: ReadonlyArray<RecordedAttempt>,
  storedAt: (position: number) => RecordedAttempt | undefined
): Result.Result<
  {
    readonly missing: ReadonlyArray<readonly [position: number, attempt: RecordedAttempt]>
    readonly at: RecordedAttempt
  },
  AttemptsDiverged
> => {
  const missing: Array<readonly [number, RecordedAttempt]> = []
  for (let each = 1; each < position; each++) {
    const mine = previous[each - 1]
    const stored = storedAt(each)
    if (mine === undefined || (stored !== undefined && stored.hash !== mine.hash)) {
      return Result.fail(new AttemptsDiverged({ key, position: each }))
    }
    if (stored === undefined) missing.push([each, mine])
  }
  const stored = storedAt(position)
  if (stored === undefined) missing.push([position, attempt])
  return Result.succeed({ missing, at: stored ?? attempt })
}

interface Row {
  readonly lane: "Counter" | "Lease"
  readonly laneKey: string
  readonly sequence: bigint
  state: "Held" | "Released" | "Abandoned"
  endedAt: number | undefined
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

    // the transactions recorded per key, by position
    const recorded = new Map<string, Map<number, RecordedAttempt>>()

    const record: Sequencer["Service"]["record"] = ({ attempt, key, position, previous }) =>
      // the comparison and the write are one synchronous step: no other fiber runs between them
      Effect.suspend(() => {
        const stored = recorded.get(key) ?? new Map<number, RecordedAttempt>()
        const settled = settleRecord(key, position, attempt, previous, (each) => stored.get(each))
        if (Result.isFailure(settled)) return Effect.fail(settled.failure)
        for (const [each, mine] of settled.success.missing) stored.set(each, mine)
        recorded.set(key, stored)
        return Effect.succeed(settled.success.at)
      })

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
          rows.set(key, { lane: lane._tag, laneKey: lane.key, sequence: next, state: "Held", endedAt: undefined })
          if (lane._tag === "Lease") leases.set(lane.key, Deferred.makeUnsafe())
          else last.set(lane.key, next)
          return { sequence: next }
        }))
        if (taken.sequence !== undefined) return taken.sequence
        yield* Deferred.await(taken.held)
      }
    })

    const end = (row: Row, state: "Released" | "Abandoned") =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        row.state = state
        row.endedAt = now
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
      record,
      forget: ({ key }) => Effect.sync(() => void recorded.delete(key)),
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
        ),
      prune: ({ endedBefore }) =>
        Effect.sync(() => {
          const kept = new Map<string, bigint>()
          for (const row of rows.values()) {
            if (row.lane !== "Counter" || row.state !== "Released") continue
            const highest = kept.get(row.laneKey)
            if (highest === undefined || row.sequence > highest) kept.set(row.laneKey, row.sequence)
          }
          let pruned = 0
          const watermarks: Array<readonly [key: string, row: Row]> = []
          for (const [key, row] of rows) {
            if (row.endedAt === undefined || row.endedAt >= endedBefore) continue
            if (row.lane === "Counter" && row.state === "Released" && kept.get(row.laneKey) === row.sequence) {
              watermarks.push([key, row])
              continue
            }
            rows.delete(key)
            pruned += 1
          }
          // the kept row leaves its key, which may allocate again
          for (const [key, row] of watermarks) {
            rows.delete(key)
            rows.set(watermarkKey(row.laneKey), row)
          }
          return pruned
        })
    })
  })
)

// the key of the released row `prune` keeps for a `Counter` lane
const watermarkPrefix = "@effect-blockchain/workflow/watermark:"
const watermarkKey = (laneKey: string) => `${watermarkPrefix}${laneKey}`

/**
 * The options of {@link layerSql}.
 *
 * @since 0.1.0
 * @category models
 */
export interface SqlOptions {
  /**
   * The prefix of the table names, `transaction_workflow` by default: the allocations are in
   * `<prefix>_allocations`, the signed transactions in `<prefix>_attempts` and the migration history in
   * `<prefix>_migrations`. `Retention.layer` takes the same one.
   */
  readonly prefix?: string | undefined
  /** How often a waiting `allocate` reads a held `Lease` lane again, 1 second by default. */
  readonly pollInterval?: Duration.Input | undefined
  /**
   * Whether the layer creates its tables, `true` by default. With `false`, `Migrations.layer` runs them first, from a
   * connection that may alter the schema, and the layer is a defect when a table is missing.
   */
  readonly migrate?: boolean | undefined
}

interface SqlRow {
  readonly allocation_key: string
  readonly lane_key: string
  readonly lane_tag: "Counter" | "Lease"
  // the NUMERIC column as text: the driver would answer a JavaScript number
  readonly sequence_text: string | null
  readonly state: "Held" | "Released" | "Abandoned"
  // the token of one claim of a `Lease` lane, `NULL` on a `Counter` row
  readonly claim: string | null
}

const isUniqueViolation = (error: SqlError.SqlError): boolean => error.reason._tag === "UniqueViolation"

// A transient failure runs the statement again until it succeeds: every statement here is idempotent. A defect of an
// activity is journaled as its result, so giving up during an outage of the database would end the execution for good
const transient = { schedule: Schedule.min([Schedule.exponential("100 millis"), Schedule.spaced("30 seconds")]) }

/**
 * A {@link Sequencer} that keeps its allocations and its recorded transactions in two tables of a PostgreSQL database,
 * through the `SqlClient` of the application: runners in several processes share the lanes, and a restart finds every
 * allocation again.
 *
 * - A `Counter` lane is locked with `pg_advisory_xact_lock` on its key, for the transaction that reads the last
 *   sequence and inserts the row. `floor` is read before that transaction, so a node that stalls holds neither a
 *   lock nor a connection. A floor read early is safe: the sequence is the highest of the floor and the last
 *   sequence plus 1, and the rows give the last sequence whatever the floor says.
 * - A `Lease` lane is locked by its row: a partial unique index allows one held row per lane. The holder stores its
 *   row first, then reads `floor` outside any transaction, then stores the sequence. When `floor` fails or is
 *   interrupted, the row is deleted. A process that stops in between leaves the lane held without a sequence, and
 *   the same `key` reads the floor again when it allocates again.
 * - A waiting `allocate` reads a held `Lease` lane again every `pollInterval`, and at once when the holder releases
 *   the lane through the same layer.
 * - `record` takes no lock and opens no transaction: it reads the stored rows, then inserts each missing one with
 *   `ON CONFLICT DO NOTHING` on the primary key (`submission_key`, `position`) and reads again. A process that stops
 *   running inside `record` therefore blocks no other one.
 *
 * A statement that fails with a transient error is run again until it succeeds, the delay doubling from 100
 * milliseconds up to 30 seconds: a call waits for the database through an outage. Any other error is a defect. The
 * layer is a defect on any other dialect than PostgreSQL.
 *
 * @example
 * ```ts
 * import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
 * import type * as Layer from "effect/Layer"
 * import type * as SqlClient from "effect/sql/SqlClient"
 *
 * // creates `transfers_allocations` and `transfers_attempts` on the first start, with the application's `SqlClient`
 * const SequencerLive: Layer.Layer<Sequencer.Sequencer, never, SqlClient.SqlClient> = Sequencer.layerSql({
 *   prefix: "transfers",
 *   pollInterval: "500 millis"
 * })
 * ```
 *
 * @since 0.1.0
 * @category layers
 */
export const layerSql = (options?: SqlOptions): Layer.Layer<Sequencer, never, SqlClient.SqlClient> =>
  Layer.effect(
    Sequencer,
    Effect.gen(function*() {
      yield* (options?.migrate === false
        ? SqlSchema.requireMigrated(options.prefix)
        : SqlSchema.migrate(options?.prefix))
      const sql = (yield* SqlClient.SqlClient).withoutTransforms()
      const pollInterval = Duration.fromInputUnsafe(options?.pollInterval ?? Duration.seconds(1))
      const names = SqlSchema.tables(options?.prefix)
      const table = sql(names.allocations)
      const attempts = sql(names.attempts)

      const run = <A>(effect: Effect.Effect<A, SqlError.SqlError>): Effect.Effect<A> =>
        Effect.orDie(Effect.retry(effect, { ...transient, while: (error: SqlError.SqlError) => error.isRetryable }))

      // completed when a `Lease` lane is released through this layer: the waiters of other processes poll
      const released = new Map<string, Deferred.Deferred<void>>()
      const wait = (laneKey: string) =>
        Effect.suspend(() => {
          const signal = released.get(laneKey) ?? Deferred.makeUnsafe<void>()
          released.set(laneKey, signal)
          return Effect.timeoutOption(Deferred.await(signal), pollInterval)
        })
      const wake = (row: Pick<SqlRow, "lane_key" | "lane_tag"> | undefined) =>
        Effect.suspend(() => {
          const signal = row?.lane_tag === "Lease" ? released.get(row.lane_key) : undefined
          if (row === undefined || signal === undefined) return Effect.void
          released.delete(row.lane_key)
          return Deferred.succeed(signal, undefined)
        })

      const find = (key: string) =>
        Effect.map(
          sql<SqlRow>`
            SELECT allocation_key, lane_key, lane_tag, CAST(sequence AS TEXT) AS sequence_text, state, claim
            FROM ${table} WHERE allocation_key = ${key}
          `,
          (rows) => rows[0]
        )

      // the single-key form: `effect/cluster` takes its shard locks with the two-key form, another key space
      const lock = (laneKey: string) =>
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${names.allocations}:${laneKey}`}, 0))`

      // the highest sequence the lane counts as used
      const lastOf = (laneKey: string) =>
        Effect.map(
          sql<{ readonly last: string | null }>`
            SELECT CAST(MAX(sequence) AS TEXT) AS last FROM ${table}
            WHERE lane_key = ${laneKey} AND lane_tag = 'Counter' AND state <> 'Abandoned'
          `,
          (rows) => rows[0] === undefined || rows[0].last === null ? undefined : BigInt(rows[0].last)
        )

      // answers `undefined` when another allocation of `key` won: the caller reads the row again
      const insertCounter = (laneKey: string, key: string, floor: bigint) =>
        sql.withTransaction(Effect.gen(function*() {
          yield* lock(laneKey)
          if ((yield* find(key)) !== undefined) return undefined
          const last = yield* lastOf(laneKey)
          const next = last === undefined ? floor : BigInt_.max(floor, last + BigInt(1))
          yield* sql`
            INSERT INTO ${table} (allocation_key, lane_key, lane_tag, sequence, state)
            VALUES (${key}, ${laneKey}, 'Counter', ${next.toString()}, 'Held')
          `
          return next
        })).pipe(
          Effect.catchIf(isUniqueViolation, () => Effect.succeed(undefined)),
          run
        )

      // The unique index of the lane refuses the row while another key holds the lane. Each claim has its own token:
      // a caller that read the floor for a claim since deleted must not settle a later claim of the same key
      const claim = (laneKey: string, key: string) =>
        Effect.map(
          run(sql<{ readonly claim: string }>`
            INSERT INTO ${table} (allocation_key, lane_key, lane_tag, sequence, state, claim)
            VALUES (${key}, ${laneKey}, 'Lease', NULL, 'Held', CAST(gen_random_uuid() AS TEXT))
            ON CONFLICT DO NOTHING
            RETURNING claim
          `),
          (rows) => rows[0]?.claim
        )

      const unclaim = (key: string, token: string) =>
        Effect.flatMap(
          run(sql<Pick<SqlRow, "lane_key" | "lane_tag">>`
            DELETE FROM ${table}
            WHERE allocation_key = ${key} AND state = 'Held' AND sequence IS NULL AND claim = ${token}
            RETURNING lane_key, lane_tag
          `),
          (rows) => wake(rows[0])
        )

      // answers `undefined` when the lane was given back meanwhile: the caller reads the row again
      const settle = <E, R>(floor_: Effect.Effect<bigint, E, R>, key: string, token: string) =>
        Effect.gen(function*() {
          const floor = yield* Effect.onExit(
            floor_,
            (exit) => Exit.isSuccess(exit) ? Effect.void : unclaim(key, token)
          )
          const stored = yield* run(sql`
            UPDATE ${table} SET sequence = ${floor.toString()}
            WHERE allocation_key = ${key} AND state = 'Held' AND sequence IS NULL AND claim = ${token}
            RETURNING allocation_key
          `)
          return stored.length > 0 ? floor : undefined
        })

      const allocate: Sequencer["Service"]["allocate"] = Effect.fnUntraced(function*({ key, lane }) {
        if (lane._tag === "None") return undefined
        while (true) {
          const row = yield* run(find(key))
          if (row !== undefined && row.state !== "Held") return yield* new AllocationEnded({ key })
          if (row !== undefined && row.sequence_text !== null) return BigInt(row.sequence_text)
          if (row === undefined && lane._tag === "Counter") {
            const sequence = yield* insertCounter(lane.key, key, yield* lane.floor)
            if (sequence !== undefined) return sequence
            continue
          }
          // a held row without a sequence is a claim whose holder stopped before it stored the floor
          const token = row === undefined ? yield* claim(lane.key, key) : row.claim ?? undefined
          if (token === undefined) {
            yield* wait(lane.key)
            continue
          }
          const sequence = yield* settle(lane.floor, key, token)
          if (sequence !== undefined) return sequence
        }
      })

      const end = (key: string, state: "Released" | "Abandoned") =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          sql<Pick<SqlRow, "lane_key" | "lane_tag">>`
            UPDATE ${table} SET state = ${state}, ended_at = ${now}
            WHERE allocation_key = ${key} AND state = 'Held'
            RETURNING lane_key, lane_tag
          `)

      const abandon: Sequencer["Service"]["abandon"] = Effect.fnUntraced(function*({ key }) {
        while (true) {
          const known = yield* run(find(key))
          if (known === undefined || known.state === "Abandoned") return true
          if (known.state === "Released") return false
          const ended = yield* run(sql.withTransaction(Effect.gen(function*() {
            // a `Lease` row needs no lock: ending it is one statement
            if (known.lane_tag === "Counter") {
              yield* lock(known.lane_key)
              const last = yield* lastOf(known.lane_key)
              // a later sequence is allocated: giving this one back would leave a gap
              if (known.sequence_text !== null && last !== undefined && last > BigInt(known.sequence_text)) {
                return undefined
              }
            }
            return yield* end(key, "Abandoned")
          })))
          if (ended === undefined) return false
          if (ended[0] !== undefined) {
            yield* wake(ended[0])
            return true
          }
          // ended by another caller meanwhile: the row tells how
        }
      })

      interface AttemptRow extends RecordedAttempt {
        readonly position: number
      }

      // No lock and no transaction: each statement commits by itself, so a runner that stops running without dying
      // inside `record` holds nothing another runner waits for. A row is never changed, the positions of a key are
      // stored in order, and a row is inserted once every earlier position was read and compared: a caller whose
      // earlier attempts are not the stored ones writes nothing from the position that differs on, whatever another
      // process records meanwhile. `ON CONFLICT DO NOTHING` leaves the row another caller inserted first
      const record: Sequencer["Service"]["record"] = Effect.fnUntraced(function*({ attempt, key, position, previous }) {
        const now = yield* Clock.currentTimeMillis
        while (true) {
          const rows = yield* run(sql<AttemptRow>`
            SELECT position, kind, hash, attempt FROM ${attempts}
            WHERE submission_key = ${key} AND position <= ${position}
          `)
          const stored = new Map(rows.map((row) => [row.position, row]))
          const { at, missing } = yield* Effect.fromResult(settleRecord(key, position, attempt, previous, (each) => {
            const row = stored.get(each)
            return row === undefined ? undefined : { kind: row.kind, hash: row.hash, attempt: row.attempt }
          }))
          const [next] = missing
          if (next === undefined) return at
          const [each, mine] = next
          const inserted = yield* run(sql<{ readonly position: number }>`
            INSERT INTO ${attempts} (submission_key, position, kind, hash, attempt, recorded_at)
            VALUES (${key}, ${each}, ${mine.kind}, ${mine.hash}, ${mine.attempt}, ${now})
            ON CONFLICT (submission_key, position) DO NOTHING
            RETURNING position
          `)
          if (inserted.length > 0 && each === position) return attempt
        }
      })

      return Sequencer.of({
        allocate,
        record,
        forget: ({ key }) => Effect.asVoid(run(sql`DELETE FROM ${attempts} WHERE submission_key = ${key}`)),
        release: ({ key }) => Effect.flatMap(run(end(key, "Released")), (rows) => wake(rows[0])),
        abandon,
        allocations: (laneKey) =>
          Effect.map(
            run(sql<SqlRow>`
              SELECT allocation_key, lane_key, lane_tag, CAST(sequence AS TEXT) AS sequence_text, state, claim
              FROM ${table} WHERE lane_key = ${laneKey} AND state = 'Held'
              ORDER BY sequence ASC NULLS LAST
            `),
            (rows) =>
              rows.map((row) => ({
                lane: row.lane_tag,
                laneKey: row.lane_key,
                key: row.allocation_key,
                sequence: row.sequence_text === null ? undefined : BigInt(row.sequence_text)
              }))
          ),
        prune: ({ endedBefore }) =>
          run(sql.withTransaction(Effect.gen(function*() {
            const before = Math.floor(endedBefore)
            const deleted = yield* sql`
              DELETE FROM ${table} AS ended
              WHERE ended.ended_at < ${before}
              AND (
                ended.lane_tag <> 'Counter'
                OR ended.state = 'Abandoned'
                OR ended.sequence < (
                  SELECT MAX(released.sequence) FROM ${table} AS released
                  WHERE released.lane_key = ended.lane_key AND released.lane_tag = 'Counter'
                  AND released.state = 'Released'
                )
              )
              RETURNING ended.allocation_key
            `
            // The kept row leaves its key, which may allocate again. An earlier kept row of the lane is below this
            // one, and was deleted above
            yield* sql`
              UPDATE ${table} SET allocation_key = ${watermarkPrefix} || lane_key
              WHERE ended_at < ${before} AND lane_tag = 'Counter' AND state = 'Released'
              AND allocation_key <> ${watermarkPrefix} || lane_key
            `
            return deleted.length
          })))
      })
    })
  )
