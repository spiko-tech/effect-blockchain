// The worlds of the in-memory chain of `@effect-blockchain/core`, one per lane: `Counter` as on EVM and Starknet,
// `Lease` as on Stellar and `None` as on Solana. Their time is the test clock.
import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import { hashing, settleOf } from "@effect-blockchain/workflow/test/utils/harness"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import * as Executions from "./Executions.ts"
import * as World from "./World.ts"

type Lane = Submission.Lane["_tag"]

const SENDER = "alice"

// what `prepare` answers and the lowest fee a block takes, until a story raises it
const MARKET_FEE = BigInt(100)

// The blocks after the head that an attempt of a `Lease` or a `None` lane can enter: more than a story produces by
// hand, so an attempt expires only when a story lets the chain pass its validity
const VALIDITY = 10

const percentOf = (fee: bigint, percent: number) => fee * BigInt(Math.round(percent)) / BigInt(100)

const outcomes = { Succeeds: "Success", FailsInBlock: "FailsInBlock", FailsAtPrepare: "Reverts" } as const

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

const open = (lane: Lane) =>
  Effect.fnUntraced(function*(options: World.Options = {}) {
    const confirmations = options.confirmations ?? 0
    const chain = yield* SimulatedChain.make({
      lane,
      confirmations,
      validity: lane === "Counter" ? undefined : VALIDITY,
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
      // the chain has no error of its own that ends a broadcast: this world decides that `SimulationFailed` does
      isFinal: (error, step) => step === "prepare" || (step === "broadcast" && error.reason === "SimulationFailed"),
      intentOf: (key, intent): SimulatedChain.SimulatedIntent => ({
        sender: SENDER,
        id: key,
        outcome: outcomes[intent]
      }),
      attemptOf: ({ fee, hash, sequence }) => ({ hash, sequence, fee }),
      answerOf: ({ reason }) =>
        reason === "ReplacementUnderpriced" ? reason : reason === "InvalidNonce" ? "InvalidSequence" : "Refused",
      refusals: {
        retryable: new SimulatedChain.SimulatedChainError({ reason: "Unavailable" }),
        final: new SimulatedChain.SimulatedChainError({ reason: "SimulationFailed" })
      },
      layer: hashing,
      until
    })
    return {
      ...executions,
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
      }),
      // empty blocks, until the last block that could hold an attempt of the key is confirmed
      passValidity: Effect.fnUntraced(function*(key) {
        const bounds = executions.attempts(key).map((attempt) => executions.raw(attempt).validUntil)
        const last = bounds.reduce<bigint>(
          (highest, bound) => bound !== undefined && bound > highest ? bound : highest,
          BigInt(0)
        )
        if (bounds.length === 0 || bounds.includes(undefined)) {
          return yield* Effect.die(new Error(`an attempt of ${key} carries no expiry`))
        }
        while ((yield* chain.head) < last + BigInt(confirmations)) yield* chain.mine({ only: [] })
      }),
      useSequence: Effect.fnUntraced(function*(key) {
        const [first] = executions.attempts(key)
        const next = yield* executions.nextSequence
        if (first === undefined || first.sequence !== next) {
          return yield* Effect.die(new Error(`the sequence of ${key} is not the next one of the account`))
        }
        yield* chain.mineForeign(SENDER)
      })
    } satisfies World.Session
  })

const declarations: Record<Lane, ReturnType<typeof World.declare>> = {
  Counter: World.declare({
    lane: "Counter",
    present: [
      "ManualBlocks",
      "VisiblePool",
      "ReplaceByFee",
      "FillSequence",
      "DropFromPool",
      "RaiseMinimumFee",
      "Reorganise",
      "WithholdBroadcast",
      "RefuseBroadcast",
      "RefuseBroadcastForGood",
      "FailInBlock",
      "FailAtPrepare",
      "ForeignTransaction"
    ],
    absent: { Expiry: "an attempt of its Counter lane carries no expiry" }
  }),
  Lease: World.declare({
    lane: "Lease",
    present: [
      "ManualBlocks",
      "ReplaceByFee",
      "DropFromPool",
      "RaiseMinimumFee",
      "Reorganise",
      "Expiry",
      "WithholdBroadcast",
      "RefuseBroadcast",
      "RefuseBroadcastForGood",
      "FailInBlock",
      "FailAtPrepare",
      "ForeignTransaction"
    ],
    absent: {
      VisiblePool: "a node of its Lease lane does not show its pool",
      FillSequence: "a Lease lane leaves no sequence unused, and the chain has no `fill`"
    }
  }),
  None: World.declare({
    lane: "None",
    present: [
      "ManualBlocks",
      "DropFromPool",
      "RaiseMinimumFee",
      "Reorganise",
      "Expiry",
      "WithholdBroadcast",
      "RefuseBroadcast",
      "RefuseBroadcastForGood",
      "FailInBlock",
      "FailAtPrepare"
    ],
    absent: {
      VisiblePool: "a node of its None lane does not show its pool",
      ReplaceByFee: "nothing ties two attempts together: `replace` signs only once every attempt expired",
      FillSequence: "a transaction carries no sequence, and the chain has no `fill`",
      ForeignTransaction: "a transaction carries no sequence that another one could use"
    }
  })
}

const nameOf = (lane: Lane) => `the simulated chain with a ${lane} lane`

export const layerOf = (lane: Lane): Layer.Layer<World.World> =>
  Layer.succeed(World.World, World.World.of({ name: nameOf(lane), ...declarations[lane], open: open(lane) }))

export const definitionOf = (lane: Lane): World.Definition => ({
  name: nameOf(lane),
  ...declarations[lane],
  live: false,
  layer: layerOf(lane)
})

// one world per lane
export const definitions: ReadonlyArray<World.Definition> = [
  definitionOf("Counter"),
  definitionOf("Lease"),
  definitionOf("None")
]
