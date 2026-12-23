import * as Submission from "@effect-blockchain/core/Submission"
import { describe, expect, it } from "@effect/vitest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const included = { _tag: "Included", block: BigInt(7) } as const
const confirmed = { _tag: "Confirmed", block: BigInt(5) } as const
const failed = { _tag: "Failed", block: BigInt(6), reason: "reverted" } as const

describe("Submission", () => {
  describe("observationOf", () => {
    it("names the attempt in a block, a confirmed one before a failed one before an included one", () => {
      expect(Submission.observationOf([
        { hash: "a", status: { _tag: "NotFound" } },
        { hash: "b", status: included },
        { hash: "c", status: failed },
        { hash: "d", status: confirmed }
      ])).toStrictEqual({ _tag: "Confirmed", hash: "d", block: BigInt(5) })
      expect(Submission.observationOf([
        { hash: "b", status: included },
        { hash: "c", status: failed }
      ])).toStrictEqual({ _tag: "Failed", hash: "c", block: BigInt(6), reason: "reverted" })
      expect(Submission.observationOf([
        { hash: "a", status: { _tag: "Pending" } },
        { hash: "b", status: included }
      ])).toStrictEqual({ _tag: "Included", hash: "b", block: BigInt(7) })
    })

    it("is Pending when the node knows an attempt and none is in a block", () => {
      expect(Submission.observationOf([
        { hash: "a", status: { _tag: "NotFound" } },
        { hash: "b", status: { _tag: "Pending" } },
        { hash: "c", status: { _tag: "Expired" } }
      ])).toStrictEqual({ _tag: "Pending" })
    })

    it("is Expired only when every attempt is", () => {
      expect(Submission.observationOf([
        { hash: "a", status: { _tag: "Expired" } },
        { hash: "b", status: { _tag: "Expired" } }
      ])).toStrictEqual({ _tag: "Expired" })
      expect(Submission.observationOf([
        { hash: "a", status: { _tag: "Expired" } },
        { hash: "b", status: { _tag: "NotFound" } }
      ])).toStrictEqual({ _tag: "NotFound" })
    })

    it("is NotFound without an attempt", () => {
      expect(Submission.observationOf([])).toStrictEqual({ _tag: "NotFound" })
    })
  })

  it("isFinal holds for Confirmed, Failed and SequenceTaken", () => {
    const observations: ReadonlyArray<Submission.Observation<string, string>> = [
      { _tag: "Pending" },
      { _tag: "NotFound" },
      { ...included, hash: "a" },
      { ...confirmed, hash: "a" },
      { ...failed, hash: "a" },
      { _tag: "Expired" },
      { _tag: "SequenceTaken", block: BigInt(9) }
    ]
    expect(observations.filter(Submission.isFinal).map((observation) => observation._tag)).toStrictEqual([
      "Confirmed",
      "Failed",
      "SequenceTaken"
    ])
  })

  it("landed picks the attempt an observation names", () => {
    const attempts = [{ hash: "a", signed: "1" }, { hash: "b", signed: "2" }]
    expect(Submission.landed({ ...included, hash: "b" }, attempts)).toStrictEqual(Option.some(attempts[1]))
    expect(Submission.landed({ ...failed, hash: "a" }, attempts)).toStrictEqual(Option.some(attempts[0]))
    expect(Submission.landed({ ...confirmed, hash: "c" }, attempts)).toStrictEqual(Option.none())
    expect(Submission.landed({ _tag: "SequenceTaken", block: BigInt(9) }, attempts)).toStrictEqual(Option.none())
    expect(Submission.landed({ _tag: "Pending" }, attempts)).toStrictEqual(Option.none())
  })

  it("the Observation schema survives a JSON round trip", () => {
    const codec = Schema.toCodecJson(Submission.Observation({ hash: Schema.String, reason: Schema.String }))
    const observations: ReadonlyArray<Submission.Observation<string, string>> = [
      { _tag: "Pending" },
      { ...failed, hash: "a" },
      // as stored before `usedBy`
      { _tag: "SequenceTaken", block: BigInt(9) },
      { _tag: "SequenceTaken", block: BigInt(9), usedBy: "z" }
    ]
    for (const observation of observations) {
      const json = JSON.parse(JSON.stringify(Schema.encodeSync(codec)(observation)))
      expect(Schema.decodeUnknownSync(codec)(json)).toStrictEqual(observation)
    }
  })

  describe("keepIncluded", () => {
    type Observation = Submission.Observation<string, string>
    const last: Observation = { _tag: "Included", hash: "a", block: BigInt(7) }
    const keep = (previous: Observation | undefined, next: Observation, left: boolean) => {
      let asked = 0
      return Effect.map(
        Submission.keepIncluded({
          last: previous,
          next,
          left: () =>
            Effect.sync(() => {
              asked += 1
              return left
            })
        }),
        (observation) => ({ observation, asked })
      )
    }

    it.effect("answers the last observation when it was Included and nothing proves the attempt left", () =>
      Effect.gen(function*() {
        for (const next of [{ _tag: "NotFound" }, { _tag: "Pending" }, { _tag: "Expired" }] as const) {
          expect(yield* keep(last, next, false)).toStrictEqual({ observation: last, asked: 1 })
          expect(yield* keep(last, next, true)).toStrictEqual({ observation: next, asked: 1 })
        }
      }))

    it.effect("answers the next observation, without asking, when it names a transaction or the last one was not Included", () =>
      Effect.gen(function*() {
        const named: ReadonlyArray<Observation> = [
          { _tag: "Included", hash: "a", block: BigInt(8) },
          { _tag: "Confirmed", hash: "b", block: BigInt(7) },
          { _tag: "Failed", hash: "a", block: BigInt(7), reason: "reverted" },
          { _tag: "SequenceTaken", block: BigInt(9), usedBy: "z" }
        ]
        for (const next of named) expect(yield* keep(last, next, false)).toStrictEqual({ observation: next, asked: 0 })
        for (const previous of [undefined, { _tag: "Pending" }, { _tag: "NotFound" }] as const) {
          expect(yield* keep(previous, { _tag: "NotFound" }, false)).toStrictEqual({
            observation: { _tag: "NotFound" },
            asked: 0
          })
        }
      }))
  })

  describe("sequenceBlock", () => {
    // the counter passes `sequence` in block `usedAt`, on a node that has the state of the blocks from `oldest` on
    const search = (
      usedAt: bigint,
      block: bigint,
      options: { readonly oldest?: bigint; readonly reads?: number } = {}
    ) => {
      const read: Array<bigint> = []
      return Effect.map(
        Submission.sequenceBlock({
          sequence: BigInt(5),
          block,
          reads: options.reads,
          counterAt: (at) =>
            Effect.sync(() => {
              read.push(at)
              if (options.oldest !== undefined && at < options.oldest) return undefined
              return at >= usedAt ? BigInt(6) : BigInt(5)
            })
        }),
        (found) => ({ found, read })
      )
    }

    it.effect("finds the block where the counter passed the sequence", () =>
      Effect.gen(function*() {
        expect(yield* search(BigInt(100), BigInt(100))).toStrictEqual({ found: BigInt(100), read: [BigInt(99)] })
        expect(yield* search(BigInt(98), BigInt(100))).toStrictEqual({
          found: BigInt(98),
          read: [BigInt(99), BigInt(97), BigInt(98)]
        })
        for (const usedAt of [0, 1, 2, 3, 500, 999, 12_345, 99_999, 100_000]) {
          const { found, read } = yield* search(BigInt(usedAt), BigInt(100_000))
          expect(found).toBe(BigInt(usedAt))
          // about 2 reads for each power of two of the distance
          expect(read.length).toBeLessThanOrEqual(2 * 17 + 1)
        }
      }))

    it.effect("reads no block below the first one", () =>
      Effect.gen(function*() {
        expect(yield* search(BigInt(0), BigInt(0))).toStrictEqual({ found: BigInt(0), read: [] })
        expect((yield* search(BigInt(0), BigInt(5))).read.every((block) => block >= BigInt(0))).toBe(true)
      }))

    it.effect("answers a block above the use when the counter is not answered below it", () =>
      Effect.gen(function*() {
        // the caller finds no transaction of the account in that block, and concludes nothing
        const { found, read } = yield* search(BigInt(10), BigInt(1_000), { oldest: BigInt(872) })
        expect(found).toBe(BigInt(872))
        expect(read.length).toBeLessThanOrEqual(16)
      }))

    it.effect("answers nothing once its reads are spent, 64 by default", () =>
      Effect.gen(function*() {
        expect(yield* search(BigInt(10), BigInt(100_000), { reads: 5 })).toMatchObject({ found: undefined })
        expect((yield* search(BigInt(10), BigInt(100_000), { reads: 5 })).read).toHaveLength(5)
        const far = yield* search(BigInt(10), BigInt(2) ** BigInt(80))
        expect(far.found).toBeUndefined()
        expect(far.read).toHaveLength(64)
      }))
  })

  describe("makePolicy", () => {
    it.effect("fills the defaults", () =>
      Effect.gen(function*() {
        expect(yield* Submission.makePolicy()).toStrictEqual({
          rebroadcastAfter: Duration.seconds(30),
          replaceAfter: Duration.minutes(2),
          feeMultiplier: 1.25,
          feeCap: undefined,
          maxAttempts: 5
        })
      }))

    it.effect("keeps the options given", () =>
      Effect.gen(function*() {
        const policy = yield* Submission.makePolicy({
          rebroadcastAfter: "5 seconds",
          replaceAfter: Duration.seconds(40),
          feeMultiplier: 2,
          feeCap: BigInt(1000),
          maxAttempts: 1
        })
        expect(policy).toStrictEqual({
          rebroadcastAfter: Duration.seconds(5),
          replaceAfter: Duration.seconds(40),
          feeMultiplier: 2,
          feeCap: BigInt(1000),
          maxAttempts: 1
        })
      }))

    it.effect("fails with a SchemaError listing each option out of its range", () =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(Submission.makePolicy({
          rebroadcastAfter: 0,
          replaceAfter: "-1 seconds",
          feeMultiplier: 0.9,
          feeCap: BigInt(0),
          maxAttempts: 0
        }))
        expect(error).toBeInstanceOf(Schema.SchemaError)
        for (const option of ["rebroadcastAfter", "replaceAfter", "feeMultiplier", "feeCap", "maxAttempts"]) {
          expect(error.message).toContain(`at ["${option}"]`)
        }
      }))
  })

  describe("bumpFee", () => {
    it.effect("multiplies the fee and rounds up", () =>
      Effect.gen(function*() {
        expect(yield* Submission.bumpFee(BigInt(100), { feeMultiplier: 1.25, feeCap: undefined })).toBe(BigInt(125))
        expect(yield* Submission.bumpFee(BigInt(101), { feeMultiplier: 1.1, feeCap: undefined })).toBe(BigInt(112))
      }))

    it.effect("raises the fee by at least 1", () =>
      Effect.gen(function*() {
        expect(yield* Submission.bumpFee(BigInt(0), { feeMultiplier: 2, feeCap: undefined })).toBe(BigInt(1))
        expect(yield* Submission.bumpFee(BigInt(100), { feeMultiplier: 1, feeCap: undefined })).toBe(BigInt(101))
      }))

    it.effect("fails with FeeCapReached above the cap, and reaches the cap itself", () =>
      Effect.gen(function*() {
        expect(yield* Submission.bumpFee(BigInt(100), { feeMultiplier: 1.25, feeCap: BigInt(125) })).toBe(BigInt(125))
        const error = yield* Effect.flip(Submission.bumpFee(BigInt(100), { feeMultiplier: 1.25, feeCap: BigInt(124) }))
        expect(error).toBeInstanceOf(Submission.Unreplaceable)
        expect(error.reason._tag).toBe("FeeCapReached")
      }))

    it.effect("fails with FeeCapReached for a multiplier that overflows in hundredths", () =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(Submission.bumpFee(BigInt(100), { feeMultiplier: 1e307, feeCap: BigInt(125) }))
        expect(error.reason._tag).toBe("FeeCapReached")
      }))
  })
})
