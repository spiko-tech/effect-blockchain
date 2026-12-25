// The worlds of the in-memory chain of `@effect-blockchain/core`, one per lane: `Counter` as on EVM and Starknet,
// `Lease` as on Stellar and `None` as on Solana. Each lane has a world whose blocks the story closes, and worlds whose
// chain closes its blocks by itself, as a public node does. The time of the workflow is the test clock.
import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import { hashing, settleOf } from "@effect-blockchain/workflow/test/utils/harness"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import * as Executions from "./Executions.ts"
import * as World from "./World.ts"

type Lane = Submission.Lane["_tag"]

// Who closes a block. `Manual`: the story. `EverySecond`: the chain, every second of the test clock, so a block comes
// while a step waits. `EveryMillisecond`: the chain, every millisecond of real time, so a block comes at any point of
// a step, and a thousand of them while the workflow sleeps a second of the test clock
type Blocks = "Manual" | "EverySecond" | "EveryMillisecond"

const SENDER = "alice"

// what `prepare` answers and the lowest fee a block takes, until a story raises it
const MARKET_FEE = BigInt(100)

// The blocks after the head that an attempt of a `Lease` or a `None` lane can enter: more than a story produces by
// hand, so an attempt expires only when a story lets the chain pass its validity
const VALIDITY = 10

// The same on a chain that closes a block every second: more seconds of the test clock than a story lets pass before
// its attempt reaches the node
const VALIDITY_EVERY_SECOND = 30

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

const open = (lane: Lane, blocks: Blocks) =>
  Effect.fnUntraced(function*(options: World.Options = {}) {
    const confirmations = options.confirmations ?? 0
    const chain = yield* SimulatedChain.make({
      lane,
      confirmations,
      validity: lane === "Counter" ? undefined : blocks === "Manual" ? VALIDITY : VALIDITY_EVERY_SECOND,
      minFee: MARKET_FEE
    })
    if (blocks === "EverySecond") {
      yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep("1 second"), chain.mine())))
    }
    if (blocks === "EveryMillisecond") {
      yield* Effect.acquireRelease(
        Effect.sync(() => setInterval(() => void Effect.runSync(chain.mine()), 1)),
        (interval) => Effect.sync(() => clearInterval(interval))
      )
    }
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
      payloadOf: (key, payload): SimulatedChain.SimulatedPayload => ({
        sender: SENDER,
        id: key,
        outcome: outcomes[payload]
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
      produceBlock: blocks === "Manual" ? Effect.asVoid(chain.mine()) : Effect.gen(function*() {
        const head = yield* chain.head
        yield* executions.until("the next block of the chain", Effect.map(chain.head, (next) => next > head))
      }),
      dropFromPool: ({ hash }) => chain.drop(hash),
      raiseMinimumFee: (percent) => chain.setMinFee(percentOf(MARKET_FEE, percent)),
      reorganise: chain.reorganise(1, { drop: true }),
      outbid: Effect.fnUntraced(function*(key, percent) {
        const attempts = executions.attempts(key)
        const last = attempts[attempts.length - 1]
        if (last === undefined) return yield* Effect.die(new Error(`no attempt was signed for ${key}`))
        const rival = yield* chain.submission.sign({
          payload: { sender: SENDER, id: `rival of ${key}`, outcome: "Success" },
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
        const end = last + BigInt(confirmations)
        if (blocks === "Manual") {
          while ((yield* chain.head) < end) yield* chain.mine({ only: [] })
          return
        }
        if (!executions.attempts(key).every(executions.isWithheld)) {
          return yield* Effect.die(new Error(`an attempt of ${key} is not withheld: a block could take it`))
        }
        yield* executions.until(`the end of the validity of ${key}`, Effect.map(chain.head, (head) => head >= end))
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

// the simulated chain is an object in the process of the test: `Executions.make` injects its broadcast failures
const NO_PROVIDER = "the simulated chain answers in the process of the test, with no JSON-RPC provider in front of it"
const IN_PROCESS = {
  ProviderFaults: NO_PROVIDER,
  StaleProvider: NO_PROVIDER,
  TwoEndpoints: NO_PROVIDER,
  PrepareReads: NO_PROVIDER,
  HeadInAnswers: NO_PROVIDER
}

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
    absent: { ...IN_PROCESS, Expiry: "an attempt of its Counter lane carries no expiry" }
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
      ...IN_PROCESS,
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
      ...IN_PROCESS,
      VisiblePool: "a node of its None lane does not show its pool",
      ReplaceByFee: "nothing ties two attempts together: `replace` signs only once every attempt expired",
      FillSequence: "a transaction carries no sequence, and the chain has no `fill`",
      ForeignTransaction: "a transaction carries no sequence that another one could use"
    }
  })
}

// a chain that closes its blocks by itself has every capability of its lane but `ManualBlocks`
const declarationOf = (lane: Lane, blocks: Blocks): ReturnType<typeof World.declare> => {
  const manual = declarations[lane]
  if (blocks === "Manual") return manual
  return {
    capabilities: new Set([...manual.capabilities].filter((capability) => capability !== "ManualBlocks")),
    absent: {
      ...manual.absent,
      ManualBlocks: blocks === "EverySecond"
        ? "the chain closes a block every second of the test clock"
        : "the chain closes a block every millisecond of real time"
    }
  }
}

const paces: Record<Blocks, string> = {
  Manual: "",
  EverySecond: " and a block every second",
  EveryMillisecond: " and a block every millisecond"
}

const nameOf = (lane: Lane, blocks: Blocks) => `the simulated chain with a ${lane} lane${paces[blocks]}`

export const layerOf = (lane: Lane, blocks: Blocks = "Manual"): Layer.Layer<World.World> =>
  Layer.succeed(
    World.World,
    World.World.of({ name: nameOf(lane, blocks), ...declarationOf(lane, blocks), open: open(lane, blocks) })
  )

export const definitionOf = (lane: Lane, blocks: Blocks = "Manual"): World.Definition => ({
  name: nameOf(lane, blocks),
  ...declarationOf(lane, blocks),
  live: false,
  layer: layerOf(lane, blocks)
})

// one world per lane, whose blocks the story closes
export const definitions: ReadonlyArray<World.Definition> = [
  definitionOf("Counter"),
  definitionOf("Lease"),
  definitionOf("None")
]

// The worlds whose chain closes its blocks by itself: they run the stories that do not require `ManualBlocks`. An
// attempt of a `Lease` or a `None` lane expires after a number of blocks, which real time would pass before the test
// clock lets a retry through: only the `Counter` lane, whose attempts do not expire, has a block every millisecond
export const selfMining: ReadonlyArray<World.Definition> = [
  definitionOf("Counter", "EverySecond"),
  definitionOf("Lease", "EverySecond"),
  definitionOf("None", "EverySecond"),
  definitionOf("Counter", "EveryMillisecond")
]
