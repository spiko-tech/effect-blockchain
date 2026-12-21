import * as Confirmations from "@effect-blockchain/core/Confirmations"
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Metrics from "@effect-blockchain/core/test/utils/metrics"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"

class FakeRpcError extends Schema.TaggedError<FakeRpcError>()("FakeRpcError", { reason: JsonRpc.Reason }) {}

type Read = "Pending" | "Confirmed" | FakeRpcError

// a status fetch answering `reads` in order, then its last one
const setup = (...reads: ReadonlyArray<Read>) => {
  const state = { polls: 0 }
  const fetch = Effect.suspend(() => {
    const read = reads[Math.min(state.polls++, reads.length - 1)]
    return typeof read === "string" ? Effect.succeed(read) : Effect.fail(read)
  })
  const wait = (poll?: Schedule.Schedule<unknown>) =>
    Confirmations.awaitConfirmation({ fetch, isFinal: (status) => status === "Confirmed", poll })
  return { state, wait }
}

const unavailable = new FakeRpcError({ reason: new JsonRpc.Unavailable({ status: 429 }) })
const rejected = new FakeRpcError({ reason: new JsonRpc.Rejected() })

describe("Confirmations", () => {
  it("lastConfirmedBlock is the head minus the confirmations, never below 0", () => {
    expect(Confirmations.lastConfirmedBlock(BigInt(100), 5)).toBe(BigInt(95))
    expect(Confirmations.lastConfirmedBlock(BigInt(100), 0)).toBe(BigInt(100))
    expect(Confirmations.lastConfirmedBlock(BigInt(3), 5)).toBe(BigInt(0))
  })

  it.effect("awaitConfirmation polls every DEFAULT_POLL_INTERVAL until the status is final", () =>
    Effect.gen(function*() {
      const { state, wait } = setup("Pending", "Confirmed")
      const fiber = yield* Effect.forkChild(wait())
      yield* TestClock.adjust("9 seconds")
      expect(state.polls).toBe(1)
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(fiber)).toBe("Confirmed")
      expect(state.polls).toBe(2)
    }))

  it.effect("awaitConfirmation keeps waiting through a transient failure", () =>
    Effect.gen(function*() {
      const { state, wait } = setup("Pending", unavailable, "Pending", "Confirmed")
      const fiber = yield* Effect.forkChild(wait())
      yield* TestClock.adjust("20 seconds")
      expect(state.polls).toBe(3)
      expect(fiber.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("10 seconds")
      expect(yield* Fiber.join(fiber)).toBe("Confirmed")
      expect(state.polls).toBe(4)
    }))

  it.effect("awaitConfirmation fails on a non-transient failure", () =>
    Effect.gen(function*() {
      const { state, wait } = setup("Pending", rejected, "Confirmed")
      const fiber = yield* Effect.forkChild(Effect.flip(wait()))
      yield* TestClock.adjust("10 seconds")
      expect(yield* Fiber.join(fiber)).toBe(rejected)
      expect(state.polls).toBe(2)
    }))

  it.effect("awaitConfirmation returns the last read when poll ends first", () =>
    Effect.gen(function*() {
      const pending = setup("Pending")
      expect(yield* pending.wait(Schedule.recurs(2))).toBe("Pending")
      expect(pending.state.polls).toBe(3)
      const failing = setup("Pending", unavailable)
      expect(yield* Effect.flip(failing.wait(Schedule.recurs(1)))).toBe(unavailable)
    }))
})

// a chain whose confirmed head is `state.head`, recording each head read and step, and failing the steps of `failures`
// once each, in order
const chain = (head: number, failures: ReadonlyArray<FakeRpcError> = []) => {
  const state = { head: BigInt(head), heads: 0, calls: Array<string>(), failures: [...failures] }
  const lastConfirmedBlock = Effect.sync(() => {
    state.heads++
    return state.head
  })
  const step = ({ fromBlock, toBlock }: Confirmations.BlockRange) =>
    Effect.suspend(() => {
      state.calls.push(`${fromBlock}-${toBlock}`)
      const failure = state.failures.shift()
      return failure === undefined ? Effect.succeed(`${fromBlock}-${toBlock}`) : Effect.fail(failure)
    })
  const sample = ({ block, previous }: Confirmations.SamplePosition<string>) =>
    Effect.suspend(() => {
      state.calls.push(`${block}`)
      const failure = state.failures.shift()
      return failure === undefined
        ? Effect.succeed(`${block}<${Option.getOrElse(previous, () => "none")}`)
        : Effect.fail(failure)
    })
  return { state, lastConfirmedBlock, step, sample }
}

