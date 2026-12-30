// `TransactionWorkflow` on several runners, each its own process on one PostgreSQL database, with runners killed by
// `kill -9` and signals sent from a process that runs no execution. See `utils/fleet.ts` for the setup.
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Fleet from "./utils/fleet.ts"
import * as Postgres from "./utils/postgres.ts"

const scenario = <A, E>(
  name: string,
  options: Fleet.FleetOptions,
  body: (fleet: Fleet.Fleet) => Effect.Effect<A, E, Scope.Scope>,
  timeout = 240_000
) => it.live(name, () => Fleet.scopedWorld(options, body), timeout)

const sent = (fleet: Fleet.Fleet, count: number) =>
  Postgres.eventually(
    `${count} attempts reach the node`,
    Effect.map(fleet.chain.mempool, (hashes) => hashes.length === count),
    90_000
  )

// the distinct transactions the chain signed for `key`, in order: its attempts, replacements and filler
const signedFor = (fleet: Fleet.Fleet, key: string) => [
  ...new Set(
    fleet.recorded.flatMap((each) =>
      each.key === key && !each.failed && each.hash !== undefined &&
        (each.method === "sign" || each.method === "replace" || each.method === "fill")
        ? [each.hash]
        : []
    )
  )
]

const count = (rows: ReadonlyArray<string>, tag: string) => rows.filter((each) => each === tag).length

// closes a block every 100 milliseconds, as a chain does whatever the runners do
const mining = (fleet: Fleet.Fleet) =>
  Effect.forkScoped(Effect.forever(Effect.andThen(Postgres.pause(100), fleet.chain.mine())))

// The runner that owns the execution of `key` is the one that made its last call. Kills it once that call is held at
// `point`, then lets the call go: its answer reaches nobody
const killAt = Effect.fnUntraced(function*(
  fleet: Fleet.Fleet,
  point: string,
  key: string,
  trigger: Effect.Effect<unknown, unknown, Scope.Scope>
) {
  const gate = yield* fleet.gate(point, key)
  yield* trigger
  const held = yield* gate.held
  yield* fleet.kill(held.runner)
  yield* gate.release
  return held.runner
})

