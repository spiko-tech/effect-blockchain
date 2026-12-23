// The stories of a runner killed at a named point: one story per activity of an execution and per side of its
// durable record. Each ends the same way: a new runner ends the execution, the chain holds one transaction at its
// sequence, and the hooks have one final event.
import * as Effect from "effect/Effect"
import type * as Shared from "../World.ts"
import * as Story from "./Story.ts"
import * as Wire from "./Wire.ts"
import type * as World from "./World.ts"

const sides = ["BeforeRecord", "AfterRecord"] as const

const key = "payment-1"

// the events delivered a second time, as `Signed/2`: the one of a hook that ran and whose record the kill prevented
const again = ({ activity, side }: World.KillAt) =>
  activity.startsWith("hook:") && side === "BeforeRecord" ? [activity.slice(5)] : []

const name = (ends: string, at: World.KillAt) => `${ends} when the runner is killed ${Wire.describeKillPoint(at)}`

// a node whose pool the story reads, and that closes a block when the story asks
const held: ReadonlyArray<Shared.Capability> = ["Sequences", "ManualBlocks", "VisiblePool"]

// The activities of a submission that lands, in order. `sent`: the node holds the transaction when the activity
// ends. `afterBlock`: the activity runs once a block holds the transaction
const landing = [
  { activity: "prepare", sent: [0, 0], afterBlock: false },
  { activity: "hook:Prepared/1", sent: [0, 0], afterBlock: false },
  { activity: "sequence", sent: [0, 0], afterBlock: false },
  { activity: "sign/1", sent: [0, 0], afterBlock: false },
  { activity: "hook:Signed/1", sent: [0, 0], afterBlock: false },
  { activity: "cancel-check/1", sent: [0, 0], afterBlock: false },
  // the double-send window: the node took the transaction and the journal does not know
  { activity: "broadcast/1", sent: [1, 1], afterBlock: false },
  { activity: "hook:Broadcast/1", sent: [1, 1], afterBlock: false },
  // reads `Pending`
  { activity: "observe/1", sent: [1, 1], afterBlock: false },
  // reads `Confirmed`
  { activity: "observe/2", sent: [0, 0], afterBlock: true },
  { activity: "release", sent: [0, 0], afterBlock: true },
  { activity: "hook:Confirmed/1", sent: [0, 0], afterBlock: true }
] as const

export const confirmation: ReadonlyArray<Story.Story> = landing.flatMap(({ activity, afterBlock, sent }) =>
  sides.map((side) => {
    const at = { key, activity, side }
    return Story.story(
      name("ends with one transaction on the chain", at),
      { requires: held },
      Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aRunnerThatIsKilled(at)
        yield* when.aTransactionIsSubmitted(key)
        if (afterBlock) {
          yield* then.itIsSentToTheNode(key)
          yield* when.theRunnerStored(key, "observe/1")
          yield* when.aBlockIsProduced()
        }
        yield* when.theRunnerIsKilled(at)
        yield* then.theNodeHoldsTransactionsOf(key, sent[sides.indexOf(side)] ?? 0)
        yield* when.aNewRunnerStarts()
        if (!afterBlock) {
          yield* then.itIsSentToTheNode(key)
          yield* when.aBlockIsProduced()
        }
        yield* then.theOriginalIsMinedOnce(key)
        yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Broadcast", "Confirmed"], again(at))
        yield* then.nothingIsLeftBehind()
      })
    )
  })
)

// the activities of a bump, in order
const replacing = ["replace/1", "hook:Signed/2", "broadcast/2", "hook:Replaced/1"] as const