describe("Confirmations.retryTransient", () => {
  it.effect("retries a transient failure on retry and fails at once on any other", () =>
    Effect.gen(function*() {
      const transient = chain(0, [unavailable, unavailable])
      const step = transient.step({ fromBlock: BigInt(1), toBlock: BigInt(2) })
      expect(yield* Confirmations.retryTransient(step, Schedule.recurs(2))).toBe("1-2")
      expect(transient.state.calls).toHaveLength(3)

      const other = chain(0, [rejected])
      const failing = other.step({ fromBlock: BigInt(1), toBlock: BigInt(2) })
      expect(yield* Effect.flip(failing.pipe(Confirmations.retryTransient(Schedule.recurs(2))))).toBe(rejected)
      expect(other.state.calls).toHaveLength(1)

      const off = chain(0, [unavailable])
      expect(
        yield* Effect.flip(
          Confirmations.retryTransient(off.step({ fromBlock: BigInt(1), toBlock: BigInt(1) }), undefined)
        )
      )
        .toBe(unavailable)
    }))

  it.effect("keeps the tagged error of the effect in its curried form", () =>
    Effect.gen(function*() {
      const failing = chain(0, [rejected]).step({ fromBlock: BigInt(1), toBlock: BigInt(1) })
      const recovered = failing.pipe(
        Confirmations.retryTransient(Schedule.recurs(2)),
        Effect.catchTag("FakeRpcError", (error) => Effect.succeed(error.reason._tag))
      )
      expect(yield* recovered).toBe("Rejected")
    }))
})

describe("Confirmations.followConfirmed", () => {
  const follow = (
    fake: ReturnType<typeof chain>,
    options: Partial<Confirmations.FollowOptions<FakeRpcError>> & { readonly fromBlock: bigint }
  ) =>
    Confirmations.followConfirmed({
      lastConfirmedBlock: fake.lastConfirmedBlock,
      size: 10,
      step: fake.step,
      ...options
    })

  it.effect("walks the confirmed ranges and ends at toBlock without polling", () =>
    Effect.gen(function*() {
      const fake = chain(100)
      const batches = yield* Stream.runCollect(follow(fake, { fromBlock: BigInt(5), toBlock: BigInt(30) }))
      expect(batches).toStrictEqual(["5-14", "15-24", "25-30"])
      expect(fake.state.heads).toBe(1)
    }))

  it.effect("fails with a SchemaError when size is not a positive safe integer", () =>
    Effect.gen(function*() {
      for (const size of [0, -1, 1.5]) {
        const fake = chain(100)
        const stream = Confirmations.followConfirmed({
          lastConfirmedBlock: fake.lastConfirmedBlock,
          size,
          step: fake.step,
          fromBlock: BigInt(0)
        })
        const error = yield* Effect.flip(Stream.runCollect(stream))
        expect(error._tag).toBe("SchemaError")
        expect(fake.state.heads).toBe(0)
      }
    }))

  it.effect("is empty when fromBlock > toBlock", () =>
    Effect.gen(function*() {
      const fake = chain(100)
      expect(yield* Stream.runCollect(follow(fake, { fromBlock: BigInt(5), toBlock: BigInt(4) }))).toStrictEqual([])
      expect(fake.state.heads).toBe(0)
    }))

  it.effect("drains to the head and ends on Schedule.recurs(0)", () =>
    Effect.gen(function*() {
      const fake = chain(22)
      const batches = yield* Stream.runCollect(follow(fake, { fromBlock: BigInt(5), poll: Schedule.recurs(0) }))
      expect(batches).toStrictEqual(["5-14", "15-22"])
      expect(fake.state.heads).toBe(2)
    }))

  it.effect("waits on poll, every DEFAULT_POLL_INTERVAL by default, once it reaches the head", () =>
    Effect.gen(function*() {
      const fake = chain(12)
      const fiber = yield* follow(fake, { fromBlock: BigInt(5), toBlock: BigInt(30) }).pipe(
        Stream.runCollect,
        Effect.forkChild
      )
      yield* TestClock.adjust(0)
      expect(fake.state.calls).toStrictEqual(["5-12"])
      fake.state.head = BigInt(40)
      yield* TestClock.adjust("9 seconds")
      expect(fake.state.calls).toStrictEqual(["5-12"])
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(fiber)).toStrictEqual(["5-12", "13-22", "23-30"])
      expect(fake.state.heads).toBe(3)
    }))

  it.effect("retries a step failing with a transient reason at the same range, with retry", () =>
    Effect.gen(function*() {
      const fake = chain(100, [unavailable])
      const stream = follow(fake, { fromBlock: BigInt(0), toBlock: BigInt(15), retry: Schedule.recurs(1) })
      expect(yield* Stream.runCollect(stream)).toStrictEqual(["0-9", "10-15"])
      expect(fake.state.calls).toStrictEqual(["0-9", "0-9", "10-15"])
    }))

  it.effect("fails on a transient failure without retry and on a non-transient one with retry", () =>
    Effect.gen(function*() {
      const transient = chain(100, [unavailable])
      expect(yield* Effect.flip(Stream.runCollect(follow(transient, { fromBlock: BigInt(0) })))).toBe(unavailable)
      const other = chain(100, [rejected])
      const stream = follow(other, { fromBlock: BigInt(0), retry: Schedule.recurs(3) })
      expect(yield* Effect.flip(Stream.runCollect(stream))).toBe(rejected)
      expect(other.state.calls).toStrictEqual(["0-9"])
    }))
})