describe.skipIf(Postgres.url === "")("TransactionWorkflow on several runner processes", { concurrent: false }, () => {
  scenario(
    "confirms a transaction on two runners started at once, which both create the tables of the sequencer",
    { lane: "Counter" },
    (fleet) =>
      Effect.gen(function*() {
        // the client of the fixture created the tables of the cluster before: only those of the sequencer are
        // created by both runners at once
        yield* Effect.all([fleet.start, fleet.start], { concurrency: 2 })
        const fiber = yield* Effect.forkChild(fleet.execute("payment-1"))
        yield* sent(fleet, 1)
        yield* fleet.chain.mine()
        expect((yield* Fiber.join(fiber))._tag).toBe("Confirmed")
        expect(yield* fleet.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )

  // Each point is one place a runner can die at. `signs` and `broadcasts` are the calls the chain must have answered
  // once the execution is confirmed by the other runner
  for (
    const { broadcasts, committed, mempool, name, point, signs } of [
      // the signature exists in the memory of the runner only: the next owner signs the same payload again
      { name: "while it signs", point: "sign:after", signs: 2, broadcasts: 1, mempool: 0, committed: false },
      {
        name: "before the Signed hook starts",
        point: "hook:Signed:before",
        signs: 1,
        broadcasts: 1,
        mempool: 0,
        committed: false
      },
      // the row of the hook is written and its transaction is open
      {
        name: "before the Signed hook commits",
        point: "hook:Signed:after",
        signs: 1,
        broadcasts: 1,
        mempool: 0,
        committed: false
      },
      {
        name: "after the Signed hook and before the broadcast",
        point: "broadcast:before",
        signs: 1,
        broadcasts: 1,
        mempool: 0,
        committed: true
      },
      // the node took the transaction and its answer is lost
      { name: "during the broadcast", point: "broadcast:after", signs: 1, broadcasts: 2, mempool: 1, committed: true }
    ]
  ) {
    scenario(
      `signs one transaction when the runner is killed ${name}`,
      { lane: "Counter" },
      (fleet) =>
        Effect.gen(function*() {
          yield* fleet.start
          yield* fleet.start
          const killed = yield* killAt(fleet, point, "payment-1", fleet.submit("payment-1"))
          expect(yield* fleet.chain.mempool).toHaveLength(mempool)
          // the other runner takes the shard and goes on from the journal
          yield* sent(fleet, 1)
          yield* fleet.chain.mine()
          const outcome = yield* fleet.execute("payment-1")
          expect(outcome._tag).toBe("Confirmed")
          expect(signedFor(fleet, "payment-1")).toHaveLength(1)
          expect(fleet.calls("sign", "payment-1")).toHaveLength(signs)
          expect(fleet.calls("broadcast", "payment-1")).toHaveLength(broadcasts)
          const rows = yield* fleet.hookRows("payment-1")
          expect(rows.map((row) => row.tag)).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
          // What the killed runner wrote in a hook it did not commit is gone. A committed row is of either runner: the
          // shard can move between the hook and the broadcast
          if (!committed) {
            expect(rows.filter((row) => row.tag === "Signed").map((row) => row.runner)).not.toContain(killed)
          }
          expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
          expect(yield* fleet.allocations).toStrictEqual([
            { key: expect.any(String), sequence: "0", state: "Released" }
          ])
        })
    )
  }

  scenario(
    "signs one transaction when the only runner is killed during the broadcast and started again",
    { lane: "Counter" },
    (fleet) =>
      Effect.gen(function*() {
        yield* fleet.start
        yield* killAt(fleet, "broadcast:after", "payment-1", fleet.submit("payment-1"))
        expect(fleet.alive()).toStrictEqual([])
        yield* fleet.start
        yield* fleet.chain.mine()
        expect((yield* fleet.execute("payment-1"))._tag).toBe("Confirmed")
        expect(fleet.calls("sign", "payment-1")).toHaveLength(1)
        expect(yield* fleet.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )

  scenario(
    "goes on observing on the other runner when the owner is killed",
    { lane: "Counter" },
    (fleet) =>
      Effect.gen(function*() {
        yield* fleet.start
        yield* fleet.start
        yield* fleet.submit("payment-1")
        yield* Postgres.eventually(
          "the attempt is announced",
          Effect.map(fleet.tags("payment-1"), (tags) => tags.includes("Broadcast")),
          90_000
        )
        // the execution waits in `observe`: the runner of its last read owns it
        const observed = yield* Effect.fnUntraced(function*() {
          yield* Postgres.eventually("the attempt is observed", Effect.sync(() => fleet.calls("observe").length > 2))
          return fleet.calls("observe").length
        })()
        const owner = fleet.calls("observe").at(-1)?.runner ?? 0
        yield* fleet.kill(owner)
        // nothing is mined before the other runner reads the chain
        yield* Postgres.eventually(
          "the other runner observes",
          Effect.sync(() => fleet.calls("observe").slice(observed).some((each) => each.runner !== owner)),
          90_000
        )
        yield* fleet.chain.mine()
        expect((yield* fleet.execute("payment-1"))._tag).toBe("Confirmed")
        expect(fleet.calls("sign", "payment-1")).toHaveLength(1)
        expect(yield* fleet.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )

  scenario(
    "signs one replacement when the runner is killed during replace",
    { lane: "Counter" },
    (fleet) =>
      Effect.gen(function*() {
        yield* fleet.start
        yield* fleet.start
        yield* fleet.submit("payment-1")
        yield* sent(fleet, 1)
        const [original] = yield* fleet.chain.mempool
        // the replacement is signed and the answer is lost
        yield* killAt(fleet, "replace:after", "payment-1", fleet.bump("payment-1", 1))
        yield* Postgres.eventually(
          "the replacement reaches the node",
          Effect.map(fleet.chain.mempool, (hashes) => hashes.length === 1 && hashes[0] !== original),
          90_000
        )
        const [replacement] = yield* fleet.chain.mempool
        yield* fleet.chain.mine()
        const outcome = yield* fleet.execute("payment-1")
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: replacement })
        // the second call of `replace` signed the same replacement
        expect(signedFor(fleet, "payment-1")).toStrictEqual([original, replacement])
        expect(fleet.calls("sign", "payment-1")).toHaveLength(1)
        expect(fleet.calls("replace", "payment-1")).toHaveLength(2)
        expect(yield* fleet.tags("payment-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Signed",
          "Replaced",
          "Confirmed"
        ])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )

  scenario("ends the wait for a Lease lane on a new runner when the waiting runner is killed", { lane: "Lease" }, (
    fleet
  ) =>
    Effect.gen(function*() {
      // one runner only: it owns every execution, so the runner killed below is the one that waits
      yield* fleet.start
      yield* fleet.submit("payment-1")
      yield* sent(fleet, 1)
      // `payment-1` holds the lane: `payment-2` waits in `sequence`
      yield* fleet.submit("payment-2")
      yield* Postgres.eventually(
        "the second submission is prepared",
        Effect.map(fleet.tags("payment-2"), (tags) => tags.includes("Prepared")),
        90_000
      )
      const [waiting] = yield* fleet.hookRows("payment-2")
      yield* Postgres.pause(500)
      expect(fleet.calls("floor", "payment-2")).toStrictEqual([])
      expect(waiting).toBeDefined()
      yield* fleet.kill(waiting?.runner ?? 0)
      yield* fleet.start
      yield* fleet.chain.mine()
      expect((yield* fleet.execute("payment-1"))._tag).toBe("Confirmed")
      // the lane is free: the new runner takes it for `payment-2`
      yield* sent(fleet, 1)
      yield* fleet.chain.mine()
      expect((yield* fleet.execute("payment-2"))._tag).toBe("Confirmed")
      // the allocation was resumed by the runner that survived
      const floors = fleet.calls("floor", "payment-2")
      expect(floors.length).toBeGreaterThan(0)
      expect(floors.every((call) => call.runner !== waiting?.runner)).toBe(true)
      expect(fleet.calls("sign").map((each) => [each.key, each.sequence])).toStrictEqual([
        ["payment-1", BigInt(0)],
        ["payment-2", BigInt(1)]
      ])
      expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      expect((yield* fleet.allocations).map((row) => row.state)).toStrictEqual(["Released", "Released"])
    }))

  scenario(
    "reads the floor again when the runner is killed between the claim of a Lease lane and its floor",
    { lane: "Lease" },
    (fleet) =>
      Effect.gen(function*() {
        yield* fleet.start
        yield* fleet.start
        yield* killAt(fleet, "floor:before", "payment-1", fleet.submit("payment-1"))
        // the lane is held by a row without a sequence, which only the same execution can settle
        expect(yield* fleet.allocations).toStrictEqual([{ key: expect.any(String), sequence: null, state: "Held" }])
        yield* fleet.submit("payment-2")
        yield* sent(fleet, 1)
        yield* fleet.chain.mine()
        expect((yield* fleet.execute("payment-1"))._tag).toBe("Confirmed")
        yield* sent(fleet, 1)
        yield* fleet.chain.mine()
        expect((yield* fleet.execute("payment-2"))._tag).toBe("Confirmed")
        expect(fleet.calls("sign").map((each) => [each.key, each.sequence])).toStrictEqual([
          ["payment-1", BigInt(0)],
          ["payment-2", BigInt(1)]
        ])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )

  for (const lane of ["Counter", "Lease"] as const) {
    scenario(
      `gives each of many executions its own sequence on one ${lane} lane, on two runners`,
      { lane },
      (fleet) =>
        Effect.gen(function*() {
          const first = yield* fleet.start
          const second = yield* fleet.start
          const keys = Array.from({ length: lane === "Counter" ? 24 : 8 }, (_, index) => `payment-${index + 1}`)
          const fibers = yield* Effect.forEach(keys, (key) => Effect.forkChild(fleet.execute(key)))
          yield* mining(fleet)
          const outcomes = yield* Effect.forEach(fibers, Fiber.join)
          expect(outcomes.map((outcome) => outcome._tag)).toStrictEqual(keys.map(() => "Confirmed"))
          const sequences = keys.map((key) => fleet.calls("sign", key).map((each) => each.sequence))
          expect(sequences.every((each) => each.length === 1)).toBe(true)
          expect(sequences.flat().sort((a, b) => Number((a ?? BigInt(0)) - (b ?? BigInt(0))))).toStrictEqual(
            keys.map((_, index) => BigInt(index))
          )
          // both runners ran executions
          expect(new Set(fleet.calls("sign").map((each) => each.runner))).toStrictEqual(new Set([first, second]))
          expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
          expect((yield* fleet.hookRows()).filter((row) => row.tag === "Confirmed")).toHaveLength(keys.length)
          expect((yield* fleet.allocations).map((row) => row.state)).toStrictEqual(keys.map(() => "Released"))
        })
    )
  }

  scenario(
    "confirms every execution of a Counter lane when a runner is killed among them and another starts",
    { lane: "Counter" },
    (fleet) =>
      Effect.gen(function*() {
        const first = yield* fleet.start
        yield* fleet.start
        const keys = Array.from({ length: 16 }, (_, index) => `payment-${index + 1}`)
        const fibers = yield* Effect.forEach(keys, (key) => Effect.forkChild(fleet.execute(key)))
        yield* Postgres.eventually(
          "some attempts reach the node",
          Effect.map(fleet.chain.mempool, (hashes) => hashes.length >= 4),
          90_000
        )
        yield* fleet.kill(first)
        yield* fleet.start
        yield* mining(fleet)
        const outcomes = yield* Effect.forEach(fibers, Fiber.join)
        expect(outcomes.map((outcome) => outcome._tag)).toStrictEqual(keys.map(() => "Confirmed"))
        // one transaction per business key, whatever its runner signed before it died
        expect(keys.map((key) => signedFor(fleet, key).length)).toStrictEqual(keys.map(() => 1))
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
        const sequences = (yield* fleet.allocations).map((row) => row.sequence)
        expect(sequences).toStrictEqual(keys.map((_, index) => index.toString()))
      })
  )

  scenario(
    "reads a cancel sent from another process before the broadcast, and gives the sequence back",
    { lane: "Counter" },
    (fleet) =>
      Effect.gen(function*() {
        yield* fleet.start
        yield* fleet.start
        const gate = yield* fleet.gate("hook:Signed:after", "payment-1")
        yield* fleet.submit("payment-1")
        yield* gate.held
        yield* fleet.cancel("payment-1")
        yield* gate.release
        expect(yield* fleet.execute("payment-1")).toMatchObject({ _tag: "Cancelled", sequence: "Released" })
        expect(yield* fleet.chain.mempool).toStrictEqual([])
        expect(fleet.calls("broadcast")).toStrictEqual([])
        expect(yield* fleet.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Cancelled"])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
        expect((yield* fleet.allocations).map((row) => row.state)).toStrictEqual(["Abandoned"])
      })
  )

  scenario(
    "replaces on a bump and fills on a cancel, both sent from another process while the attempt is in flight",
    { lane: "Counter" },
    (fleet) =>
      Effect.gen(function*() {
        yield* fleet.start
        yield* fleet.start
        yield* fleet.submit("payment-1")
        yield* sent(fleet, 1)
        const [original] = yield* fleet.chain.mempool
        yield* fleet.bump("payment-1", 1)
        yield* Postgres.eventually(
          "the attempt is replaced",
          Effect.map(fleet.tags("payment-1"), (tags) => tags.includes("Replaced")),
          90_000
        )
        const [replacement] = yield* fleet.chain.mempool
        expect(replacement).not.toBe(original)
        yield* fleet.cancel("payment-1")
        yield* Postgres.eventually(
          "the filler reaches the node",
          Effect.map(fleet.chain.mempool, (hashes) => hashes.length === 1 && hashes[0] !== replacement),
          90_000
        )
        const [filler] = yield* fleet.chain.mempool
        yield* fleet.chain.mine()
        expect(yield* fleet.execute("payment-1")).toMatchObject({
          _tag: "Cancelled",
          sequence: "Filled",
          filler: { hash: filler }
        })
        expect(signedFor(fleet, "payment-1")).toStrictEqual([original, replacement, filler])
        const tags = yield* fleet.tags("payment-1")
        expect([count(tags, "Signed"), count(tags, "Replaced"), count(tags, "Cancelled")]).toStrictEqual([3, 1, 1])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )

  scenario(
    "honours a cancel sent from another process while sign keeps failing",
    { lane: "Counter" },
    (fleet) =>
      Effect.gen(function*() {
        yield* fleet.start
        yield* fleet.start
        yield* fleet.fail("sign", Number.MAX_SAFE_INTEGER)
        yield* fleet.submit("payment-1")
        yield* Postgres.eventually(
          "sign fails several times",
          Effect.sync(() => fleet.calls("sign", "payment-1").length > 3),
          90_000
        )
        yield* fleet.cancel("payment-1")
        expect(yield* fleet.execute("payment-1")).toStrictEqual({
          _tag: "Cancelled",
          attempts: [],
          sequence: "Released",
          filler: undefined
        })
        expect(yield* fleet.tags("payment-1")).toStrictEqual(["Prepared", "Cancelled"])
        expect((yield* fleet.allocations).map((row) => row.state)).toStrictEqual(["Abandoned"])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )

  scenario(
    "delivers a hook again on the other runner when the owner is killed while the execution sleeps in a durable clock",
    { lane: "Counter", durableClocks: true, hookRetry: "15 seconds" },
    (fleet) =>
      Effect.gen(function*() {
        yield* fleet.start
        yield* fleet.start
        // the `Signed` hook fails once: the execution suspends until a clock stored in the database wakes it
        yield* fleet.fail("hook:Signed:before", 1)
        yield* fleet.submit("payment-1")
        yield* Postgres.eventually(
          "the hook fails",
          Effect.sync(() => fleet.calls("hook:Signed:before", "payment-1").length === 1),
          90_000
        )
        yield* Postgres.eventually(
          "the execution suspends",
          Effect.map(fleet.poll("payment-1"), (result) => Option.isSome(result) && result.value._tag === "Suspended"),
          90_000
        )
        const owner = fleet.calls("hook:Signed:before", "payment-1")[0]?.runner ?? 0
        yield* fleet.kill(owner)
        yield* sent(fleet, 1)
        const deliveries = fleet.calls("hook:Signed:before", "payment-1")
        expect(deliveries.map((each) => each.failed)).toStrictEqual([true, false])
        expect(deliveries[1]?.runner).not.toBe(owner)
        yield* fleet.chain.mine()
        expect((yield* fleet.execute("payment-1"))._tag).toBe("Confirmed")
        expect(fleet.calls("sign", "payment-1")).toHaveLength(1)
        expect(yield* fleet.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )

  // Without a sequence, two transactions signed after one expired attempt can both land. The chain signs other bytes
  // each time its head moved, as a signer that reads a recent blockhash does. The first runner stops running, for
  // longer than `shardLockExpiration`, while it holds a second attempt no storage knows, and runs again once the
  // second runner signed its own
  scenario(
    "sends one second attempt on a None lane when a runner stops running while it signs it, and runs again after " +
      "a second runner signed another one",
    { lane: "None", validity: 2, rebroadcastAfter: "10 minutes" },
    (fleet) =>
      Effect.gen(function*() {
        const key = "payment-1"
        const first = yield* fleet.start
        yield* fleet.submit(key)
        yield* sent(fleet, 1)
        const [original] = yield* fleet.chain.mempool
        const gate = yield* fleet.gate("sign:after", key)
        // the attempt expires in no block: the workflow signs again
        yield* fleet.chain.mine({ only: [] })
        yield* fleet.chain.mine({ only: [] })
        expect((yield* gate.held).runner).toBe(first)
        yield* fleet.freeze(first)
        yield* gate.release
        // the next signature carries another expiry
        yield* fleet.chain.mine({ only: [] })
        const second = yield* fleet.start
        yield* sent(fleet, 1)
        const [replacement] = yield* fleet.chain.mempool
        expect(fleet.calls("sign", key).map((each) => each.runner)).toStrictEqual([first, first, second])
        const [, stale, kept] = fleet.calls("sign", key).map((each) => each.hash)
        expect(kept).toBe(replacement)
        expect(stale).not.toBe(replacement)

        yield* fleet.wake(first)
        yield* Postgres.pause(3_000)
        // the first runner had the time to go on with the attempt it signed: it sent the recorded one or nothing
        expect(yield* fleet.chain.mempool).toStrictEqual([replacement])
        yield* fleet.chain.mine()
        expect(yield* fleet.execute(key)).toMatchObject({ _tag: "Confirmed", hash: replacement })
        expect(new Set(fleet.calls("broadcast", key).map((each) => each.hash))).toStrictEqual(
          new Set([original, replacement])
        )
        const rows = yield* fleet.hookRows(key)
        expect(rows.map((row) => row.tag)).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Expired",
          "Signed",
          "Broadcast",
          "Confirmed"
        ])
        expect(rows.filter((row) => row.tag === "Signed").map((row) => row.hash)).toStrictEqual([
          original,
          replacement
        ])
        expect(yield* fleet.attempts(key)).toStrictEqual([
          { position: 1, kind: "Sign", hash: JSON.stringify(original) },
          { position: 2, kind: "Sign", hash: JSON.stringify(replacement) }
        ])
        expect(yield* fleet.invariants).toStrictEqual(Fleet.sound)
      })
  )
})
