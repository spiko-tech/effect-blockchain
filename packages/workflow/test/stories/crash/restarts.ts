// The stories of what happens around a dead runner: a block, a signal, a second runner.
import * as Effect from "effect/Effect"
import * as Story from "./Story.ts"

const key = "payment-1"

export const minedWhileNoRunnerIsAlive = Story.story(
  "ends with one transaction on the chain when a block takes it while no runner is alive",
  { requires: ["Sequences", "ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    const at = { key, activity: "broadcast/1", side: "BeforeRecord" } as const
    yield* given.aRunnerThatIsKilled(at)
    yield* when.aTransactionIsSubmitted(key)
    yield* when.theRunnerIsKilled(at)
    yield* then.theNodeHoldsTransactionsOf(key, 1)
    yield* when.aBlockIsProduced()
    yield* when.aNewRunnerStarts()
    yield* then.theOriginalIsMinedOnce(key)
    yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Broadcast", "Confirmed"])
    yield* then.nothingIsLeftBehind()
  })
)

export const submittedWhileNoRunnerIsAlive = Story.story(
  "runs a transaction submitted while no runner is alive, once one starts",
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { then, when } = yield* Story.make()
    yield* when.aTransactionIsSubmitted(key)
    yield* when.aNewRunnerStarts()
    yield* then.itIsSentToTheNode(key)
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMinedOnce(key)
    yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Broadcast", "Confirmed"])
    yield* then.nothingIsLeftBehind()
  })
)

export const cancelledWhileNoRunnerIsAlive = Story.story(
  "honours a cancel sent while no runner is alive, once one starts",
  { requires: ["ManualBlocks", "VisiblePool", "CounterLane", "FillSequence"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aRunner()
    yield* given.aTransactionSentToTheNode(key)
    yield* when.theRunnerIsKilledNow()
    yield* when.theExecutionIsCancelled(key)
    yield* then.theNodeHoldsTransactionsOf(key, 1)
    yield* when.aNewRunnerStarts()
    yield* then.theFillerIsSentToTheNode(key)
    yield* when.aBlockIsProduced()
    yield* then.theFillerIsMinedInItsPlace(key)
    yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Broadcast", "Signed", "Cancelled"])
    yield* then.nothingIsLeftBehind()
  })
)

export const bumpedWhileNoRunnerIsAlive = Story.story(
  "honours a bump sent while no runner is alive, once one starts",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aRunner()
    yield* given.aTransactionSentToTheNode(key)
    yield* when.theRunnerIsKilledNow()
    yield* when.theFeeIsBumped(key)
    yield* when.aNewRunnerStarts()
    yield* then.theReplacementIsSentToTheNode(key)
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMinedOnce(key)
    yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
    yield* then.nothingIsLeftBehind()
  })
)

// The first runner stops running and keeps its process: its shard locks expire after `shardLockExpiration`, the second
// runner takes its executions, and the first one then runs again next to it. It needs `FencedRunners`, which no
// engine has: the first runner then stores an observation and the `bump` under the names of its own history, and a
// replay that reads both histories signs a second replacement
export const twoRunnersAlive = Story.story(
  "sends one replacement when a second runner takes over from a runner that stopped running and then runs again",
  { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee", "FencedRunners"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aRunner()
    yield* given.aTransactionSentToTheNode(key)
    yield* when.theRunnerIsFrozen()
    yield* when.aSecondRunnerStarts()
    yield* when.theFeeIsBumped(key)
    yield* then.theReplacementIsSentToTheNode(key)
    yield* when.theFrozenRunnerRunsAgain()
    yield* then.theNodeStillHoldsOnlyTheReplacement(key)
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMinedOnce(key)
    yield* then.theHooksWereTold(key, ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
    yield* then.nothingIsLeftBehind()
  })
)

// The first runner stops inside an activity: the node took the transaction and the journal does not know. The second
// runner sends it again, and the first one then stores its own result of the activity next to it
export const twoRunnersInsideABroadcast = Story.story(
  "sends one transaction when a runner stops after the node took it, and runs again once a second runner took over",
  { requires: ["Sequences", "ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    const at = { key, activity: "broadcast/1", side: "BeforeRecord", stop: true } as const
    yield* given.aRunnerThatStops(at)
    yield* when.aTransactionIsSubmitted(key)
    yield* when.theRunnerStops(at)
    yield* then.theNodeHoldsTransactionsOf(key, 1)
    yield* when.aSecondRunnerStarts()
    yield* when.theRunnerStored(key, "observe/1")
    yield* when.theFrozenRunnerRunsAgain()
    yield* then.theNodeStillHoldsOnlyTheOriginal(key)
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMinedOnce(key)
    yield* then.nothingIsLeftBehind()
  })
)

export const stories: ReadonlyArray<Story.Story> = [
  minedWhileNoRunnerIsAlive,
  submittedWhileNoRunnerIsAlive,
  cancelledWhileNoRunnerIsAlive,
  bumpedWhileNoRunnerIsAlive,
  twoRunnersAlive,
  twoRunnersInsideABroadcast
]
