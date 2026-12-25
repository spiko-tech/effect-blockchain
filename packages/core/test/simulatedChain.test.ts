import * as Submission from "@effect-blockchain/core/Submission"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SimulatedChain from "./utils/simulatedChain.ts"

const payload: SimulatedChain.SimulatedPayload = { sender: "alice", id: "transfer-1", outcome: "Success" }

// the first attempt of `payload`, signed at the floor of its lane and broadcast
const start = Effect.fnUntraced(function*(
  chain: SimulatedChain.SimulatedChain,
  from: SimulatedChain.SimulatedPayload = payload
) {
  const { submission } = chain
  const prepared = yield* submission.prepare(from)
  const lane = submission.lane(from)
  const sequence = lane._tag === "None" ? undefined : yield* lane.floor
  const attempt = yield* submission.sign({ payload: from, prepared, sequence, previous: [] })
  yield* submission.broadcast(attempt)
  return { prepared, sequence, attempt }
})

const reasonOf = <A>(effect: Effect.Effect<A, SimulatedChain.SimulatedChainError>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason)

describe("simulatedChain", () => {
  it.effect("confirms an attempt once its block is confirmed", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter", confirmations: 2 })
      const { attempt, sequence } = yield* start(chain)
      const observe = chain.submission.observe({ payload, attempts: [attempt], sequence })
      expect(sequence).toBe(BigInt(0))
      expect(yield* observe).toStrictEqual({ _tag: "Pending" })
      expect(yield* chain.mine()).toBe(BigInt(1))
      expect(yield* observe).toStrictEqual({ _tag: "Included", hash: attempt.hash, block: BigInt(1) })
      yield* chain.mine()
      expect(yield* observe).toStrictEqual({ _tag: "Included", hash: attempt.hash, block: BigInt(1) })
      yield* chain.mine()
      expect(yield* observe).toStrictEqual({ _tag: "Confirmed", hash: attempt.hash, block: BigInt(1) })
    }))

  it.effect("fails prepare for a payload that reverts, before any sequence is taken", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      expect(yield* reasonOf(chain.submission.prepare({ ...payload, outcome: "Reverts" }))).toBe("SimulationFailed")
    }))

  it.effect("fails an attempt in its block with a reason", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const failing = { ...payload, outcome: "FailsInBlock" } as const
      const { attempt, sequence } = yield* start(chain, failing)
      yield* chain.mine()
      expect(yield* chain.submission.observe({ payload: failing, attempts: [attempt], sequence })).toStrictEqual({
        _tag: "Failed",
        hash: attempt.hash,
        block: BigInt(1),
        reason: "reverted"
      })
    }))

  it.effect("counts the mempool in the floor of a Counter lane, and not in the one of a Lease lane", () =>
    Effect.gen(function*() {
      const counter = yield* SimulatedChain.make({ lane: "Counter" })
      yield* start(counter)
      const next = yield* start(counter, { ...payload, id: "transfer-2" })
      expect(next.sequence).toBe(BigInt(1))
      expect(counter.submission.lane(payload)).toMatchObject({ _tag: "Counter", key: "simulated:alice" })

      const lease = yield* SimulatedChain.make({ lane: "Lease" })
      yield* start(lease)
      const lane = lease.submission.lane(payload)
      expect(lane).toMatchObject({ _tag: "Lease", key: "simulated:alice" })
      expect(lane._tag === "Lease" ? yield* lane.floor : undefined).toBe(BigInt(0))
      // one transaction in flight per account: the node refuses a sequence ahead of the next one
      const ahead = yield* lease.submission.sign({
        payload: { ...payload, id: "transfer-2" },
        prepared: { fee: BigInt(100) },
        sequence: BigInt(1),
        previous: []
      })
      expect(yield* reasonOf(lease.submission.broadcast(ahead))).toBe("InvalidNonce")

      const none = yield* SimulatedChain.make({ lane: "None" })
      expect(none.submission.lane(payload)).toStrictEqual({ _tag: "None" })
    }))

  it.effect("broadcast is idempotent, in the mempool and in a block", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const { attempt } = yield* start(chain)
      yield* chain.submission.broadcast(attempt)
      expect(yield* chain.mempool).toStrictEqual([attempt.hash])
      yield* chain.mine()
      yield* chain.submission.broadcast(attempt)
      expect(yield* chain.mempool).toStrictEqual([])
    }))

  it.effect("a transaction dropped from the mempool is NotFound until it is broadcast again", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const { attempt, sequence } = yield* start(chain)
      const observe = chain.submission.observe({ payload, attempts: [attempt], sequence })
      yield* chain.drop(attempt.hash)
      expect(yield* observe).toStrictEqual({ _tag: "NotFound" })
      yield* chain.mine()
      expect(yield* observe).toStrictEqual({ _tag: "NotFound" })
      yield* chain.submission.broadcast(attempt)
      expect(yield* observe).toStrictEqual({ _tag: "Pending" })
      yield* chain.mine()
      expect(yield* observe).toStrictEqual({ _tag: "Confirmed", hash: attempt.hash, block: BigInt(2) })
    }))

  it.effect("a transaction stuck on a low fee lands through its replacement", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const policy = yield* Submission.makePolicy({ feeMultiplier: 1.5 })
      const { attempt, prepared, sequence } = yield* start(chain)
      yield* chain.setMinFee(BigInt(140))
      yield* chain.mine()
      expect(yield* chain.submission.observe({ payload, attempts: [attempt], sequence })).toStrictEqual({
        _tag: "Pending"
      })
      const replacement = yield* chain.submission.replace({ payload, prepared, attempts: [attempt], policy })
      expect(replacement).toMatchObject({ sequence, fee: BigInt(150) })
      yield* chain.submission.broadcast(replacement)
      // the node replaced the first attempt
      expect(yield* chain.mempool).toStrictEqual([replacement.hash])
      yield* chain.mine()
      expect(yield* chain.submission.observe({ payload, attempts: [attempt, replacement], sequence })).toStrictEqual({
        _tag: "Confirmed",
        hash: replacement.hash,
        block: BigInt(2)
      })
    }))

  it.effect("refuses a replacement that raises the fee by less than 10%", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const { attempt, prepared } = yield* start(chain)
      const replacement = yield* chain.submission.replace({
        payload,
        prepared,
        attempts: [attempt],
        policy: yield* Submission.makePolicy({ feeMultiplier: 1.05 })
      })
      expect(yield* reasonOf(chain.submission.broadcast(replacement))).toBe("ReplacementUnderpriced")
      expect(yield* chain.mempool).toStrictEqual([attempt.hash])
    }))

  it.effect("replace fails with FeeCapReached above the cap of the policy", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const { attempt, prepared } = yield* start(chain)
      const error = yield* Effect.flip(chain.submission.replace({
        payload,
        prepared,
        attempts: [attempt],
        policy: yield* Submission.makePolicy({ feeCap: BigInt(120) })
      }))
      expect(error).toBeInstanceOf(Submission.Unreplaceable)
      expect(error).toHaveProperty("reason._tag", "FeeCapReached")
    }))

  it.effect("names the older attempt when it is mined after its replacement", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const { attempt, prepared, sequence } = yield* start(chain)
      const replacement = yield* chain.submission.replace({
        payload,
        prepared,
        attempts: [attempt],
        policy: yield* Submission.makePolicy()
      })
      yield* chain.submission.broadcast(replacement)
      const attempts = [attempt, replacement] as const
      expect(yield* chain.submission.observe({ payload, attempts, sequence })).toStrictEqual({ _tag: "Pending" })
      // a block producer still held the first attempt
      yield* chain.mine({ only: [attempt.hash] })
      const observation = yield* chain.submission.observe({ payload, attempts, sequence })
      expect(observation).toStrictEqual({ _tag: "Confirmed", hash: attempt.hash, block: BigInt(1) })
      expect(Submission.landed(observation, attempts)).toStrictEqual(Option.some(attempt))
      // the replacement can no longer land
      expect(yield* chain.mempool).toStrictEqual([])
      expect(yield* reasonOf(chain.submission.broadcast(replacement))).toBe("InvalidNonce")
    }))

  it.effect("a reorganisation that removes an included transaction makes it NotFound again", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter", confirmations: 2 })
      const { attempt, sequence } = yield* start(chain)
      const observe = chain.submission.observe({ payload, attempts: [attempt], sequence })
      yield* chain.mine()
      expect(yield* observe).toStrictEqual({ _tag: "Included", hash: attempt.hash, block: BigInt(1) })
      yield* chain.reorganise(1, { drop: true })
      expect(yield* chain.head).toBe(BigInt(0))
      expect(yield* observe).toStrictEqual({ _tag: "NotFound" })
      yield* chain.submission.broadcast(attempt)
      yield* chain.mine()
      yield* chain.mine()
      yield* chain.mine()
      expect(yield* observe).toStrictEqual({ _tag: "Confirmed", hash: attempt.hash, block: BigInt(1) })
    }))

  it.effect("a reorganisation returns the transactions of its blocks to the mempool", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter", confirmations: 2 })
      const { attempt, sequence } = yield* start(chain)
      yield* chain.mine()
      yield* chain.mine()
      yield* chain.reorganise(2)
      expect(yield* chain.mempool).toStrictEqual([attempt.hash])
      expect(yield* chain.submission.observe({ payload, attempts: [attempt], sequence })).toStrictEqual({
        _tag: "Pending"
      })
    }))

  it.effect("without a sequence, an attempt is replaced only once it has expired", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "None", validity: 2, confirmations: 1 })
      const policy = yield* Submission.makePolicy()
      const { attempt, prepared, sequence } = yield* start(chain)
      const observe = chain.submission.observe({ payload, attempts: [attempt], sequence })
      expect(sequence).toBeUndefined()
      expect(attempt.validUntil).toBe(BigInt(2))
      // the node does not show its mempool
      expect(yield* observe).toStrictEqual({ _tag: "NotFound" })
      const early = yield* Effect.flip(chain.submission.replace({ payload, prepared, attempts: [attempt], policy }))
      expect(early).toHaveProperty("reason._tag", "NotReplaceableYet")
      yield* chain.mine({ only: [] })
      yield* chain.mine({ only: [] })
      // block 2 could still hold the attempt until it is confirmed
      expect(yield* observe).toStrictEqual({ _tag: "NotFound" })
      yield* chain.mine({ only: [] })
      expect(yield* observe).toStrictEqual({ _tag: "Expired" })
      expect(yield* reasonOf(chain.submission.broadcast(attempt))).toBe("Expired")

      const replacement = yield* chain.submission.replace({ payload, prepared, attempts: [attempt], policy })
      expect(replacement).toMatchObject({ fee: BigInt(125), validUntil: BigInt(5) })
      const resigned = yield* chain.submission.sign({ payload, prepared, sequence, previous: [attempt] })
      expect(resigned).toMatchObject({ fee: BigInt(100), validUntil: BigInt(5) })
      expect(resigned.hash).not.toBe(attempt.hash)
      yield* chain.submission.broadcast(resigned)
      yield* chain.mine()
      yield* chain.mine()
      expect(yield* chain.submission.observe({ payload, attempts: [attempt, resigned], sequence })).toStrictEqual({
        _tag: "Confirmed",
        hash: resigned.hash,
        block: BigInt(4)
      })
    }))

  it.effect("on a Lease lane, a replacement keeps the expiry and an expired sequence is signed again", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Lease", validity: 2 })
      const { attempt, prepared, sequence } = yield* start(chain)
      yield* chain.mine({ only: [] })
      const bumped = yield* chain.submission.replace({
        payload,
        prepared,
        attempts: [attempt],
        policy: yield* Submission.makePolicy()
      })
      expect(bumped).toMatchObject({ sequence, fee: BigInt(125), validUntil: attempt.validUntil })
      yield* chain.mine({ only: [] })
      const attempts = [attempt, bumped] as const
      expect(yield* chain.submission.observe({ payload, attempts, sequence })).toStrictEqual({ _tag: "Expired" })
      // a replacement of expired attempts gets a new expiry
      const policy = yield* Submission.makePolicy()
      const replaced = yield* chain.submission.replace({ payload, prepared, attempts, policy })
      expect(replaced).toMatchObject({ sequence, validUntil: BigInt(4) })
      // the sequence is still the next one of the account
      const resigned = yield* chain.submission.sign({ payload, prepared, sequence, previous: attempts })
      expect(resigned).toMatchObject({ sequence, validUntil: BigInt(4) })
      yield* chain.submission.broadcast(resigned)
      yield* chain.mine()
      expect(yield* chain.submission.observe({ payload, attempts: [...attempts, resigned], sequence })).toStrictEqual({
        _tag: "Confirmed",
        hash: resigned.hash,
        block: BigInt(3)
      })
    }))

  it.effect("answers SequenceTaken once a foreign transaction used the sequence in a confirmed block", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter", confirmations: 1 })
      const { attempt, sequence } = yield* start(chain)
      const observe = chain.submission.observe({ payload, attempts: [attempt], sequence })
      const foreign = yield* chain.mineForeign("alice")
      expect(foreign).not.toBe(attempt.hash)
      // the node dropped the attempt, and the block of the foreign transaction can still be reorganised
      expect(yield* chain.mempool).toStrictEqual([])
      expect(yield* observe).toStrictEqual({ _tag: "NotFound" })
      yield* chain.mine()
      const observation = yield* observe
      expect(observation).toStrictEqual({ _tag: "SequenceTaken", block: BigInt(1) })
      expect(Submission.isFinal(observation)).toBe(true)
      expect(yield* reasonOf(chain.submission.broadcast(attempt))).toBe("InvalidNonce")
    }))

  it.effect("a foreign transaction of another account takes no sequence of the sender", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const { attempt, sequence } = yield* start(chain)
      yield* chain.mineForeign("bob")
      expect(yield* chain.submission.observe({ payload, attempts: [attempt], sequence })).toStrictEqual({
        _tag: "Pending"
      })
    }))

  it.effect("a broadcast can fail after the node took the transaction, or before", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const { submission } = chain
      const prepared = yield* submission.prepare(payload)
      const attempt = yield* submission.sign({ payload, prepared, sequence: BigInt(0), previous: [] })
      const observe = submission.observe({ payload, attempts: [attempt], sequence: BigInt(0) })

      yield* chain.failNextBroadcast({ accepted: false })
      expect(yield* reasonOf(submission.broadcast(attempt))).toBe("Unavailable")
      expect(yield* observe).toStrictEqual({ _tag: "NotFound" })

      yield* chain.failNextBroadcast({ accepted: true })
      expect(yield* reasonOf(submission.broadcast(attempt))).toBe("Unavailable")
      expect(yield* observe).toStrictEqual({ _tag: "Pending" })
      // the same bytes again
      yield* submission.broadcast(attempt)
      yield* chain.mine()
      expect(yield* observe).toStrictEqual({ _tag: "Confirmed", hash: attempt.hash, block: BigInt(1) })
    }))

  it.effect("fill uses an allocated sequence, replacing the attempts already sent", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Counter" })
      const { fill } = chain.submission
      if (fill === undefined) return expect.unreachable("a Counter lane has a fill")
      // the submission is abandoned with one attempt in the mempool, at the sequence 0
      const { attempt } = yield* start(chain)
      const prepared = yield* chain.submission.prepare(payload)
      const policy = yield* Submission.makePolicy({ feeMultiplier: 1 })
      // a multiplier under the node's minimum still replaces the attempt
      const filler = yield* fill({ payload, prepared, sequence: BigInt(0), attempts: [attempt], policy })
      expect(filler).toMatchObject({ sequence: BigInt(0), fee: BigInt(110) })
      const capped = yield* Effect.flip(
        fill({
          payload,
          prepared,
          sequence: BigInt(0),
          attempts: [attempt],
          policy: { ...policy, feeCap: BigInt(109) }
        })
      )
      expect(capped).toBeInstanceOf(Submission.Unreplaceable)
      yield* chain.submission.broadcast(filler)
      yield* chain.mine()
      expect(yield* chain.submission.observe({ payload, attempts: [attempt, filler], sequence: BigInt(0) }))
        .toStrictEqual({ _tag: "Confirmed", hash: filler.hash, block: BigInt(1) })

      // a sequence allocated and never signed
      const empty = yield* fill({
        payload: { ...payload, id: "transfer-2" },
        prepared,
        sequence: BigInt(1),
        attempts: [],
        policy
      })
      expect(empty).toMatchObject({ sequence: BigInt(1), fee: BigInt(100) })

      expect((yield* SimulatedChain.make({ lane: "Lease" })).submission.fill).toBeUndefined()
      expect((yield* SimulatedChain.make({ lane: "None" })).submission.fill).toBeUndefined()
    }))

  it.effect("its schemas encode what a caller stores to JSON", () =>
    Effect.gen(function*() {
      const chain = yield* SimulatedChain.make({ lane: "Lease", validity: 5 })
      const { schemas } = chain.submission
      const { attempt, prepared } = yield* start(chain)
      const roundTrip = <A>(schema: Schema.Codec<A, unknown>, value: A) => {
        const codec = Schema.toCodecJson(schema)
        return Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(value))))
      }
      expect(roundTrip(schemas.payload, payload)).toStrictEqual(payload)
      expect(roundTrip(schemas.prepared, prepared)).toStrictEqual(prepared)
      expect(roundTrip(schemas.attempt, attempt)).toStrictEqual(attempt)
      const observation = { _tag: "Included", hash: attempt.hash, block: BigInt(1) } as const
      expect(roundTrip(schemas.observation, observation)).toStrictEqual(observation)
      expect(roundTrip(schemas.hash, attempt.hash)).toBe(attempt.hash)
      expect(roundTrip(schemas.reason, "reverted")).toBe("reverted")
      const error = roundTrip(schemas.error, new SimulatedChain.SimulatedChainError({ reason: "Unavailable" }))
      expect(error).toBeInstanceOf(SimulatedChain.SimulatedChainError)
      expect(error.reason).toBe("Unavailable")
    }))
})
