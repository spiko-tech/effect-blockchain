// The engine contract of `TransactionWorkflow` on the production wiring: `ClusterWorkflowEngine` with
// `SqlMessageStorage`, `SqlRunnerStorage` and `SingleRunner` on PostgreSQL. An `effect` upgrade passes these before it
// merges (docs/adr/0001-transaction-workflow.md, decision 11).
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import * as Retention from "@effect-blockchain/workflow/Retention"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import * as SqlClient from "effect/sql/SqlClient"
import * as Cluster from "./utils/cluster.ts"
import * as Postgres from "./utils/postgres.ts"

const lane = "simulated:alice"

const unavailable = new SimulatedChain.SimulatedChainError({ reason: "Unavailable" })

const scenario = <A, E>(name: string, body: Effect.Effect<A, E, Scope.Scope>, timeout = 120_000) =>
  it.live(name, () => Effect.scoped(body), timeout)

// `Retention` deletes a journal once its last reply is 1 minute old, whatever `after` says
const retained = 150_000

// one scenario at a time: each one starts runners, with their connection pools and their poll loops
describe.skipIf(Postgres.url === "")(
  "TransactionWorkflow on ClusterWorkflowEngine and PostgreSQL",
  { concurrent: false },
  () => {
    scenario(
      "signs once when the runner stops during the broadcast and a new one resumes",
      Effect.gen(function*() {
        let signs = 0
        let broadcasts = 0
        let held = true
        const world = yield* Cluster.make({
          lane: "Counter",
          submission: (submission) => ({
            ...submission,
            sign: (options) => Effect.andThen(Effect.sync(() => void signs++), submission.sign(options)),
            broadcast: (attempt) =>
              Effect.suspend(() => {
                broadcasts += 1
                return held ? Effect.never : submission.broadcast(attempt)
              })
          })
        })
        const first = yield* world.start
        const executionId = yield* first.run(world.transactions.workflow.execute(world.payload("payment-1"), {
          discard: true
        }))
        yield* Postgres.eventually("the broadcast starts", Effect.sync(() => broadcasts === 1))
        expect(world.tags("payment-1")).toStrictEqual(["Prepared", "Signed"])
        expect(yield* world.chain.mempool).toStrictEqual([])
        yield* first.stop

        // the new runner finds the journal: it does not sign, and it sends what the `Signed` hook was told
        held = false
        const second = yield* world.start
        const [signed] = world.signed("payment-1")
        yield* Postgres.eventually(
          "the attempt reaches the node",
          Effect.map(world.chain.mempool, (hashes) => hashes.length === 1)
        )
        expect(yield* world.chain.mempool).toStrictEqual([signed?.hash])
        yield* world.chain.mine()
        const outcome = yield* second.run(world.transactions.workflow.execute(world.payload("payment-1")))
        expect(outcome).toStrictEqual({ _tag: "Confirmed", hash: signed?.hash, block: BigInt(1), attempts: [signed] })
        expect(signs).toBe(1)
        expect(broadcasts).toBe(2)
        expect(world.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(yield* second.run(world.transactions.executionId("payment-1"))).toBe(executionId)
        expect(yield* second.run(Effect.flatMap(Sequencer.Sequencer, (sequencer) => sequencer.allocations(lane))))
          .toStrictEqual([])
      })
    )

    // what the `Signed` hook of a test writes: one row per run of its body
    const business = (options: { readonly transactional: boolean; readonly failOnce?: boolean | undefined }) =>
      Effect.gen(function*() {
        let runs = 0
        let held = true
        const world = yield* Cluster.make({
          lane: "Counter",
          transactionalHooks: options.transactional,
          onEvent: (event) =>
            Effect.gen(function*() {
              if (event._tag !== "Signed") return
              const sql = yield* SqlClient.SqlClient
              yield* sql`CREATE TABLE IF NOT EXISTS hashes (idempotency_key TEXT NOT NULL, hash TEXT NOT NULL)`
              runs += 1
              yield* sql`INSERT INTO hashes (idempotency_key, hash) VALUES (${event.idempotencyKey}, ${event.signed.hash})`
              if (options.failOnce === true && runs === 1) return yield* Effect.fail("the handler failed")
              if (options.failOnce !== true && held) return yield* Effect.never
            })
        })
        const rows = Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly hash: string }>`SELECT hash FROM hashes`
        )
        return {
          world,
          rows,
          runs: () => runs,
          release: Effect.sync(() => void (held = false))
        }
      })

    // stops the runner while the hook has written its row and has not returned, then lets a new runner finish
    const interruptedHook = (transactional: boolean) =>
      Effect.gen(function*() {
        const { release, rows, runs, world } = yield* business({ transactional })
        const first = yield* world.start
        yield* first.run(world.transactions.workflow.execute(world.payload("payment-1"), { discard: true }))
        yield* Postgres.eventually("the hook writes its row", Effect.sync(() => runs() === 1))
        yield* Postgres.pause(100)
        yield* first.stop
        yield* release
        const second = yield* world.start
        yield* Postgres.eventually(
          "the attempt reaches the node",
          Effect.map(world.chain.mempool, (hashes) => hashes.length === 1)
        )
        yield* world.chain.mine()
        const outcome = yield* second.run(world.transactions.workflow.execute(world.payload("payment-1")))
        expect(outcome._tag).toBe("Confirmed")
        expect(runs()).toBe(2)
        return { hashes: (yield* second.run(rows)).map((row) => row.hash), mempool: world.signed("payment-1") }
      })

    scenario(
      "rolls the write of a transactional hook back with its journal entry, so that it is written once",
      Effect.gen(function*() {
        const { hashes, mempool } = yield* interruptedHook(true)
        expect(hashes).toStrictEqual([mempool[0]?.hash])
      })
    )

    scenario(
      "keeps both writes of a hook that is not transactional",
      Effect.gen(function*() {
        const { hashes, mempool } = yield* interruptedHook(false)
        expect(hashes).toStrictEqual([mempool[0]?.hash, mempool[0]?.hash])
      })
    )

    scenario(
      "commits what a transactional hook wrote before it failed",
      Effect.gen(function*() {
        const { rows, runs, world } = yield* business({ transactional: true, failOnce: true })
        const runner = yield* world.start
        const fiber = yield* Effect.forkChild(
          runner.run(world.transactions.workflow.execute(world.payload("payment-1")))
        )
        yield* Postgres.eventually(
          "the attempt reaches the node",
          Effect.map(world.chain.mempool, (hashes) => hashes.length === 1)
        )
        yield* world.chain.mine()
        expect((yield* Fiber.join(fiber))._tag).toBe("Confirmed")
        expect(runs()).toBe(2)
        // effect 4.2.0 journals a failure as a result, and commits its transaction
        expect(yield* runner.run(rows)).toHaveLength(2)
      })
    )

    scenario(
      "reads a cancel sent from outside the execution before the broadcast, and gives the sequence back",
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const waiting: Array<string> = []
        const world = yield* Cluster.make({
          lane: "Counter",
          onEvent: (event) =>
            event._tag === "Signed"
              ? Effect.andThen(Effect.sync(() => void waiting.push(event.key)), Deferred.await(gate))
              : Effect.void
        })
        const runner = yield* world.start
        const start = Effect.fnUntraced(function*(key: string) {
          const fiber = yield* Effect.forkChild(runner.run(world.transactions.workflow.execute(world.payload(key))))
          yield* Postgres.eventually(`${key} is signed`, Effect.sync(() => waiting.includes(key)))
          return fiber
        })
        // both are signed and neither is sent: `payment-2` holds the last sequence of the lane
        const kept = yield* start("payment-1")
        const cancelled = yield* start("payment-2")
        yield* runner.run(TransactionWorkflow.cancel(world.transactions, { key: "payment-2" }))
        yield* Deferred.succeed(gate, undefined)
        // the `cancel-check` of `payment-2` reads the signal, and the one of `payment-1` reads none
        expect(yield* Fiber.join(cancelled)).toStrictEqual({
          _tag: "Cancelled",
          attempts: world.signed("payment-2"),
          sequence: "Released",
          filler: undefined
        })
        yield* Postgres.eventually(
          "the other attempt reaches the node",
          Effect.map(world.chain.mempool, (hashes) => hashes.length === 1)
        )
        expect(yield* world.chain.mempool).toStrictEqual(world.signed("payment-1").map((attempt) => attempt.hash))
        yield* world.chain.mine()
        expect((yield* Fiber.join(kept))._tag).toBe("Confirmed")
        expect(world.tags("payment-2")).toStrictEqual(["Prepared", "Signed", "Cancelled"])
        // the sequence that was given back is the next one allocated
        expect(
          yield* runner.run(Effect.flatMap(Sequencer.Sequencer, (sequencer) =>
            sequencer.allocate({
              lane: { _tag: "Counter", key: lane, floor: Effect.succeed(BigInt(0)) },
              key: "next"
            })))
        ).toBe(BigInt(1))
      })
    )

    scenario(
      "replaces the attempt on a bump sent from outside the execution, and stops on a cancel in flight",
      Effect.gen(function*() {
        const world = yield* Cluster.make({ lane: "Counter" })
        const runner = yield* world.start
        const fiber = yield* Effect.forkChild(
          runner.run(world.transactions.workflow.execute(world.payload("payment-1")))
        )
        yield* Postgres.eventually(
          "the attempt is sent",
          Effect.sync(() => world.tags("payment-1").includes("Broadcast"))
        )
        yield* runner.run(TransactionWorkflow.bump(world.transactions, { key: "payment-1", attempt: 1 }))
        yield* Postgres.eventually(
          "the attempt is replaced",
          Effect.sync(() => world.tags("payment-1").includes("Replaced"))
        )
        const [first, second] = world.signed("payment-1")
        expect(second?.sequence).toBe(first?.sequence)
        expect(second !== undefined && first !== undefined && second.fee > first.fee).toBe(true)
        expect(yield* world.chain.mempool).toStrictEqual([second?.hash])

        // the cancel ends the replacements and sends the filler, which lands first
        yield* runner.run(TransactionWorkflow.cancel(world.transactions, { key: "payment-1" }))
        yield* Postgres.eventually("the filler is signed", Effect.sync(() => world.signed("payment-1").length === 3))
        const filler = world.signed("payment-1")[2]
        yield* Postgres.eventually(
          "the filler reaches the node",
          Effect.map(world.chain.mempool, (hashes) => hashes.includes(filler?.hash ?? ""))
        )
        yield* world.chain.mine()
        const outcome = yield* Fiber.join(fiber)
        expect(outcome).toStrictEqual({ _tag: "Cancelled", attempts: [first, second], sequence: "Filled", filler })
      })
    )

    scenario(
      "gives one transaction to two executions of one business key",
      Effect.gen(function*() {
        let signs = 0
        const world = yield* Cluster.make({
          lane: "Counter",
          submission: (submission) => ({
            ...submission,
            sign: (options) => Effect.andThen(Effect.sync(() => void signs++), submission.sign(options))
          })
        })
        const runner = yield* world.start
        const execute = (id: string) =>
          runner.run(world.transactions.workflow.execute({ key: "payment-1", intent: world.intent(id) }))
        const fibers = yield* Effect.forEach(["a", "b"], (id) => Effect.forkChild(execute(id)))
        yield* Postgres.eventually(
          "the attempt reaches the node",
          Effect.map(world.chain.mempool, (hashes) => hashes.length === 1)
        )
        yield* Postgres.pause(300)
        expect(yield* world.chain.mempool).toHaveLength(1)
        yield* world.chain.mine()
        const [one, two] = yield* Effect.forEach(fibers, Fiber.join)
        // a third one after the end reads the stored outcome
        const three = yield* execute("c")
        expect(one?._tag).toBe("Confirmed")
        expect(two).toStrictEqual(one)
        expect(three).toStrictEqual(one)
        expect(signs).toBe(1)
      })
    )

    scenario(
      "gives consecutive sequences to the executions of one Counter lane, also after the runner started again",
      Effect.gen(function*() {
        const world = yield* Cluster.make({ lane: "Counter" })
        const sequences = (keys: ReadonlyArray<string>) =>
          keys.flatMap((key) => world.signed(key).map((attempt) => attempt.sequence))
        const sent = (count: number) =>
          Postgres.eventually(
            `${count} attempts reach the node`,
            Effect.map(world.chain.mempool, (hashes) => hashes.length === count)
          )
        const before = ["payment-1", "payment-2", "payment-3"]
        const after = ["payment-4", "payment-5"]

        const first = yield* world.start
        yield* Effect.forEach(
          before,
          (key) => first.run(world.transactions.workflow.execute(world.payload(key), { discard: true })),
          { concurrency: "unbounded" }
        )
        yield* sent(3)
        expect([...sequences(before)].sort()).toStrictEqual([BigInt(0), BigInt(1), BigInt(2)])
        yield* first.stop

        // nothing is mined: the floor of the chain is still 0, and only the rows of the sequencer know better
        const second = yield* world.start
        const fibers = yield* Effect.forEach(
          [...before, ...after],
          (key) => Effect.forkChild(second.run(world.transactions.workflow.execute(world.payload(key))))
        )
        yield* sent(5)
        expect([...sequences(after)].sort()).toStrictEqual([BigInt(3), BigInt(4)])
        yield* world.chain.mine()
        const outcomes = yield* Effect.forEach(fibers, Fiber.join)
        expect(outcomes.map((outcome) => outcome._tag)).toStrictEqual(Array.from({ length: 5 }, () => "Confirmed"))
        // each execution signed once, the ones the first runner started included
        expect(sequences([...before, ...after])).toHaveLength(5)
      })
    )

    scenario(
      "suspends on a final error of observe, and observes again on resume",
      Effect.gen(function*() {
        let down = true
        const world = yield* Cluster.make({
          lane: "Counter",
          retry: Schedule.recurs(0),
          isFinal: (_, step) => step === "observe" || step === "prepare",
          submission: (submission) => ({
            ...submission,
            observe: (options) => Effect.suspend(() => down ? Effect.fail(unavailable) : submission.observe(options))
          })
        })
        const runner = yield* world.start
        const { workflow } = world.transactions
        const executionId = yield* runner.run(workflow.execute(world.payload("payment-1"), { discard: true }))
        yield* Postgres.eventually(
          "the execution suspends",
          Effect.map(
            runner.run(workflow.poll(executionId)),
            (result) => Option.isSome(result) && result.value._tag === "Suspended"
          )
        )
        expect(world.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast"])
        down = false
        yield* world.chain.mine()
        yield* runner.run(workflow.resume(executionId))
        const outcome = yield* runner.run(workflow.execute(world.payload("payment-1")))
        expect(outcome._tag).toBe("Confirmed")
        expect(world.signed("payment-1")).toHaveLength(1)
      })
    )

    scenario(
      "delivers an event again after its handler died",
      Effect.gen(function*() {
        let deliveries = 0
        const world = yield* Cluster.make({
          lane: "Counter",
          // a bad deploy, then a good one
          onEvent: (event) => event._tag === "Signed" && ++deliveries < 3 ? Effect.die("a bad deploy") : Effect.void
        })
        const runner = yield* world.start
        const fiber = yield* Effect.forkChild(
          runner.run(world.transactions.workflow.execute(world.payload("payment-1")))
        )
        yield* Postgres.eventually(
          "the attempt reaches the node",
          Effect.map(world.chain.mempool, (hashes) => hashes.length === 1)
        )
        yield* world.chain.mine()
        expect((yield* Fiber.join(fiber))._tag).toBe("Confirmed")
        expect(deliveries).toBe(3)
        expect(world.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
      })
    )

    scenario(
      "deletes the journal of a completed execution after the retention, and leaves a suspended one",
      Effect.gen(function*() {
        let signs = 0
        let down = false
        const world = yield* Cluster.make({
          lane: "Counter",
          retention: { after: "2 seconds", interval: "200 millis" },
          retry: Schedule.recurs(0),
          isFinal: (_, step) => step === "observe" || step === "prepare",
          submission: (submission) => ({
            ...submission,
            sign: (options) => Effect.andThen(Effect.sync(() => void signs++), submission.sign(options)),
            // a node that fails with a final error suspends the execution that observes
            observe: (options) => Effect.suspend(() => down ? Effect.fail(unavailable) : submission.observe(options))
          })
        })
        const runner = yield* world.start
        const { workflow } = world.transactions
        const idOf = (key: string) => runner.run(world.transactions.executionId(key))
        const confirm = Effect.fnUntraced(function*(key: string) {
          const fiber = yield* Effect.forkChild(runner.run(workflow.execute(world.payload(key))))
          yield* Postgres.eventually(
            "the attempt reaches the node",
            Effect.map(world.chain.mempool, (hashes) => hashes.length === 1)
          )
          yield* world.chain.mine()
          return yield* Fiber.join(fiber)
        })
        const first = yield* confirm("payment-1")
        yield* confirm("payment-2")

        down = true
        const suspended = yield* runner.run(workflow.execute(world.payload("payment-3"), { discard: true }))
        yield* Postgres.eventually(
          "the execution suspends",
          Effect.map(
            runner.run(workflow.poll(suspended)),
            (result) => Option.isSome(result) && result.value._tag === "Suspended"
          )
        )
        const suspendedRows = yield* runner.run(Cluster.journalRows(suspended))
        expect(suspendedRows).toBeGreaterThan(0)
        // an index row that should not exist: the job must still ask the engine
        yield* runner.run(Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql`
          INSERT INTO transaction_workflow_executions (workflow, execution_id, completed_at)
          VALUES ('Simulated', ${suspended}, 0)
        `))

        // the same key joins the completed execution while its journal is kept
        expect(yield* runner.run(workflow.execute(world.payload("payment-1")))).toStrictEqual(first)
        expect(yield* runner.run(Cluster.journalRows(yield* idOf("payment-1")))).toBeGreaterThan(0)

        const journals = Effect.gen(function*() {
          return [
            yield* runner.run(Cluster.journalRows(yield* idOf("payment-1"))),
            yield* runner.run(Cluster.journalRows(yield* idOf("payment-2")))
          ]
        })
        yield* Postgres.eventually(
          "the job deletes both journals",
          Effect.map(journals, ([a, b]) => a === 0 && b === 0),
          retained
        )
        yield* Postgres.pause(500)
        expect(yield* runner.run(Cluster.journalRows(suspended))).toBe(suspendedRows)
        expect(yield* runner.run(Effect.flatMap(Retention.Retention, (retention) => retention.sweep))).toStrictEqual({
          executions: 0,
          kept: 1,
          allocations: 0
        })
        // the allocation of `payment-1` went with its journal, and the last one of the lane stays
        const allocations = yield* runner.run(
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql<{ readonly sequence: string; readonly state: string }>`
          SELECT CAST(sequence AS TEXT) AS sequence, state FROM transaction_workflow_allocations ORDER BY 1
        `)
        )
        expect(allocations).toStrictEqual([{ sequence: "1", state: "Released" }, { sequence: "2", state: "Held" }])

        // the suspended execution resumes from its journal and signs nothing again
        down = false
        yield* runner.run(workflow.resume(suspended))
        yield* world.chain.mine()
        const resumed = yield* runner.run(workflow.execute(world.payload("payment-3")))
        expect(resumed._tag).toBe("Confirmed")
        expect(signs).toBe(3)

        // deduplication by business key lasted as long as the journal: the key now starts a new execution
        const again = yield* confirm("payment-1")
        expect(again._tag).toBe("Confirmed")
        expect(signs).toBe(4)
        expect(world.signed("payment-1").map((attempt) => attempt.sequence)).toStrictEqual([BigInt(0), BigInt(3)])
      }),
      300_000
    )
    scenario(
      "starts a new execution of a business key as soon as the retention deleted the journal of the first",
      Effect.gen(function*() {
        const world = yield* Cluster.make({
          lane: "Counter",
          retention: { after: "2 seconds", interval: "200 millis" }
        })
        const runner = yield* world.start
        const { workflow } = world.transactions
        const executionId = yield* runner.run(world.transactions.executionId("payment-1"))
        const confirm = Effect.fnUntraced(function*(count: number) {
          const fiber = yield* Effect.forkChild(runner.run(workflow.execute(world.payload("payment-1"))))
          yield* Postgres.eventually(
            "the attempt reaches the node",
            Effect.sync(() => world.signed("payment-1").length === count)
          )
          yield* Postgres.eventually(
            "the attempt reaches the node",
            Effect.map(world.chain.mempool, (hashes) => hashes.length === 1)
          )
          yield* world.chain.mine()
          return yield* Fiber.join(fiber)
        })
        const first = yield* confirm(1)
        expect(first._tag).toBe("Confirmed")
        yield* Postgres.eventually(
          "the job deletes the journal",
          Effect.map(runner.run(Cluster.journalRows(executionId)), (rows) => rows === 0),
          retained
        )
        // at once: the runner must hold nothing of the deleted execution
        const second = yield* confirm(2)
        expect(second._tag).toBe("Confirmed")
        expect(world.signed("payment-1").map((attempt) => attempt.sequence)).toStrictEqual([BigInt(0), BigInt(1)])
        expect(second).not.toStrictEqual(first)
      }),
      300_000
    )
  }
)