describe("Confirmations.sampleConfirmed", () => {
  const sample = (
    fake: ReturnType<typeof chain>,
    options: Partial<Confirmations.FollowOptions<FakeRpcError>> & {
      readonly fromBlock: bigint
      readonly reuseHead?: boolean
    }
  ) =>
    Confirmations.sampleConfirmed({
      lastConfirmedBlock: fake.lastConfirmedBlock,
      step: 10,
      sample: fake.sample,
      ...options
    })

  it.effect("fails with a SchemaError when step is not a positive safe integer", () =>
    Effect.gen(function*() {
      for (const step of [0, -1, 1.5]) {
        const fake = chain(100)
        const stream = Confirmations.sampleConfirmed({
          lastConfirmedBlock: fake.lastConfirmedBlock,
          step,
          sample: fake.sample,
          fromBlock: BigInt(0)
        })
        const error = yield* Effect.flip(Stream.runCollect(stream))
        expect(error._tag).toBe("SchemaError")
        expect(fake.state.heads).toBe(0)
      }
    }))

  it.effect("samples every step blocks with the previous sample and ends after toBlock", () =>
    Effect.gen(function*() {
      const fake = chain(100)
      const samples = yield* Stream.runCollect(sample(fake, { fromBlock: BigInt(5), toBlock: BigInt(30) }))
      expect(samples).toStrictEqual(["5<none", "15<5<none", "25<15<5<none"])
      expect(fake.state.heads).toBe(1)
    }))

  it.effect("drains to the head and ends on Schedule.recurs(0)", () =>
    Effect.gen(function*() {
      const fake = chain(20)
      const samples = yield* Stream.runCollect(sample(fake, { fromBlock: BigInt(0), poll: Schedule.recurs(0) }))
      expect(samples.map((s) => s.split("<")[0])).toStrictEqual(["0", "10", "20"])
      expect(fake.state.calls).toStrictEqual(["0", "10", "20"])
    }))

  it.effect("reads the head before every sample when reuseHead is false", () =>
    Effect.gen(function*() {
      const fake = chain(100)
      yield* Stream.runCollect(sample(fake, { fromBlock: BigInt(0), toBlock: BigInt(20), reuseHead: false }))
      expect(fake.state.heads).toBe(3)
    }))

  it.effect("waits on poll for a sample above the confirmed head", () =>
    Effect.gen(function*() {
      const fake = chain(5)
      const fiber = yield* sample(fake, { fromBlock: BigInt(5), toBlock: BigInt(15) }).pipe(
        Stream.runCollect,
        Effect.forkChild
      )
      yield* TestClock.adjust(0)
      expect(fake.state.calls).toStrictEqual(["5"])
      fake.state.head = BigInt(15)
      yield* TestClock.adjust(Confirmations.DEFAULT_POLL_INTERVAL)
      expect(yield* Fiber.join(fiber)).toStrictEqual(["5<none", "15<5<none"])
    }))

  it.effect("retries a sample failing with a transient reason at the same block, with retry", () =>
    Effect.gen(function*() {
      const fake = chain(100, [unavailable])
      const stream = sample(fake, { fromBlock: BigInt(0), toBlock: BigInt(10), retry: Schedule.recurs(1) })
      expect(yield* Stream.runCollect(stream)).toStrictEqual(["0<none", "10<0<none"])
      expect(fake.state.calls).toStrictEqual(["0", "0", "10"])
    }))

  it.effect("fails on a non-transient failure with retry", () =>
    Effect.gen(function*() {
      const fake = chain(100, [rejected])
      const stream = sample(fake, { fromBlock: BigInt(0), retry: Schedule.recurs(3) })
      expect(yield* Effect.flip(Stream.runCollect(stream))).toBe(rejected)
      expect(fake.state.calls).toStrictEqual(["0"])
    }))
})

