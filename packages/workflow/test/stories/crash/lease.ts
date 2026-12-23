// The stories of a runner killed while an account is leased: on a `Lease` lane the sequencer gives the account to
// one submission at a time, and a dead runner must not keep it. The node closes its blocks by itself, so a story
// reads the chain only once the execution ended.
import * as Effect from "effect/Effect"
import * as Story from "./Story.ts"
import * as Wire from "./Wire.ts"
import type * as World from "./World.ts"

const sides = ["BeforeRecord", "AfterRecord"] as const

const first = "payment-1"
const second = "payment-2"

// the events delivered a second time, as `Signed/1`: the one of a hook that ran and whose record the kill prevented
const again = ({ activity, side }: World.KillAt) =>
  activity.startsWith("hook:") && side === "BeforeRecord" ? [activity.slice(5)] : []

// The activities of a submission that lands, without the ones that read the node: a ledger closes every second, and
// which `observe` reads the transaction in it depends on the moment
const landing = [
  "prepare",
  "hook:Prepared/1",
  "sequence",
  "sign/1",
  "hook:Signed/1",
  "cancel-check/1",
  // the double-send window: the node took the transaction and the journal does not know
  "broadcast/1",
  "hook:Broadcast/1",
  "release",
  "hook:Confirmed/1"
] as const

export const confirmation: ReadonlyArray<Story.Story> = landing.flatMap((activity) =>
  sides.map((side) => {
    const at = { key: first, activity, side }
    return Story.story(
      `ends with one transaction of a leased account when the runner is killed ${Wire.describeKillPoint(at)}`,
      { requires: ["LeaseLane"] },
      Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aRunnerThatIsKilled(at)
        yield* when.aTransactionIsSubmitted(first)
        yield* when.theRunnerIsKilled(at)
        yield* when.aNewRunnerStarts()
        yield* then.theOriginalIsMinedOnce(first)
        yield* then.theHooksWereTold(first, ["Prepared", "Signed", "Broadcast", "Confirmed"], again(at))
        yield* then.nothingIsLeftBehind()
      })
    )
  })
)

// The second submission of the account waits for the first one. The runner dies where the account changes hands:
// when the first one gives it back, and when the second one takes it
const handover = [
  { key: first, activity: "release" },
  { key: second, activity: "sequence" },
  { key: second, activity: "sign/1" }
] as const

export const queue: ReadonlyArray<Story.Story> = handover.flatMap(({ activity, key }) =>
  sides.map((side) => {
    const at = { key, activity, side }
    return Story.story(
      `gives a leased account to the next submission when the runner is killed ${Wire.describeKillPoint(at)} of ${key}`,
      { requires: ["LeaseLane"] },
      Effect.gen(function*() {
        const { given, then, when } = yield* Story.make()
        yield* given.aRunnerThatIsKilled(at)
        yield* when.aTransactionIsSubmitted(first)
        // the first one holds the account: two submissions stored together take it in no order
        yield* when.theRunnerStored(first, "sequence")
        yield* when.aTransactionIsSubmitted(second)
        yield* when.theRunnerIsKilled(at)
        yield* when.aNewRunnerStarts()
        yield* then.theOriginalIsMinedOnce(first)
        yield* then.theOriginalIsMinedOnce(second)
        yield* then.theyUsedSequencesThatFollow(first, second)
        yield* then.nothingIsLeftBehind()
      })
    )
  })
)

// a submission stored while the runner that held the account is dead
export const submittedBehindADeadHolder = Story.story(
  "gives a leased account to a submission stored while the runner that held it is dead",
  { requires: ["LeaseLane"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    const at = { key: first, activity: "broadcast/1", side: "BeforeRecord" } as const
    yield* given.aRunnerThatIsKilled(at)
    yield* when.aTransactionIsSubmitted(first)
    yield* when.theRunnerIsKilled(at)
    yield* when.aTransactionIsSubmitted(second)
    yield* when.aNewRunnerStarts()
    yield* then.theOriginalIsMinedOnce(first)
    yield* then.theOriginalIsMinedOnce(second)
    yield* then.theyUsedSequencesThatFollow(first, second)
    yield* then.nothingIsLeftBehind()
  })
)

// A cancel stored before the submission ends its wait for the account: no attempt is signed
export const cancellation: ReadonlyArray<Story.Story> = (["abandon/1", "hook:Cancelled/1"] as const).flatMap((
  activity
) =>
  sides.map((side) => {
    const at = { key: first, activity, side }
    return Story.story(
      `leaves a leased account free when a submission cancelled before it took it has its runner killed ${
        Wire.describeKillPoint(at)
      }`,
      { requires: ["LeaseLane"] },
      Effect.gen(function*() {
        const { then, when } = yield* Story.make()
        // both are stored while no runner is alive
        yield* when.theExecutionIsCancelled(first)
        yield* when.aTransactionIsSubmitted(first)
        yield* when.aRunnerStartsThatIsKilled(at)
        yield* when.theRunnerIsKilled(at)
        yield* when.aNewRunnerStarts()
        yield* then.itIsCancelledWithNothingSigned(first)
        yield* then.theHooksWereTold(first, ["Prepared", "Cancelled"], again(at))
        // the account is free: the next submission lands
        yield* when.aTransactionIsSubmitted(second)
        yield* then.theOriginalIsMinedOnce(second)
        yield* then.nothingIsLeftBehind()
      })
    )
  })
)

export const stories: ReadonlyArray<Story.Story> = [
  ...confirmation,
  ...queue,
  submittedBehindADeadHolder,
  ...cancellation
]

// the stories of a pull request: the kills after the work of an activity and before its record
export const unrecorded: ReadonlyArray<Story.Story> = [
  ...[...confirmation, ...queue, ...cancellation].filter((_, index) => index % sides.length === 0),
  submittedBehindADeadHolder
]
