import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as SqlClient from "effect/sql/SqlClient"
import * as Postgres from "./utils/postgres.ts"
import * as SequencerSuite from "./utils/sequencerSuite.ts"

const counter = (floor: bigint | Effect.Effect<bigint, string>) => ({
  _tag: "Counter" as const,
  key: "evm:1:0xabc",
  floor: typeof floor === "bigint" ? Effect.succeed(floor) : floor
})

const lease = (floor: Effect.Effect<bigint>) => ({ _tag: "Lease" as const, key: "stellar:GABC", floor })

// one runner: its own connection pool and its own layer, over the tables of `prefix`
const runner = (prefix: string) =>
  Effect.map(
    Layer.build(
      Sequencer.layerSql({ prefix, pollInterval: "50 millis" }).pipe(
        Layer.provideMerge(Postgres.client({ applicationName: prefix }))
      )
    ),
    (context) => ({
      sequencer: Context.get(context, Sequencer.Sequencer),
      sql: Context.get(context, SqlClient.SqlClient)
    })
  )

describe.skipIf(Postgres.url === "")("Sequencer.layerSql on PostgreSQL", () => {
  SequencerSuite.suite(() =>
    Sequencer.layerSql({ prefix: Postgres.prefix("suite"), pollInterval: "50 millis" }).pipe(
      Layer.provide(Postgres.client()),
      Layer.orDie
    )
  )

  it.live(
    "gives consecutive sequences to two runners that allocate on one Counter lane at once",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("counter")
        const runners = [yield* runner(prefix), yield* runner(prefix)]
        const keys = Array.from({ length: 120 }, (_, index) => `key-${index}`)
        const lane = counter(BigInt(7))
        const sequences = yield* Effect.forEach(
          keys,
          (key, index) => runners[index % 2]!.sequencer.allocate({ lane, key }),
          { concurrency: "unbounded" }
        )
        expect([...sequences].sort((a, b) => Number(a! - b!))).toStrictEqual(
          keys.map((_, index) => BigInt(7 + index))
        )
        // each key reads its own sequence back from the other runner, without reading the floor
        const again = yield* Effect.forEach(
          keys,
          (key, index) => runners[(index + 1) % 2]!.sequencer.allocate({ lane: counter(Effect.fail("unread")), key }),
          { concurrency: "unbounded" }
        )
        expect(again).toStrictEqual(sequences)
      }).pipe(Effect.scoped),
    60_000
  )

  it.live("gives one sequence to one key that two runners allocate at once", () =>
    Effect.gen(function*() {
      const prefix = Postgres.prefix("samekey")
      const runners = [yield* runner(prefix), yield* runner(prefix)]
      const sequences = yield* Effect.forEach(
        Array.from({ length: 20 }, (_, index) => runners[index % 2]!),
        ({ sequencer }) => sequencer.allocate({ lane: counter(BigInt(3)), key: "payment-1" }),
        { concurrency: "unbounded" }
      )
      expect(new Set(sequences)).toStrictEqual(new Set([BigInt(3)]))
      expect(yield* runners[0]!.sequencer.allocations("evm:1:0xabc")).toHaveLength(1)
    }).pipe(Effect.scoped), 60_000)

  it.live(
    "keeps allocating and abandoning on one Counter lane without a gap or a duplicate",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("abandon")
        const runners = [yield* runner(prefix), yield* runner(prefix)]
        const lane = counter(BigInt(0))
        // every third key gives its sequence back when it is the last one, and keeps it otherwise
        const results = yield* Effect.forEach(
          Array.from({ length: 60 }, (_, index) => index),
          Effect.fnUntraced(function*(index) {
            const { sequencer } = runners[index % 2]!
            const key = `key-${index}`
            const sequence = yield* sequencer.allocate({ lane, key })
            const reclaimed = index % 3 === 0 ? yield* sequencer.abandon({ lane, key }) : false
            return { sequence, reclaimed }
          }),
          { concurrency: 12 }
        )
        const used = results.filter((result) => !result.reclaimed).map((result) => result.sequence)
        expect(new Set(used).size).toBe(used.length)
        // a sequence given back is allocated again, so the sequences in use have no gap
        const held = (yield* runners[0]!.sequencer.allocations(lane.key)).map((allocation) => allocation.sequence)
        expect(held).toStrictEqual(used.map((_, index) => BigInt(index)))
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "gives a Lease lane to one holder among two runners, and each holder reads the floor of the previous one",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("lease")
        const runners = [yield* runner(prefix), yield* runner(prefix)]
        // the account: its sequence number moves when a holder sends its transaction
        let account = BigInt(10)
        let holders = 0
        let overlaps = 0
        const lane = lease(Effect.sync(() => account))
        const sequences = yield* Effect.forEach(
          Array.from({ length: 16 }, (_, index) => index),
          Effect.fnUntraced(function*(index) {
            const { sequencer } = runners[index % 2]!
            const key = `key-${index}`
            const sequence = yield* sequencer.allocate({ lane, key })
            holders += 1
            if (holders > 1) overlaps += 1
            yield* Postgres.pause(10)
            account += BigInt(1)
            holders -= 1
            yield* sequencer.release({ lane, key })
            return sequence
          }),
          { concurrency: "unbounded" }
        )
        expect(overlaps).toBe(0)
        expect([...sequences].sort((a, b) => Number(a! - b!))).toStrictEqual(
          sequences.map((_, index) => BigInt(10 + index))
        )
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "allocates on a Counter lane while the floor of another allocation on it stalls",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("stall")
        const { sequencer, sql } = yield* runner(prefix)
        const stalled = yield* Effect.forkChild(sequencer.allocate({ lane: counter(Effect.never), key: "a" }))
        yield* Postgres.pause(100)
        expect(yield* sequencer.allocate({ lane: counter(BigInt(3)), key: "b" })).toBe(BigInt(3))
        // the stalled read holds no transaction open
        const open = yield* sql<{ readonly open: string }>`
        SELECT COUNT(*) AS open FROM pg_stat_activity
        WHERE state LIKE 'idle in transaction%' AND application_name = ${prefix}
      `
        expect(Number(open[0]?.open)).toBe(0)
        yield* Fiber.interrupt(stalled)
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "finds an allocation again after the runner stopped, a Lease taken before its floor was read included",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("restart")
        const first = yield* Scope.make()
        const before = yield* Scope.provide(runner(prefix), first)
        expect(yield* before.sequencer.allocate({ lane: counter(BigInt(5)), key: "a" })).toBe(BigInt(5))
        // what a process leaves when it is killed between taking a Lease lane and reading its floor
        yield* before.sql`
        INSERT INTO ${before.sql(`${prefix}_allocations`)} (allocation_key, lane_key, lane_tag, sequence, state, claim)
        VALUES ('l', 'stellar:GABC', 'Lease', NULL, 'Held', 'claim-of-the-stopped-process')
      `
        yield* Scope.close(first, Exit.void)

        const after = yield* runner(prefix)
        expect(yield* after.sequencer.allocate({ lane: counter(BigInt(9)), key: "a" })).toBe(BigInt(5))
        expect(yield* after.sequencer.allocate({ lane: counter(BigInt(5)), key: "b" })).toBe(BigInt(6))
        expect(yield* after.sequencer.allocations("stellar:GABC")).toStrictEqual([
          { lane: "Lease", laneKey: "stellar:GABC", key: "l", sequence: undefined }
        ])
        // another key waits for the lane, and the key of the stopped process reads the floor and goes on
        const other = yield* Effect.forkChild(
          after.sequencer.allocate({ lane: lease(Effect.succeed(BigInt(13))), key: "m" }),
          { startImmediately: true }
        )
        yield* Postgres.pause(150)
        expect(other.pollUnsafe()).toBeUndefined()
        expect(yield* after.sequencer.allocate({ lane: lease(Effect.succeed(BigInt(12))), key: "l" })).toBe(BigInt(12))
        yield* after.sequencer.release({ lane: lease(Effect.succeed(BigInt(12))), key: "l" })
        expect(yield* Fiber.join(other)).toBe(BigInt(13))
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "stores one transaction per position when two runners record their own at once",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("record")
        const runners = [yield* runner(prefix), yield* runner(prefix)]
        const signed = (hash: string, kind: Sequencer.AttemptKind = "Sign") => ({ kind, hash, attempt: `"${hash}"` })
        const keys = Array.from({ length: 40 }, (_, index) => `payment-${index}`)
        // each runner signed its own bytes for each key, as a signer that is not deterministic gives
        const answers = yield* Effect.forEach(
          keys.flatMap((key) => runners.map(({ sequencer }, index) => ({ key, sequencer, index }))),
          ({ index, key, sequencer }) =>
            Effect.map(
              sequencer.record({ key, position: 1, attempt: signed(`${key}-by-${index}`), previous: [] }),
              (stored) => ({ key, index, stored })
            ),
          { concurrency: "unbounded" }
        )
        for (const key of keys) {
          const [first, second] = answers.filter((answer) => answer.key === key)
          expect(first?.stored).toStrictEqual(second?.stored)
          expect([`${key}-by-0`, `${key}-by-1`]).toContain(first?.stored.hash)
        }
        const rows = yield* runners[0]!.sql<{ readonly count: string }>`
          SELECT COUNT(*) AS count FROM ${runners[0]!.sql(`${prefix}_attempts`)}
        `
        expect(Number(rows[0]?.count)).toBe(keys.length)

        // Two runners replace at once from two histories of one key: the one that records first is the history of
        // the key, and the other one stores nothing, at any position
        const key = "diverged"
        const replaced = yield* Effect.forEach(
          runners,
          ({ sequencer }, index) =>
            Effect.result(sequencer.record({
              key,
              position: 2 + index,
              attempt: signed(`r-by-${index}`, "Replace"),
              previous: Array.from({ length: 1 + index }, (_, at) => signed(`${at}-by-${index}`))
            })),
          { concurrency: "unbounded" }
        )
        const stored = yield* runners[0]!.sql<{ readonly position: number; readonly hash: string }>`
          SELECT position, hash FROM ${runners[0]!.sql(`${prefix}_attempts`)}
          WHERE submission_key = ${key} ORDER BY position
        `
        expect(replaced.filter((each) => each._tag === "Success")).toHaveLength(1)
        const winner = replaced[0]?._tag === "Success" ? 0 : 1
        expect(stored.map((row) => row.hash)).toStrictEqual([
          ...Array.from({ length: 1 + winner }, (_, at) => `${at}-by-${winner}`),
          `r-by-${winner}`
        ])
      }).pipe(Effect.scoped),
    60_000
  )

  // A process that receives SIGSTOP inside a transaction keeps the locks of that transaction until its connection
  // ends. The session here holds what such a process could: an advisory lock on the key, and its rows
  it.live(
    "records a transaction while another session holds the key in a transaction it never ends",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("held")
        const [stopped, alive] = [yield* runner(prefix), yield* runner(prefix)]
        const signed = (hash: string, kind: Sequencer.AttemptKind = "Sign") => ({ kind, hash, attempt: `"${hash}"` })
        yield* alive.sequencer.record({ key: "a", position: 1, attempt: signed("h1"), previous: [] })
        const holding = yield* Deferred.make<void>()
        yield* stopped.sql.withTransaction(Effect.gen(function*() {
          yield* stopped.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${prefix}_attempts:a`}, 0))`
          yield* stopped.sql`SELECT 1 FROM ${stopped.sql(`${prefix}_attempts`)} WHERE submission_key = 'a' FOR UPDATE`
          yield* Deferred.succeed(holding, undefined)
          return yield* Effect.never
        })).pipe(Effect.forkScoped)
        yield* Deferred.await(holding)
        const recorded = yield* alive.sequencer.record({
          key: "a",
          position: 2,
          attempt: signed("h2", "Replace"),
          previous: [signed("h1")]
        }).pipe(Effect.timeoutOption("5 seconds"))
        expect(recorded).toStrictEqual(Option.some(signed("h2", "Replace")))
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "keeps the recorded transactions when the runner stops, and deletes them with `forget`",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("recorded")
        const first = yield* Scope.make()
        const before = yield* Scope.provide(runner(prefix), first)
        const signed = { kind: "Sign" as const, hash: "\"h1\"", attempt: "{\"hash\":\"h1\"}" }
        yield* before.sequencer.record({ key: "a", position: 1, attempt: signed, previous: [] })
        yield* Scope.close(first, Exit.void)

        const after = yield* runner(prefix)
        expect(
          yield* after.sequencer.record({ key: "a", position: 1, attempt: { ...signed, hash: "other" }, previous: [] })
        ).toStrictEqual(signed)
        yield* after.sequencer.forget({ key: "a" })
        const rows = yield* after.sql`SELECT 1 FROM ${after.sql(`${prefix}_attempts`)}`
        expect(rows).toHaveLength(0)
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "is a defect with `migrate: false` on a database whose tables are the ones of 0.2.0",
    () =>
      Effect.gen(function*() {
        const prefix = Postgres.prefix("old")
        const { sql } = yield* runner(prefix)
        // what 0.2.0 created: no table of recorded transactions, and one migration less in the history
        yield* sql`DROP TABLE ${sql(`${prefix}_attempts`)}`
        yield* sql`DELETE FROM ${sql(`${prefix}_migrations`)} WHERE migration_id = 2`
        const unmigrated = yield* Effect.exit(Layer.build(
          Sequencer.layerSql({ prefix, migrate: false }).pipe(Layer.provide(Postgres.client()))
        ))
        expect(Exit.isFailure(unmigrated) && String(Cause.squash(unmigrated.cause))).toContain("Migrations.run")
        // the layer of this version creates the missing table and keeps what the database holds
        const upgraded = yield* runner(prefix)
        expect(
          yield* upgraded.sequencer.record({
            key: "a",
            position: 1,
            attempt: { kind: "Sign", hash: "h1", attempt: "{}" },
            previous: []
          })
        ).toMatchObject({ hash: "h1" })
      }).pipe(Effect.scoped),
    60_000
  )
})