describe("Confirmations metrics", () => {
  class FakeSignerError extends Schema.TaggedError<FakeSignerError>()("FakeSignerError", {}) {}

  it.effect("recordOutcome counts a success, a reason tag and the tag of an error without a reason", () =>
    Effect.gen(function*() {
      const record = Confirmations.recordOutcome(Confirmations.signsMetric, "Fakenet")
      const lines = yield* Metrics.recorded(Effect.gen(function*() {
        expect(yield* record(Effect.succeed("signed"))).toBe("signed")
        yield* record(Effect.succeed("signed"))
        expect(yield* Effect.flip(record(Effect.fail(unavailable)))).toBe(unavailable)
        yield* Effect.flip(record(Effect.fail(new FakeSignerError())))
      }))
      expect(lines).toStrictEqual([
        "relayer_signs_total network=Fakenet outcome=FakeSignerError 1",
        "relayer_signs_total network=Fakenet outcome=Unavailable 1",
        "relayer_signs_total network=Fakenet outcome=success 2"
      ])
    }))

  it.effect("recordOutcome keeps the metrics and the networks apart, and does not count a defect", () =>
    Effect.gen(function*() {
      const lines = yield* Metrics.recorded(Effect.gen(function*() {
        yield* Confirmations.recordOutcome(Confirmations.signsMetric, "Fakenet")(Effect.void)
        yield* Confirmations.recordOutcome(Confirmations.broadcastsMetric, "Fakenet")(Effect.void)
        yield* Confirmations.recordOutcome(Confirmations.broadcastsMetric, "Othernet")(Effect.void)
        yield* Effect.exit(Confirmations.recordOutcome(Confirmations.broadcastsMetric, "Fakenet")(Effect.die("bug")))
      }))
      expect(lines).toStrictEqual([
        "relayer_broadcasts_total network=Fakenet outcome=success 1",
        "relayer_broadcasts_total network=Othernet outcome=success 1",
        "relayer_signs_total network=Fakenet outcome=success 1"
      ])
    }))

  it.effect("recordConfirmedBlock holds the last block read and nothing after a failure", () =>
    Effect.gen(function*() {
      const record = Confirmations.recordConfirmedBlock("Fakenet")
      expect(yield* Metrics.recorded(Effect.flip(record(Effect.fail(unavailable))))).toStrictEqual([])
      const lines = yield* Metrics.recorded(Effect.gen(function*() {
        expect(yield* record(Effect.succeed(BigInt(41)))).toBe(BigInt(41))
        yield* record(Effect.succeed(BigInt(42)))
        yield* Effect.flip(record(Effect.fail(unavailable)))
      }))
      expect(lines).toStrictEqual(["indexer_confirmed_block network=Fakenet 42"])
    }))
})