export const replacement: ReadonlyArray<Story.Story> = replacing.flatMap((activity) =>
  sides.map((side) => {
    const at = { key, activity, side }
    return Story.story(
      name("ends with one replacement on the chain", at),
      { requires: [...held, "ReplaceByFee"] },
      Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aRunnerThatIsKilled(at)
        yield* given.aTransactionSentToTheNode(key)
        yield* when.theFeeIsBumped(key)
        yield* when.theRunnerIsKilled(at)
        yield* then.theNodeHoldsTransactionsOf(key, 1)
        yield* when.aNewRunnerStarts()
        yield* then.theReplacementIsSentToTheNode(key)
        yield* when.aBlockIsProduced()
        yield* then.theReplacementIsMinedOnce(key)
        yield* then.theHooksWereTold(
          key,
          ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"],
          again(at)
        )
        yield* then.nothingIsLeftBehind()
      })
    )
  })
)

// The activities of a cancel while the attempt is in flight, in order. `afterBlock`: the activity runs once a block
// holds the filler
const filling = [
  { activity: "fill/1", afterBlock: false },
  { activity: "hook:Signed/2", afterBlock: false },
  { activity: "broadcast-fill", afterBlock: false },
  { activity: "release", afterBlock: true },
  { activity: "hook:Cancelled/1", afterBlock: true }
] as const

export const fill: ReadonlyArray<Story.Story> = filling.flatMap(({ activity, afterBlock }) =>
  sides.map((side) => {
    const at = { key, activity, side }
    return Story.story(
      name("ends with one filler at the sequence of a cancelled transaction", at),
      { requires: [...held, "CounterLane", "FillSequence"] },
      Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aRunnerThatIsKilled(at)
        yield* given.aTransactionSentToTheNode(key)
        yield* when.theExecutionIsCancelled(key)
        if (afterBlock) {
          yield* then.theFillerIsSentToTheNode(key)
          yield* when.aBlockIsProduced()
        }
        yield* when.theRunnerIsKilled(at)
        yield* then.theNodeHoldsTransactionsOf(key, afterBlock ? 0 : 1)
        yield* when.aNewRunnerStarts()
        if (!afterBlock) {
          yield* then.theFillerIsSentToTheNode(key)
          yield* when.aBlockIsProduced()
        }
        yield* then.theFillerIsMinedInItsPlace(key)
        yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Broadcast", "Signed", "Cancelled"], again(at))
        yield* then.nothingIsLeftBehind()
      })
    )
  })
)

// The activities that end a submission cancelled before its first broadcast, in order. On a `Lease` lane the cancel
// ends the wait for the account instead, before any attempt is signed: `lease.ts` tells that end
const abandoning = ["cancel-check/1", "abandon/1", "hook:Cancelled/1"] as const

export const cancellation: ReadonlyArray<Story.Story> = abandoning.flatMap((activity) =>
  sides.map((side) => {
    const at = { key, activity, side }
    return Story.story(
      name("gives the sequence of a transaction cancelled before its broadcast back", at),
      { requires: ["CounterLane"] },
      Effect.gen(function*() {
        const { then, when } = yield* Story.make()
        // both are stored while no runner is alive
        yield* when.theExecutionIsCancelled(key)
        yield* when.aTransactionIsSubmitted(key)
        yield* when.aRunnerStartsThatIsKilled(at)
        yield* when.theRunnerIsKilled(at)
        yield* when.aNewRunnerStarts()
        yield* then.itIsCancelledBeforeAnyBroadcast(key)
        yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Cancelled"], again(at))
        yield* then.nothingIsLeftBehind()
      })
    )
  })
)

export const stories: ReadonlyArray<Story.Story> = [...confirmation, ...replacement, ...fill, ...cancellation]

// The stories of the side where a new runner finds work done and no record of it: it runs the activity again. On the
// other side it reads the record, as it does for every activity before the last one of any of these stories
export const unrecorded: ReadonlyArray<Story.Story> = stories.filter((_, index) => index % sides.length === 0)

// every activity a story kills a runner at, for the randomized run to draw from
export const activities: ReadonlyArray<string> = [
  ...new Set([
    ...landing.map(({ activity }) => activity),
    ...replacing,
    ...filling.map(({ activity }) => activity),
    ...abandoning
  ])
]
