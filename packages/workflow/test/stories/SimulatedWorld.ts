// The world of the in-memory chain of `@effect-blockchain/core`: a `Counter` lane, as on EVM and Starknet, whose time
// is the test clock.
import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import { hashing, settleOf } from "@effect-blockchain/workflow/test/utils/harness"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import * as Executions from "./Executions.ts"
import * as World from "./World.ts"

const SENDER = "alice"

// what `prepare` answers and the lowest fee a block takes, until a story raises it
const MARKET_FEE = BigInt(100)

const percentOf = (fee: bigint, percent: number) => fee * BigInt(Math.round(percent)) / BigInt(100)

// Lets the test clock pass, a second at a time, until `condition` holds. The executions run in fibers of the engine:
// each read waits for them to sleep on the test clock or to be done
const until = (spans: () => number) => {
  const settle = settleOf(spans)
  return Effect.fnUntraced(function*(what: string, condition: Effect.Effect<boolean>) {
    for (let elapsed = 0; elapsed < 600; elapsed++) {
      yield* settle
      if (yield* condition) return
      yield* TestClock.adjust("1 second")
    }
    return yield* Effect.die(new Error(`${what} did not come within 10 minutes of the test clock`))
  })
}

const open = Effect.fnUntraced(function*(options: World.Options = {}) {
  const chain = yield* SimulatedChain.make({
    lane: "Counter",
    confirmations: options.confirmations,
    minFee: MARKET_FEE
  })
  const { feeCapPercent, ...policy } = options.policy ?? {}
  const executions = yield* Executions.make({
    name: "Simulated",
    submission: chain.submission,
    policy: yield* Effect.orDie(Submission.makePolicy({
      rebroadcastAfter: "1 hour",
      replaceAfter: "1 hour",
      ...policy,
      feeCap: feeCapPercent === undefined ? undefined : percentOf(MARKET_FEE, feeCapPercent)
    })),
    intentOf: (key): SimulatedChain.SimulatedIntent => ({ sender: SENDER, id: key, outcome: "Success" }),
    attemptOf: ({ fee, hash, sequence }) => ({ hash, sequence, fee }),
    answerOf: ({ reason }) =>
      reason === "ReplacementUnderpriced" ? reason : reason === "InvalidNonce" ? "InvalidSequence" : "Refused",
    layer: hashing,
    until
  })
  return {
    ...executions,
    // the chain closes a block only when asked
    holdBlocks: Effect.void,
    produceBlock: Effect.asVoid(chain.mine()),
    dropFromPool: ({ hash }) => chain.drop(hash),
    raiseMinimumFee: (percent) => chain.setMinFee(percentOf(MARKET_FEE, percent)),
    reorganise: chain.reorganise(1, { drop: true }),
    outbid: Effect.fnUntraced(function*(key, percent) {
      const attempts = executions.attempts(key)
      const last = attempts[attempts.length - 1]
      if (last === undefined) return yield* Effect.die(new Error(`no attempt was signed for ${key}`))
      const rival = yield* chain.submission.sign({
        intent: { sender: SENDER, id: `rival of ${key}`, outcome: "Success" },
        prepared: { fee: percentOf(last.fee, percent) },
        sequence: last.sequence,
        previous: []
      }).pipe(Effect.orDie)
      yield* Effect.orDie(chain.submission.broadcast(rival))
      return rival.hash
    })
  } satisfies World.Session
})

const capabilities: ReadonlySet<World.Capability> = new Set(World.capabilities)

export const layer: Layer.Layer<World.World> = Layer.succeed(
  World.World,
  World.World.of({ name: "the simulated chain", capabilities, absent: {}, open })
)

export const definition: World.Definition = {
  name: "the simulated chain",
  capabilities,
  absent: {},
  live: false,
  layer
}
