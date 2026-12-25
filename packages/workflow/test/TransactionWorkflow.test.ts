import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Harness from "./utils/harness.ts"

// Runs `body` over a new chain and engine, then checks that no activity name was used for two steps
const scenario = <A, E>(
  name: string,
  options: Harness.HarnessOptions,
  body: (harness: Harness.Harness) => Effect.Effect<A, E, Harness.Requirements>
) =>
  it.effect(name, () =>
    Effect.gen(function*() {
      const harness = yield* Harness.make(options)
      yield* body(harness).pipe(Effect.provide(Harness.layer(harness)))
      expect(harness.activities.names().length).toBeGreaterThan(0)
      expect(harness.activities.reused()).toStrictEqual([])
    }))

const lane = "simulated:alice"

type Outcome = TransactionWorkflow.Outcome<
  SimulatedChain.SimulatedAttempt,
  string,
  string,
  SimulatedChain.SimulatedChainError
>

const unavailable = new SimulatedChain.SimulatedChainError({ reason: "Unavailable" })

// `pass` waits in real time for the fibers of the engine at each second of the test clock, at least 4 ms a second:
// the scenarios that let 300 to 600 seconds pass take 2.5 to 3.8 seconds alone, and more than the 5 seconds a test
// has by default when the other test files load the machine
describe("TransactionWorkflow", { timeout: 20_000 }, () => {
  scenario(
    "confirms a transaction and tells each step to the hooks",
    { lane: "Counter", confirmations: 1 },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [hash] = yield* h.chain.mempool
        expect(h.signed("payment-1").map((attempt) => attempt.hash)).toStrictEqual([hash])
        yield* h.chain.mine()
        yield* h.pass(2)
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Included"])
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toStrictEqual({
          _tag: "Confirmed",
          hash,
          block: BigInt(1),
          attempts: h.signed("payment-1")
        })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Included", "Confirmed"])
        // the attempt of an event is the number of attempts signed when it was emitted
        expect(h.events.map((event) => event.attempt)).toStrictEqual([0, 1, 1, 1, 1])
        expect(new Set(h.events.map((event) => event.idempotencyKey)).size).toBe(5)
        expect(h.activities.names()).toStrictEqual([
          "prepare/1",
          "hook:Prepared/1/1",
          "sequence/1",
          "sign/1/1",
          "hook:Signed/1/1",
          "cancel-check/1/1",
          "broadcast/1/1",
          "hook:Broadcast/1/1",
          "observe/1/1",
          "observe/2/1",
          "hook:Included/1/1",
          "observe/3/1",
          "release/1",
          "hook:Confirmed/1/1"
        ])
        expect(yield* (yield* Sequencer.Sequencer).allocations(lane)).toStrictEqual([])
      })
  )

  scenario(
    "rejects a payload that reverts at prepare, without taking a sequence",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        const outcome = yield* h.finish(yield* h.start("payment-1", "Reverts"))
        expect(outcome._tag).toBe("Rejected")
        expect(outcome._tag === "Rejected" ? outcome.error.reason : undefined).toBe("SimulationFailed")
        expect(h.tags("payment-1")).toStrictEqual(["Rejected"])
        expect(h.activities.names()).toStrictEqual(["prepare/1", "hook:Rejected/1/1"])
        // the next submission of the account takes the first sequence
        yield* h.start("payment-2")
        yield* h.settle
        expect(h.signed("payment-2").map((attempt) => attempt.sequence)).toStrictEqual([BigInt(0)])
      })
  )

  it.effect("signs once when the process stops during the broadcast and the handler starts again", () =>
    Effect.gen(function*() {
      let signs = 0
      let stopped = true
      const h = yield* Harness.make({
        lane: "Counter",
        submission: (submission) => ({
          ...submission,
          sign: (options) =>
            Effect.suspend(() => {
              signs += 1
              return submission.sign(options)
            }),
          broadcast: (attempt) => Effect.suspend(() => stopped ? Effect.never : submission.broadcast(attempt))
        })
      })
      const payload = { key: "payment-1", payload: h.payload("payment-1") }
      yield* Effect.gen(function*() {
        // the first process: its handler lives in a scope that the test closes during the broadcast
        const process = yield* Scope.make()
        yield* Layer.buildWithScope(h.transactions.layer, process)
        const executionId = yield* h.transactions.workflow.execute(payload, { discard: true })
        yield* h.settle
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed"])
        expect(yield* h.chain.mempool).toStrictEqual([])
        yield* Scope.close(process, Exit.void)

        // the second process finds the journal of the first one in the same engine
        stopped = false
        yield* Layer.build(h.transactions.layer)
        yield* h.transactions.workflow.resume(executionId)
        yield* h.settle
        const [signed] = h.signed("payment-1")
        expect(yield* h.chain.mempool).toStrictEqual([signed?.hash])
        yield* h.chain.mine()
        const outcome = yield* h.finish(yield* Effect.forkChild(h.transactions.workflow.execute(payload)))
        expect(outcome).toStrictEqual({ _tag: "Confirmed", hash: signed?.hash, block: BigInt(1), attempts: [signed] })
        expect(signs).toBe(1)
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(h.activities.reused()).toStrictEqual([])
      }).pipe(Effect.provide(Layer.merge(h.engine, h.dependencies)))
    }))

  scenario(
    "names the right hash when the broadcast failed after the node took the transaction",
    { lane: "Counter", retry: Schedule.recurs(0) },
    (h) =>
      Effect.gen(function*() {
        yield* h.chain.failNextBroadcast({ accepted: true })
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [signed] = h.signed("payment-1")
        expect(yield* h.chain.mempool).toStrictEqual([signed?.hash])
        yield* h.chain.mine()
        const outcome = yield* h.finish(fiber)
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: signed?.hash })
        // the broadcast is not known to have succeeded, so no `Broadcast` event was emitted
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Confirmed"])
      })
  )

  scenario(
    "retries a broadcast that failed before the node took the transaction",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        yield* h.chain.failNextBroadcast({ accepted: false })
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        expect(yield* h.chain.mempool).toStrictEqual([])
        yield* h.pass(1)
        expect(yield* h.chain.mempool).toStrictEqual(h.signed("payment-1").map((attempt) => attempt.hash))
        yield* h.chain.mine()
        expect((yield* h.finish(fiber))._tag).toBe("Confirmed")
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
      })
  )

  scenario(
    "broadcasts again a transaction dropped from the mempool",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [hash] = yield* h.chain.mempool
        yield* h.chain.drop(hash!)
        // `NotFound` is read at the next poll, and the rebroadcast comes 30 seconds after it
        yield* h.pass(25)
        expect(yield* h.chain.mempool).toStrictEqual([])
        yield* h.pass(10)
        expect(yield* h.chain.mempool).toStrictEqual([hash])
        expect(h.activities.names()).toContain("rebroadcast/1/1")
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash })
        expect(h.signed("payment-1")).toHaveLength(1)
      })
  )

  scenario("replaces a transaction stuck on a low fee", { lane: "Counter" }, (h) =>
    Effect.gen(function*() {
      const fiber = yield* h.start("payment-1")
      yield* h.settle
      const [first] = yield* h.chain.mempool
      yield* h.chain.setMinFee(BigInt(120))
      yield* h.chain.mine()
      yield* h.pass(110)
      expect(h.signed("payment-1")).toHaveLength(1)
      yield* h.pass(15)
      const [, second] = h.signed("payment-1")
      expect(second?.fee).toBe(BigInt(125))
      expect(yield* h.chain.mempool).toStrictEqual([second?.hash])
      yield* h.chain.mine()
      expect(yield* h.finish(fiber)).toStrictEqual({
        _tag: "Confirmed",
        hash: second?.hash,
        block: BigInt(2),
        attempts: h.signed("payment-1")
      })
      expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
      expect(h.events.find((event) => event._tag === "Replaced")).toMatchObject({
        hash: second?.hash,
        replaced: first,
        attempt: 2
      })
    }))

  scenario(
    "keeps observing without replacing once the fee cap is reached",
    { lane: "Counter", policy: { feeCap: BigInt(110) } },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [hash] = yield* h.chain.mempool
        yield* h.chain.setMinFee(BigInt(120))
        yield* h.until(() => h.tags("payment-1").includes("Stuck"))
        expect(h.events.find((event) => event._tag === "Stuck")).toMatchObject({ reason: "FeeCapReached" })
        // no further replacement is tried
        yield* h.pass(300)
        expect(h.signed("payment-1")).toHaveLength(1)
        expect(h.activities.names().filter((name) => name.startsWith("replace/"))).toStrictEqual(["replace/1/1"])
        yield* h.chain.setMinFee(BigInt(100))
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Stuck", "Confirmed"])
      })
  )

  scenario(
    "names the older attempt when it lands after its replacement",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [first] = yield* h.chain.mempool
        yield* h.chain.setMinFee(BigInt(120))
        yield* h.until(() => h.signed("payment-1").length === 2)
        yield* h.settle
        expect(yield* h.chain.mempool).not.toContain(first)
        // a block producer still held the first attempt
        yield* h.chain.mine({ only: [first!] })
        const outcome = yield* h.finish(fiber)
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: first })
        expect(outcome._tag === "Confirmed" ? outcome.attempts : []).toHaveLength(2)
      })
  )

  scenario(
    "observes again after a reorganisation",
    { lane: "Counter", confirmations: 2 },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [hash] = yield* h.chain.mempool
        yield* h.chain.mine()
        yield* h.until(() => h.tags("payment-1").includes("Included"))
        yield* h.chain.reorganise(1)
        yield* h.until(() => h.tags("payment-1").includes("Reorganized"))
        expect(h.events.find((event) => event._tag === "Reorganized")).toMatchObject({ hash })
        yield* h.chain.mine()
        yield* h.pass(2)
        yield* h.chain.mine()
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash, block: BigInt(1) })
        expect(h.tags("payment-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Included",
          "Reorganized",
          "Included",
          "Confirmed"
        ])
      })
  )

  for (const tag of ["Lease", "None"] as const) {
    scenario(`signs again after an expiry on a ${tag} lane`, { lane: tag, validity: 3 }, (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        // three blocks without the attempt: it can no longer land
        yield* h.chain.mine({ only: [] })
        yield* h.chain.mine({ only: [] })
        yield* h.chain.mine({ only: [] })
        yield* h.until(() => h.signed("payment-1").length === 2)
        yield* h.settle
        const [first, second] = h.signed("payment-1")
        expect(second?.sequence).toBe(first?.sequence)
        expect(second?.validUntil).toBe(BigInt(6))
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toStrictEqual({
          _tag: "Confirmed",
          hash: second?.hash,
          block: BigInt(4),
          attempts: [first, second]
        })
        expect(h.tags("payment-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Expired",
          "Signed",
          "Broadcast",
          "Confirmed"
        ])
        expect(h.activities.names()).toContain("sign/2/1")
        expect(yield* (yield* Sequencer.Sequencer).allocations(lane)).toStrictEqual([])
      }))
  }

  scenario(
    "abandons an expired submission that may sign no further attempt",
    { lane: "Lease", validity: 3, policy: { maxAttempts: 1 } },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        yield* h.chain.mine({ only: [] })
        yield* h.chain.mine({ only: [] })
        yield* h.chain.mine({ only: [] })
        expect(yield* h.finish(fiber)).toStrictEqual({
          _tag: "Abandoned",
          cause: { _tag: "Expired" },
          attempts: h.signed("payment-1"),
          sequence: "Released",
          filler: undefined
        })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Expired", "Abandoned"])
        expect(yield* (yield* Sequencer.Sequencer).allocations(lane)).toStrictEqual([])
      })
  )

  scenario("ends when a foreign transaction takes the sequence", { lane: "Counter" }, (h) =>
    Effect.gen(function*() {
      const fiber = yield* h.start("payment-1")
      yield* h.settle
      yield* h.chain.mineForeign("alice")
      expect(yield* h.finish(fiber)).toStrictEqual({
        _tag: "SequenceTaken",
        block: BigInt(1),
        attempts: h.signed("payment-1")
      })
      expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "SequenceTaken"])
    }))

  scenario(
    "gives the sequence back when cancelled before the broadcast",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        // the signal is stored until the execution reads it
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        const outcome = yield* h.finish(yield* h.start("payment-1"))
        expect(outcome).toStrictEqual({
          _tag: "Cancelled",
          attempts: h.signed("payment-1"),
          sequence: "Released",
          filler: undefined
        })
        expect(yield* h.chain.mempool).toStrictEqual([])
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Cancelled"])
        yield* h.start("payment-2")
        yield* h.settle
        expect(h.signed("payment-2").map((attempt) => attempt.sequence)).toStrictEqual([BigInt(0)])
      })
  )

  it.effect("fills the sequence when cancelled before the broadcast with a later sequence allocated", () =>
    Effect.gen(function*() {
      const signed = yield* Deferred.make<void>()
      const h = yield* Harness.make({
        lane: "Counter",
        onEvent: (event) =>
          event._tag === "Signed" && event.key === "payment-1" && !event.filler ? Deferred.await(signed) : Effect.void
      })
      yield* Effect.gen(function*() {
        const first = yield* h.start("payment-1")
        yield* h.settle
        // the second submission takes the next sequence while the first one waits for its hook
        const second = yield* h.start("payment-2")
        yield* h.settle
        expect(h.signed("payment-2").map((attempt) => attempt.sequence)).toStrictEqual([BigInt(1)])
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        yield* Deferred.succeed(signed, undefined)
        yield* h.settle
        const filler = h.events.flatMap((event) => event._tag === "Signed" && event.filler ? [event.signed] : [])[0]
        expect(filler?.sequence).toBe(BigInt(0))
        expect(yield* h.chain.mempool).toContain(filler?.hash)
        yield* h.chain.mine()
        expect(yield* h.finish(first)).toStrictEqual({
          _tag: "Cancelled",
          attempts: h.signed("payment-1").filter((attempt) => attempt.hash !== filler?.hash),
          sequence: "Filled",
          filler
        })
        expect((yield* h.finish(second))._tag).toBe("Confirmed")
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Signed", "Cancelled"])
        expect(h.activities.reused()).toStrictEqual([])
      }).pipe(Effect.provide(Harness.layer(h)))
    }))

  scenario("ends the wait for a Lease lane on a cancel", { lane: "Lease" }, (h) =>
    Effect.gen(function*() {
      const first = yield* h.start("payment-1")
      yield* h.settle
      // the account is leased to the first submission: the second one waits in `sequence`
      const second = yield* h.start("payment-2")
      yield* h.settle
      expect(h.tags("payment-2")).toStrictEqual(["Prepared"])
      yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-2" })
      expect(yield* h.finish(second)).toStrictEqual({
        _tag: "Cancelled",
        attempts: [],
        sequence: "Released",
        filler: undefined
      })
      yield* h.chain.mine()
      expect((yield* h.finish(first))._tag).toBe("Confirmed")
      // the lane is free again
      const third = yield* h.start("payment-3")
      yield* h.settle
      expect(h.signed("payment-3").map((attempt) => attempt.sequence)).toStrictEqual([BigInt(1)])
      yield* h.chain.mine()
      expect((yield* h.finish(third))._tag).toBe("Confirmed")
    }))

  scenario(
    "stops sending a cancelled transaction that no filler can replace",
    { lane: "Lease", validity: 3 },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        // a Lease lane leaves no gap: nothing is signed, and the attempt is observed until it expires
        yield* h.pass(60)
        expect(h.signed("payment-1")).toHaveLength(1)
        expect(h.activities.names().filter((name) => name.startsWith("rebroadcast/"))).toStrictEqual([])
        yield* h.chain.mine({ only: [] })
        yield* h.chain.mine({ only: [] })
        yield* h.chain.mine({ only: [] })
        expect(yield* h.finish(fiber)).toStrictEqual({
          _tag: "Cancelled",
          attempts: h.signed("payment-1"),
          sequence: "Released",
          filler: undefined
        })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Expired", "Cancelled"])
      })
  )

  scenario("reports the filler when it lands after a cancel", { lane: "Counter" }, (h) =>
    Effect.gen(function*() {
      const fiber = yield* h.start("payment-1")
      yield* h.settle
      const [original] = h.signed("payment-1")
      yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
      yield* h.settle
      const [, filler] = h.signed("payment-1")
      expect(filler?.sequence).toBe(original?.sequence)
      expect(yield* h.chain.mempool).toStrictEqual([filler?.hash])
      yield* h.chain.mine()
      expect(yield* h.finish(fiber)).toStrictEqual({
        _tag: "Cancelled",
        attempts: [original],
        sequence: "Filled",
        filler
      })
      expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Signed", "Cancelled"])
    }))

  scenario("reports the original when it lands after a cancel", { lane: "Counter" }, (h) =>
    Effect.gen(function*() {
      const fiber = yield* h.start("payment-1")
      yield* h.settle
      const [original] = h.signed("payment-1")
      yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
      yield* h.settle
      expect(h.signed("payment-1")).toHaveLength(2)
      // a block producer still held the original
      yield* h.chain.mine({ only: [original!.hash] })
      expect(yield* h.finish(fiber)).toStrictEqual({
        _tag: "Confirmed",
        hash: original?.hash,
        block: BigInt(1),
        attempts: [original]
      })
      expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Signed", "Confirmed"])
    }))

  scenario(
    "sends a failed broadcast again and tells Broadcast after the first one that succeeds",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        // the broadcast and its two retries
        yield* Effect.forEach([1, 2, 3], () => h.chain.failNextBroadcast({ accepted: false }))
        const fiber = yield* h.start("payment-1")
        yield* h.pass(5)
        expect(yield* h.chain.mempool).toStrictEqual([])
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed"])
        // the broadcast gave up: the attempt is observed, and a `cancel` would be read
        expect(h.activities.names().filter((name) => name.startsWith("observe"))).toHaveLength(1)
        yield* h.pass(31)
        expect(yield* h.chain.mempool).toStrictEqual(h.signed("payment-1").map((attempt) => attempt.hash))
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast"])
        yield* h.chain.mine()
        expect((yield* h.finish(fiber))._tag).toBe("Confirmed")
      })
  )

  scenario(
    "sends a filler again when its broadcast failed while the original is pending",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [original] = h.signed("payment-1")
        yield* Effect.forEach([1, 2, 3], () => h.chain.failNextBroadcast({ accepted: false }))
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        yield* h.pass(5)
        const [, filler] = h.signed("payment-1")
        expect(filler).toBeDefined()
        expect(yield* h.chain.mempool).toStrictEqual([original?.hash])
        yield* h.pass(31)
        expect(yield* h.chain.mempool).toStrictEqual([filler?.hash])
        yield* h.chain.mine()
        expect((yield* h.finish(fiber))._tag).toBe("Cancelled")
      })
  )

  scenario(
    "does not send a filler its Signed hook refuses",
    {
      lane: "Counter",
      onEvent: (event) => Effect.succeed(event._tag === "Signed" && event.filler ? "Refuse" as const : undefined)
    },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [original] = h.signed("payment-1")
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        yield* h.pass(40)
        expect(h.signed("payment-1")).toHaveLength(2)
        expect(yield* h.chain.mempool).toStrictEqual([original?.hash])
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash: original?.hash })
      })
  )

  it.effect("keeps observing while replace keeps failing, and calls it again after replaceAfter", () =>
    Effect.gen(function*() {
      let replaces = 0
      const h = yield* Harness.make({
        lane: "Counter",
        submission: (submission) => ({
          ...submission,
          replace: () =>
            Effect.suspend(() => {
              replaces += 1
              return Effect.fail(unavailable)
            })
        })
      })
      yield* Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [hash] = yield* h.chain.mempool
        yield* h.chain.setMinFee(BigInt(120))
        yield* h.pass(400)
        // each activity calls `replace` once and retries it twice, then the next one waits for `replaceAfter`
        const activities = h.activities.names().filter((name) => name.startsWith("replace/"))
        expect(activities).toStrictEqual(["replace/1/1", "replace/2/1", "replace/3/1"])
        expect(replaces).toBe(9)
        expect(h.signed("payment-1")).toHaveLength(1)
        // the attempt is still observed
        yield* h.chain.setMinFee(BigInt(100))
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash })
        expect(h.activities.reused()).toStrictEqual([])
      }).pipe(Effect.provide(Harness.layer(h)))
    }))

  // a submission cancelled before its broadcast, while a later sequence of its lane is allocated: only a filler can
  // use its sequence, and no attempt can land
  const cancelledBeforeBroadcast = <A, E>(
    wrap: NonNullable<Harness.HarnessOptions["submission"]>,
    body: (harness: Harness.Harness, first: Fiber.Fiber<Outcome>) => Effect.Effect<A, E, Harness.Requirements>
  ) =>
    Effect.gen(function*() {
      const signed = yield* Deferred.make<void>()
      const h = yield* Harness.make({
        lane: "Counter",
        submission: wrap,
        onEvent: (event) =>
          event._tag === "Signed" && event.key === "payment-1" && !event.filler ? Deferred.await(signed) : Effect.void
      })
      yield* Effect.gen(function*() {
        const first = yield* h.start("payment-1")
        yield* h.settle
        yield* h.start("payment-2")
        yield* h.settle
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        yield* Deferred.succeed(signed, undefined)
        yield* body(h, first)
        expect(h.activities.reused()).toStrictEqual([])
      }).pipe(Effect.provide(Harness.layer(h)))
    })

  it.effect("ends with a Gap when fill keeps failing and no attempt can land", () => {
    let fills = 0
    return cancelledBeforeBroadcast(
      (submission) => ({
        ...submission,
        fill: () =>
          Effect.suspend(() => {
            fills += 1
            return Effect.fail(unavailable)
          })
      }),
      (h, first) =>
        Effect.gen(function*() {
          expect(yield* h.finish(first)).toStrictEqual({
            _tag: "Cancelled",
            attempts: h.signed("payment-1"),
            sequence: "Gap",
            filler: undefined
          })
          // `fill` and its two retries
          expect(fills).toBe(3)
          expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Cancelled"])
          // the allocation is ended: the lane only holds the later sequence
          const allocations = yield* (yield* Sequencer.Sequencer).allocations(lane)
          expect(allocations.map((allocation) => allocation.sequence)).toStrictEqual([BigInt(1)])
        })
    )
  })

  it.effect("keeps observing a filler whose broadcasts fail after the node took it", () => {
    let sends = 0
    return cancelledBeforeBroadcast(
      (submission) => ({
        ...submission,
        // the node takes the filler, and its answer is lost
        broadcast: (attempt) =>
          Effect.suspend(() => {
            if (!attempt.signed.endsWith(":fill")) return submission.broadcast(attempt)
            sends += 1
            return Effect.andThen(submission.broadcast(attempt), Effect.fail(unavailable))
          })
      }),
      (h, first) =>
        Effect.gen(function*() {
          yield* h.settle
          yield* h.pass(600)
          const filler = h.events.flatMap((event) => event._tag === "Signed" && event.filler ? [event.signed] : [])[0]
          expect(sends).toBeGreaterThanOrEqual(9)
          expect(first.pollUnsafe()).toBeUndefined()
          expect(yield* h.chain.mempool).toContain(filler?.hash)
          yield* h.chain.mine()
          expect(yield* h.finish(first)).toMatchObject({ _tag: "Cancelled", sequence: "Filled", filler })
        })
    )
  })

  it.effect("ends with a Gap when the broadcast of the filler keeps failing and no attempt can land", () => {
    let sends = 0
    return cancelledBeforeBroadcast(
      (submission) => ({
        ...submission,
        broadcast: (attempt) =>
          Effect.suspend(() => {
            if (!attempt.signed.endsWith(":fill")) return submission.broadcast(attempt)
            sends += 1
            return Effect.fail(unavailable)
          })
      }),
      (h, first) =>
        Effect.gen(function*() {
          const outcome = yield* h.finish(first)
          const filler = h.events.flatMap((event) => event._tag === "Signed" && event.filler ? [event.signed] : [])[0]
          expect(filler).toBeDefined()
          expect(outcome).toStrictEqual({
            _tag: "Cancelled",
            attempts: h.signed("payment-1").filter((attempt) => attempt.hash !== filler?.hash),
            sequence: "Gap",
            filler
          })
          // three broadcasts, each retried twice
          const names = h.activities.names()
          expect(names.filter((name) => name.includes("fill") || name.startsWith("rebroadcast"))).toStrictEqual([
            "fill/1/1",
            "broadcast-fill/1",
            "rebroadcast/1/1",
            "rebroadcast/2/1"
          ])
          expect(sends).toBe(9)
        })
    )
  })

  it.effect("calls fill again after rebroadcastAfter while the original can still land", () =>
    Effect.gen(function*() {
      let failures = 4
      const h = yield* Harness.make({
        lane: "Counter",
        submission: (submission) => ({
          ...submission,
          fill: (options) =>
            Effect.suspend(() => {
              failures -= 1
              return failures >= 0 ? Effect.fail(unavailable) : submission.fill!(options)
            })
        })
      })
      yield* Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [original] = h.signed("payment-1")
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        // `fill` and its two retries failed: the original is observed
        yield* h.pass(10)
        expect(h.signed("payment-1")).toHaveLength(1)
        expect(yield* h.chain.mempool).toStrictEqual([original?.hash])
        yield* h.pass(30)
        const [, filler] = h.signed("payment-1")
        expect(yield* h.chain.mempool).toStrictEqual([filler?.hash])
        expect(h.activities.names().filter((name) => name.startsWith("fill/"))).toStrictEqual(["fill/1/1", "fill/2/1"])
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toStrictEqual({
          _tag: "Cancelled",
          attempts: [original],
          sequence: "Filled",
          filler
        })
        expect(h.activities.reused()).toStrictEqual([])
      }).pipe(Effect.provide(Harness.layer(h)))
    }))

  scenario(
    "reports the original when it lands while fill keeps failing",
    {
      lane: "Counter",
      submission: (submission) => ({ ...submission, fill: () => Effect.fail(unavailable) })
    },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [original] = h.signed("payment-1")
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        yield* h.pass(70)
        expect(h.signed("payment-1")).toHaveLength(1)
        expect(h.activities.names().filter((name) => name.startsWith("fill/")).length).toBeGreaterThan(1)
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash: original?.hash })
      })
  )

  scenario(
    "calls fill once when the fee of the filler is above the cap",
    { lane: "Counter", policy: { feeCap: BigInt(105) } },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [original] = h.signed("payment-1")
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        yield* h.pass(100)
        expect(h.signed("payment-1")).toHaveLength(1)
        expect(h.activities.names().filter((name) => name.startsWith("fill/"))).toStrictEqual(["fill/1/1"])
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash: original?.hash })
      })
  )

  it("reads the observations and the outcomes that version 0.1.0 stored, and stores the same ones", () => {
    // encoded by the build of 0.1.0 (core 0.6.0), before `usedBy`: the journal of an execution in flight holds them
    const stored = {
      observations: [
        { _tag: "NotFound" },
        { _tag: "Pending" },
        { _tag: "Expired" },
        { _tag: "Included", hash: "a", block: "7" },
        { _tag: "Confirmed", hash: "a", block: "7" },
        { _tag: "Failed", hash: "a", block: "7", reason: "reverted" },
        { _tag: "SequenceTaken", block: "9" }
      ],
      outcomes: [
        { _tag: "Confirmed", hash: "a", block: "7", attempts: [{ hash: "a", fee: "100" }] },
        { _tag: "SequenceTaken", block: "9", attempts: [{ hash: "a", fee: "100" }] }
      ]
    }
    const observation = Schema.toCodecJson(Submission.Observation({ hash: Schema.String, reason: Schema.String }))
    const outcome = Schema.toCodecJson(TransactionWorkflow.Outcome({
      attempt: Schema.Struct({ hash: Schema.String, fee: Schema.BigInt }),
      hash: Schema.String,
      reason: Schema.String,
      error: Schema.String
    }))
    for (const json of stored.observations) {
      expect(Schema.encodeSync(observation)(Schema.decodeUnknownSync(observation)(json))).toStrictEqual(json)
    }
    for (const json of stored.outcomes) {
      expect(Schema.encodeSync(outcome)(Schema.decodeUnknownSync(outcome)(json))).toStrictEqual(json)
    }
    expect(Schema.decodeUnknownSync(observation)({ _tag: "SequenceTaken", block: "9", usedBy: "z" })).toStrictEqual({
      _tag: "SequenceTaken",
      block: BigInt(9),
      usedBy: "z"
    })
  })

  it.effect("gives observe the last observation, and tells Reorganized only once observe no longer answers it", () =>
    Effect.gen(function*() {
      const lasts: Array<string | undefined> = []
      // a submission whose reads cannot tell yet whether the attempt left its block: it answers `last` again
      let unproven = true
      const h = yield* Harness.make({
        lane: "Counter",
        confirmations: 2,
        submission: (submission) => ({
          ...submission,
          observe: (options) =>
            Effect.suspend(() => {
              lasts.push(options.last?._tag)
              return unproven && options.last?._tag === "Included"
                ? Effect.succeed(options.last)
                : submission.observe(options)
            })
        })
      })
      yield* Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        const [hash] = yield* h.chain.mempool
        yield* h.chain.mine()
        yield* h.until(() => h.tags("payment-1").includes("Included"))
        yield* h.chain.reorganise(1)
        yield* h.pass(10)
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Included"])
        expect(lasts[lasts.length - 1]).toBe("Included")
        unproven = false
        yield* h.until(() => h.tags("payment-1").includes("Reorganized"))
        yield* h.chain.mine()
        yield* h.pass(2)
        yield* h.chain.mine()
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash })
        // each read is given the observation before it
        expect(new Set(lasts)).toStrictEqual(new Set(["NotFound", "Pending", "Included"]))
      }).pipe(Effect.provide(Harness.layer(h)))
    }))

  scenario(
    "tells Reorganized for a transaction that returns in another block between two observations",
    { lane: "Counter", confirmations: 3 },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        yield* h.chain.mine()
        yield* h.pass(2)
        yield* h.chain.reorganise(1)
        yield* h.chain.mine({ only: [] })
        yield* h.chain.mine()
        yield* h.pass(2)
        expect(h.tags("payment-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Included",
          "Reorganized",
          "Included"
        ])
        expect(h.events.flatMap((event) => event._tag === "Included" ? [event.block] : [])).toStrictEqual([
          BigInt(1),
          BigInt(2)
        ])
        yield* h.chain.mine()
        yield* h.chain.mine()
        yield* h.chain.mine()
        expect((yield* h.finish(fiber))._tag).toBe("Confirmed")
      })
  )

  scenario("names its allocation by its execution id", { lane: "Counter" }, (h) =>
    Effect.gen(function*() {
      const fiber = yield* h.start("payment-1")
      yield* h.settle
      const sequencer = yield* Sequencer.Sequencer
      expect((yield* sequencer.allocations(lane)).map((allocation) => allocation.key)).toStrictEqual([
        yield* h.transactions.executionId("payment-1")
      ])
      yield* h.chain.mine()
      yield* h.finish(fiber)
    }))

  scenario("replaces at once on a bump signal", { lane: "Counter" }, (h) =>
    Effect.gen(function*() {
      const fiber = yield* h.start("payment-1")
      yield* h.settle
      yield* TransactionWorkflow.bump(h.transactions, { key: "payment-1", attempt: 1 })
      yield* h.settle
      const [, second] = h.signed("payment-1")
      expect(yield* h.chain.mempool).toStrictEqual([second?.hash])
      expect(yield* Clock.currentTimeMillis).toBeLessThan(5000)
      // a bump of an attempt that is no longer the current one changes nothing
      yield* TransactionWorkflow.bump(h.transactions, { key: "payment-1", attempt: 1 })
      yield* h.pass(5)
      expect(h.signed("payment-1")).toHaveLength(2)
      yield* h.chain.mine()
      expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash: second?.hash })
      expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
    }))

  scenario(
    "runs one execution for two calls with the same business key",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        const first = yield* h.start("payment-1")
        const second = yield* Effect.forkChild(
          h.transactions.workflow.execute({ key: "payment-1", payload: h.payload("another-payload") })
        )
        yield* h.settle
        expect(yield* h.chain.mempool).toHaveLength(1)
        yield* h.chain.mine()
        const outcome = yield* h.finish(first)
        expect(yield* h.finish(second)).toStrictEqual(outcome)
        expect(h.signed("payment-1")).toHaveLength(1)
        expect(yield* h.transactions.executionId("payment-1")).toBe(
          yield* h.transactions.workflow.executionId({ key: "payment-1", payload: h.payload("payment-1") })
        )
      })
  )

  scenario(
    "gives consecutive sequences to the executions of one Counter lane",
    { lane: "Counter" },
    (h) =>
      Effect.gen(function*() {
        const keys = ["payment-1", "payment-2", "payment-3"]
        const fibers = yield* Effect.forEach(keys, (key) => h.start(key))
        yield* h.settle
        expect(keys.flatMap((key) => h.signed(key).map((attempt) => attempt.sequence)).sort()).toStrictEqual([
          BigInt(0),
          BigInt(1),
          BigInt(2)
        ])
        yield* h.chain.mine()
        const outcomes = yield* Effect.forEach(fibers, h.finish)
        expect(outcomes.map((outcome) => outcome._tag)).toStrictEqual(["Confirmed", "Confirmed", "Confirmed"])
      })
  )

  it.effect("waits for the Signed hook to succeed before the broadcast", () =>
    Effect.gen(function*() {
      const deliveries: Array<string> = []
      const h = yield* Harness.make({
        lane: "Counter",
        onEvent: (event) =>
          Effect.suspend(() => {
            if (event._tag !== "Signed") return Effect.void
            deliveries.push(event.idempotencyKey)
            return deliveries.length < 3 ? Effect.fail("the business database is down") : Effect.void
          })
      })
      yield* Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        expect(deliveries).toHaveLength(1)
        // the hook is delivered again after 1 second, then after 2 seconds
        yield* h.pass(1)
        expect(deliveries).toHaveLength(2)
        expect(yield* h.chain.mempool).toStrictEqual([])
        yield* h.pass(2)
        expect(deliveries).toHaveLength(3)
        expect(new Set(deliveries).size).toBe(1)
        expect(yield* h.chain.mempool).toStrictEqual(h.signed("payment-1").map((attempt) => attempt.hash))
        yield* h.chain.mine()
        expect((yield* h.finish(fiber))._tag).toBe("Confirmed")
        expect(h.activities.reused()).toStrictEqual([])
      }).pipe(Effect.provide(Harness.layer(h)))
    }))

  scenario(
    "stops replacing at maxAttempts and keeps observing",
    { lane: "Counter", policy: { maxAttempts: 2 } },
    (h) =>
      Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.settle
        yield* h.chain.setMinFee(BigInt(1000))
        yield* h.until(() => h.tags("payment-1").includes("Stuck"))
        expect(h.events.find((event) => event._tag === "Stuck")).toMatchObject({ reason: "MaxAttempts", attempt: 2 })
        yield* h.pass(300)
        expect(h.signed("payment-1")).toHaveLength(2)
        const [, second] = h.signed("payment-1")
        yield* h.chain.setMinFee(BigInt(100))
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toMatchObject({ _tag: "Confirmed", hash: second?.hash })
        expect(h.tags("payment-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Signed",
          "Replaced",
          "Stuck",
          "Confirmed"
        ])
      })
  )

  it.effect("cancels before any sequence when a hook refuses Prepared", () =>
    Effect.gen(function*() {
      const h = yield* Harness.make({
        lane: "Counter",
        onEvent: (event) => Effect.succeed(event._tag === "Prepared" ? "Refuse" as const : "Proceed" as const)
      })
      yield* Effect.gen(function*() {
        expect(yield* h.finish(yield* h.start("payment-1"))).toStrictEqual({
          _tag: "Cancelled",
          attempts: [],
          sequence: "None",
          filler: undefined
        })
        expect(h.activities.names()).toStrictEqual(["prepare/1", "hook:Prepared/1/1", "hook:Cancelled/1/1"])
      }).pipe(Effect.provide(Harness.layer(h)))
    }))

  scenario(
    "abandons and gives the sequence back when sign fails with a final error",
    {
      lane: "Counter",
      submission: (submission) => ({ ...submission, sign: () => Effect.fail(unavailable) }),
      isFinal: (_, step) => step === "sign"
    },
    (h) =>
      Effect.gen(function*() {
        expect(yield* h.finish(yield* h.start("payment-1"))).toStrictEqual({
          _tag: "Abandoned",
          cause: { _tag: "StepFailed", step: "sign", error: unavailable },
          attempts: [],
          sequence: "Released",
          filler: undefined
        })
        expect(h.tags("payment-1")).toStrictEqual(["Prepared", "Abandoned"])
        expect(yield* (yield* Sequencer.Sequencer).allocations(lane)).toStrictEqual([])
      })
  )

  it.effect("suspends when observe fails with a final error, and observes again on resume", () =>
    Effect.gen(function*() {
      let down = true
      const h = yield* Harness.make({
        lane: "Counter",
        submission: (submission) => ({
          ...submission,
          observe: (options) => Effect.suspend(() => down ? Effect.fail(unavailable) : submission.observe(options))
        }),
        isFinal: (_, step) => step === "observe"
      })
      yield* Effect.gen(function*() {
        const payload = { key: "payment-1", payload: h.payload("payment-1") }
        const executionId = yield* h.transactions.workflow.execute(payload, { discard: true })
        yield* h.settle
        const suspended = yield* h.transactions.workflow.poll(executionId)
        expect(Option.map(suspended, (result) => result._tag)).toStrictEqual(Option.some("Suspended"))
        down = false
        yield* h.chain.mine()
        yield* h.transactions.workflow.resume(executionId)
        const outcome = yield* h.finish(yield* Effect.forkChild(h.transactions.workflow.execute(payload)))
        expect(outcome._tag).toBe("Confirmed")
        expect(h.activities.reused()).toStrictEqual([])
      }).pipe(Effect.provide(Harness.layer(h)))
    }))

  // a node outage: the step fails with an error that is not final, for as long as `down` holds
  const outage = (step: "prepare" | "sequence" | "sign", laneTag: "Counter" | "Lease" = "Counter") => {
    const state = { down: true, calls: 0 }
    const failing = <A>(effect: Effect.Effect<A, SimulatedChain.SimulatedChainError>) =>
      Effect.suspend(() => {
        state.calls += 1
        return state.down ? Effect.fail(unavailable) : effect
      })
    const options: Harness.HarnessOptions = {
      lane: laneTag,
      // by default every error of `prepare` is final: here only a revert is
      isFinal: (error) => error.reason === "SimulationFailed",
      submission: (submission) => ({
        ...submission,
        prepare: (payload) => step === "prepare" ? failing(submission.prepare(payload)) : submission.prepare(payload),
        lane: (payload) => {
          const lane = submission.lane(payload)
          return step === "sequence" && lane._tag !== "None" ? { ...lane, floor: failing(lane.floor) } : lane
        },
        sign: (options) => step === "sign" ? failing(submission.sign(options)) : submission.sign(options)
      })
    }
    return { state, options }
  }

  for (
    const { step, laneTag, tags, sequence } of [
      { step: "prepare", laneTag: "Counter", tags: ["Cancelled"], sequence: "None" },
      { step: "sequence", laneTag: "Counter", tags: ["Prepared", "Cancelled"], sequence: "Released" },
      { step: "sequence", laneTag: "Lease", tags: ["Prepared", "Cancelled"], sequence: "Released" },
      { step: "sign", laneTag: "Counter", tags: ["Prepared", "Cancelled"], sequence: "Released" },
      { step: "sign", laneTag: "Lease", tags: ["Prepared", "Cancelled"], sequence: "Released" }
    ] as const
  ) {
    it.effect(`honours a cancel while ${step} keeps failing on a ${laneTag} lane`, () => {
      const { options, state } = outage(step, laneTag)
      return Effect.gen(function*() {
        const h = yield* Harness.make(options)
        yield* Effect.gen(function*() {
          const fiber = yield* h.start("payment-1")
          yield* h.pass(90)
          const before = state.calls
          expect(before).toBeGreaterThan(3)
          expect(fiber.pollUnsafe()).toBeUndefined()
          yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
          // the step is still failing: the cancel is read before its next retry
          expect(yield* h.finish(fiber)).toStrictEqual({
            _tag: "Cancelled",
            attempts: [],
            sequence,
            filler: undefined
          })
          expect(state.down).toBe(true)
          expect(state.calls).toBeLessThanOrEqual(before + 1)
          expect(h.tags("payment-1")).toStrictEqual(tags)
          expect(yield* h.chain.mempool).toStrictEqual([])
          expect(yield* (yield* Sequencer.Sequencer).allocations(lane)).toStrictEqual([])
          expect(h.activities.reused()).toStrictEqual([])
          // nothing is left behind: the next submission of the account takes the first sequence
          state.down = false
          const next = yield* h.start("payment-2")
          yield* h.until(() => h.signed("payment-2").length === 1)
          expect(h.signed("payment-2").map((attempt) => attempt.sequence)).toStrictEqual([BigInt(0)])
          yield* h.chain.mine()
          expect((yield* h.finish(next))._tag).toBe("Confirmed")
        }).pipe(Effect.provide(Harness.layer(h)))
      })
    })
  }

  it.effect("fills the sequence on a cancel while sign keeps failing and a later sequence is allocated", () => {
    const { options, state } = outage("sign")
    return Effect.gen(function*() {
      const h = yield* Harness.make(options)
      yield* Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.pass(10)
        // a later sequence of the lane is allocated outside the workflow: sequence 0 can no longer be given back
        const sequencer = yield* Sequencer.Sequencer
        expect(
          yield* sequencer.allocate({
            lane: { _tag: "Counter", key: lane, floor: Effect.succeed(BigInt(0)) },
            key: "x"
          })
        ).toBe(BigInt(1))
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        yield* h.until(() => h.signed("payment-1").length === 1)
        const [filler] = h.signed("payment-1")
        expect(filler?.sequence).toBe(BigInt(0))
        expect(yield* h.chain.mempool).toStrictEqual([filler?.hash])
        yield* h.chain.mine()
        expect(yield* h.finish(fiber)).toStrictEqual({ _tag: "Cancelled", attempts: [], sequence: "Filled", filler })
        expect(state.down).toBe(true)
      }).pipe(Effect.provide(Harness.layer(h)))
    })
  })

  it.effect("honours a cancel while the sign after an expiry keeps failing", () => {
    const { options, state } = outage("sign")
    return Effect.gen(function*() {
      const h = yield* Harness.make({ ...options, validity: 3 })
      state.down = false
      yield* Effect.gen(function*() {
        const fiber = yield* h.start("payment-1")
        yield* h.until(() => h.tags("payment-1").includes("Broadcast"))
        const [first] = h.signed("payment-1")
        yield* h.chain.drop(first?.hash ?? "")
        state.down = true
        for (let block = 0; block < 4; block++) yield* h.chain.mine({ only: [] })
        yield* h.until(() => h.tags("payment-1").includes("Expired"))
        yield* h.pass(30)
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* TransactionWorkflow.cancel(h.transactions, { key: "payment-1" })
        expect(yield* h.finish(fiber)).toStrictEqual({
          _tag: "Cancelled",
          attempts: [first],
          sequence: "Released",
          filler: undefined
        })
        expect(h.signed("payment-1")).toHaveLength(1)
      }).pipe(Effect.provide(Harness.layer(h)))
    })
  })

  for (const step of ["prepare", "sequence", "sign"] as const) {
    it.effect(`waits through an outage of ${step} and then confirms`, () => {
      const { options, state } = outage(step)
      return Effect.gen(function*() {
        const h = yield* Harness.make(options)
        yield* Effect.gen(function*() {
          const fiber = yield* h.start("payment-1")
          // longer than any bound on the retries of a step
          yield* h.pass(300)
          expect(fiber.pollUnsafe()).toBeUndefined()
          expect(state.calls).toBeGreaterThan(10)
          state.down = false
          yield* h.until(() => h.signed("payment-1").length === 1)
          yield* h.chain.mine()
          expect((yield* h.finish(fiber))._tag).toBe("Confirmed")
          // one activity ran the step through the outage
          expect(h.activities.names().filter((name) => name.startsWith(step))).toHaveLength(1)
        }).pipe(Effect.provide(Harness.layer(h)))
      })
    })
  }
})
