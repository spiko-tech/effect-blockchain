// The stories of several runners on one storage that arrive and leave while executions are in flight: a rolling
// deployment, a scale up and down, every runner killed at once, and a runner that dies again and again next to
// healthy ones. A client process, which runs no execution, sends every submission and signal.
//
// Each story plays the same traffic around its moves, on one account or on two. On a `Counter` lane whose node
// holds its pool, each round has an execution that waits for a block, one that is bumped, one that is cancelled and
// one that is submitted as a runner leaves. On a `Lease` lane the executions of a round wait for the account one
// behind the other.
import * as Effect from "effect/Effect"
import type * as Shared from "../World.ts"
import * as Processes from "./Processes.ts"
import * as Story from "./Story.ts"

export type Layout = "one account" | "two accounts"
export const layouts: ReadonlyArray<Layout> = ["one account", "two accounts"]

const prefixesOf = (layout: Layout) => layout === "one account" ? [""] : ["", "bob/"]

interface Traffic {
  readonly lane: string
  readonly requires: ReadonlyArray<Shared.Capability>
  // the executions of a round are in flight when this returns
  readonly open: (steps: Story.Steps, round: number) => Effect.Effect<void>
  // the signals and the submission of a round, stored without waiting for a runner: the next move finds them
  readonly act: (steps: Story.Steps, round: number) => Effect.Effect<void>
  // Ends every execution of `rounds` rounds and asserts what became of each. `others` are executions submitted
  // beside the rounds, which land as they were signed
  readonly close: (steps: Story.Steps, rounds: number, others?: ReadonlyArray<string>) => Effect.Effect<void>
  // an execution of a round that lands as it was signed
  readonly landing: (round: number) => string
}

const rounds = (count: number) => Array.from({ length: count }, (_, round) => round)

// A node that holds the transactions until the story closes a block: nothing lands before `close`
const counter = (layout: Layout): Traffic => {
  const prefixes = prefixesOf(layout)
  const keys = (name: string, round: number) => prefixes.map((prefix) => `${prefix}${name}-${round + 1}`)
  return {
    lane: "a counter lane",
    requires: ["CounterLane", "Sequences", "ManualBlocks", "VisiblePool", "ReplaceByFee", "FillSequence"],
    landing: (round) => keys("pending", round)[0] as string,
    open: Effect.fnUntraced(function*({ then, when }, round) {
      const opened = [...keys("pending", round), ...keys("bumped", round), ...keys("cancelled", round)]
      for (const key of opened) yield* when.aTransactionIsSubmitted(key)
      yield* then.theNodeHoldsTheLastSignedOf(opened, "attempt")
    }),
    act: Effect.fnUntraced(function*({ when }, round) {
      for (const key of keys("bumped", round)) yield* when.theFeeIsBumped(key)
      for (const key of keys("cancelled", round)) yield* when.theExecutionIsCancelled(key)
      for (const key of keys("late", round)) yield* when.aTransactionIsSubmitted(key)
    }),
    close: Effect.fnUntraced(function*({ then, when }, count, others = []) {
      const all = (name: string) => [
        ...rounds(count).flatMap((round) => keys(name, round)),
        ...(name === "pending" ? others : [])
      ]
      // a block closed before a replacement or a filler reached the node would take the transaction it replaces
      yield* then.theNodeHoldsTheLastSignedOf([...all("pending"), ...all("late")], "attempt")
      yield* then.theNodeHoldsTheLastSignedOf(all("bumped"), "replacement")
      yield* then.theNodeHoldsTheLastSignedOf(all("cancelled"), "filler")
      yield* when.blocksAreProducedUntilEveryExecutionEnds()
      for (const key of [...all("pending"), ...all("late")]) {
        yield* then.theOriginalIsMinedOnce(key)
        yield* then.theEventsCommitted(key, ["Prepared", "Signed", "Broadcast", "Confirmed"])
      }
      for (const key of all("bumped")) {
        yield* then.theReplacementIsMinedOnce(key)
        yield* then.theEventsCommitted(key, ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
      }
      for (const key of all("cancelled")) {
        yield* then.theFillerIsMinedInItsPlace(key)
        yield* then.theEventsCommitted(key, ["Prepared", "Signed", "Broadcast", "Signed", "Cancelled"])
      }
    })
  }
}

// A leased account serves one execution at a time and the node closes a ledger every second: the executions of a
// round wait behind each other while the runners change
const lease = (layout: Layout): Traffic => {
  const prefixes = prefixesOf(layout)
  const keys = (name: string, round: number) => prefixes.map((prefix) => `${prefix}${name}-${round + 1}`)
  const queued = (round: number) => [...keys("first", round), ...keys("second", round), ...keys("third", round)]
  return {
    lane: "a leased account",
    requires: ["LeaseLane", "Sequences"],
    landing: (round) => keys("third", round)[0] as string,
    open: Effect.fnUntraced(function*({ when }, round) {
      for (const key of queued(round)) yield* when.aTransactionIsSubmitted(key)
    }),
    act: Effect.fnUntraced(function*({ when }, round) {
      // a cancel stored before its submission: the execution ends before it takes the account
      for (const key of keys("cancelled", round)) {
        yield* when.theExecutionIsCancelled(key)
        yield* when.aTransactionIsSubmitted(key)
      }
      for (const key of keys("late", round)) yield* when.aTransactionIsSubmitted(key)
    }),
    close: Effect.fnUntraced(function*({ then, when }, count, others = []) {
      yield* when.blocksAreProducedUntilEveryExecutionEnds()
      for (const key of others) yield* then.theOriginalIsMinedOnce(key)
      for (const round of rounds(count)) {
        for (const key of [...queued(round), ...keys("late", round)]) {
          yield* then.theOriginalIsMinedOnce(key)
          yield* then.theEventsCommitted(key, ["Prepared", "Signed", "Broadcast", "Confirmed"])
        }
        for (const key of keys("cancelled", round)) {
          yield* then.itIsCancelledWithNothingSigned(key)
          yield* then.theEventsCommitted(key, ["Prepared", "Cancelled"])
        }
      }
    })
  }
}

const traffics = (layout: Layout): ReadonlyArray<Traffic> => [counter(layout), lease(layout)]

// One story per layout and per lane. `when` is the end of its name, and `label` names it in the report of the handovers
const each = (
  label: string,
  when: string,
  run: (steps: Story.Steps, traffic: Traffic, label: string, layout: Layout) => Effect.Effect<void>
): ReadonlyArray<Story.Story> =>
  layouts.flatMap((layout) =>
    traffics(layout).map((traffic) =>
      Story.story(
        `ends every execution of ${traffic.lane} when ${when}, on ${layout}`,
        { requires: traffic.requires },
        Effect.gen(function*() {
          const steps = yield* Story.make()
          yield* run(steps, traffic, `${label}, ${layout}`, layout)
          yield* steps.then.nothingIsLeftBehind()
        })
      )
    )
  )

// A SIGTERM gives the shards away before the process ends, and a join moves them between two runners that stay: an
// execution must not wait for the shard locks of a runner to expire, as the executions of a killed runner do
const handedOver = { Stopped: Processes.lockExpirationMillis(), Rebalanced: Processes.lockExpirationMillis() }

// `runners` runners are replaced one after the other: a new one starts, then the oldest one leaves, so `runners + 1`
// are alive at each step. `abrupt`: the old ones are killed, as a pod that outlives its termination grace period
export const rollingDeployment = (runners: number, how: "SIGTERM" | "SIGKILL"): ReadonlyArray<Story.Story> =>
  each(
    `rolling deployment of ${runners} runners with ${how}`,
    `${runners} runners are replaced one after the other, the old ones leaving with ${how}`,
    Effect.fnUntraced(function*(steps, traffic, label) {
      const { given, then, when } = steps
      yield* given.runners(runners)
      yield* given.aClientProcess()
      for (const round of rounds(runners)) {
        yield* traffic.open(steps, round)
        yield* when.aRunnerJoins()
        yield* then.runnersAreAlive(runners + 1)
        yield* traffic.act(steps, round)
        yield* (how === "SIGTERM" ? when.theOldestRunnerStops() : when.theOldestRunnerIsKilled())
        // the API processes of the application are replaced too, and the new one waits for an outcome to the end
        if (round === 0) {
          yield* when.theClientProcessIsReplaced()
          yield* when.theClientWaitsForTheOutcomeOf(traffic.landing(0))
        }
      }
      yield* traffic.close(steps, runners)
      yield* then.theClientReceivedTheOutcomeOf(traffic.landing(0))
      yield* then.runnersAreAlive(runners)
      yield* then.theHandoversAreReported(label, how === "SIGTERM" ? handedOver : {})
    })
  )

// From `runners` to one more and back, as an autoscaler does. The executions of the first round are on every shard,
// so the join moves some of them between two runners that both stay alive
export const scaling = (runners: number): ReadonlyArray<Story.Story> =>
  each(
    `scale from ${runners} runners to ${runners + 1} and back`,
    `${runners} runners scale up to ${runners + 1} and back`,
    Effect.fnUntraced(function*(steps, traffic, label, layout) {
      const { given, then, when } = steps
      yield* given.runners(runners)
      yield* given.aClientProcess()
      const spread = yield* given.executionsOnEveryShard(prefixesOf(layout))
      yield* traffic.open(steps, 0)
      const { runner } = yield* when.aRunnerJoins()
      yield* traffic.act(steps, 0)
      yield* then.anExecutionMovedTo(runner)
      yield* traffic.open(steps, 1)
      yield* traffic.act(steps, 1)
      yield* when.theNewestRunnerStops()
      yield* traffic.close(steps, 2, spread)
      yield* then.runnersAreAlive(runners)
      yield* then.theHandoversAreReported(label, handedOver)
    })
  )

// A node that is lost with every pod on it. The signals of the second round are stored while no runner is alive
export const everyRunnerKilled = (runners: number): ReadonlyArray<Story.Story> =>
  each(
    `${runners} runners killed at once`,
    `${runners} runners are killed at once and start again together`,
    Effect.fnUntraced(function*(steps, traffic, label) {
      const { given, then, when } = steps
      yield* given.runners(runners)
      yield* given.aClientProcess()
      yield* traffic.open(steps, 0)
      yield* traffic.act(steps, 0)
      yield* traffic.open(steps, 1)
      yield* when.everyRunnerIsKilledAtOnce()
      yield* traffic.act(steps, 1)
      yield* when.runnersStartTogether(runners)
      yield* traffic.close(steps, 2)
      yield* then.theHandoversAreReported(label)
    })
  )

// the milliseconds a runner that crashes again and again lives once it is ready: it dies before it holds a shard,
// while it takes its shards, and once it runs executions
const lives = [0, 400, 1500, 3000]

// One runner joins and dies again and again at one address, as a container that crashes in its pod, next to
// `runners` healthy ones: each time it comes back it takes executions from them, and leaves them behind
export const crashLoop = (runners: number): ReadonlyArray<Story.Story> =>
  each(
    `crash loop next to ${runners} runners`,
    `a runner joins and dies ${lives.length} times next to ${runners} healthy ones`,
    Effect.fnUntraced(function*(steps, traffic, label) {
      const { given, then, when } = steps
      yield* given.runners(runners)
      yield* given.aClientProcess()
      let address: number | undefined
      for (const [index, life] of lives.entries()) {
        if (index < 2) yield* traffic.open(steps, index)
        address = address === undefined ? (yield* when.aRunnerJoins()).address : yield* joinAt(steps, address)
        if (index < 2) yield* traffic.act(steps, index)
        yield* when.someTimePasses(life)
        yield* when.theNewestRunnerIsKilled()
      }
      yield* traffic.close(steps, 2)
      yield* then.runnersAreAlive(runners)
      yield* then.theHandoversAreReported(label)
    })
  )

const joinAt = ({ when }: Story.Steps, address: number) => Effect.as(when.aRunnerStartsAt(address), address)

// One of `runners` runners stops running for longer than `shardLockExpiration` and runs again once another one took
// its execution, as `twoRunnersAlive` of `restarts.ts` with the other runners already alive. It needs
// `FencedRunners`, which no engine has: `STORY_CRASH_UNFENCED=1` runs it
export const stoppedBeyondTheLock = (runners: number): Story.Story =>
  Story.story(
    `sends one replacement when one of ${runners} runners stops running for longer than the shard lock expiration ` +
      "and then runs again",
    { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee", "FencedRunners"] },
    Effect.gen(function*() {
      const { given, then, when } = yield* Story.make()
      const key = "payment-1"
      yield* given.runners(runners)
      yield* given.aClientProcess()
      yield* given.aTransactionSentToTheNode(key)
      yield* when.theRunnerOfStopsRunning(key)
      yield* when.anotherRunnerTakes(key)
      yield* when.theFeeIsBumped(key)
      yield* then.theReplacementIsSentToTheNode(key)
      yield* when.theFrozenRunnerRunsAgain()
      yield* then.theNodeStillHoldsOnlyTheReplacement(key)
      yield* when.aBlockIsProduced()
      yield* then.theReplacementIsMinedOnce(key)
      yield* then.theEventsCommitted(key, ["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
      yield* then.nothingIsLeftBehind()
    })
  )

// the timeout of one story in milliseconds: 3 minutes, and longer when the shard locks expire later
export const timeout = Processes.patienceSeconds() * 6000

// The stories of a pull request, with the number of runners of a deployment of 2 to 3 replicas: a rolling deployment
// that passes through 4 runners with SIGTERM and with SIGKILL, a scale up and down, every runner killed at once, and a
// crash loop
export const selected: ReadonlyArray<Story.Story> = [
  ...rollingDeployment(3, "SIGTERM").filter((_, index) => index >= 2),
  ...rollingDeployment(3, "SIGKILL").filter((_, index) => index < 2),
  ...scaling(2).filter((_, index) => index >= 2),
  ...everyRunnerKilled(3).filter((_, index) => index < 2),
  ...crashLoop(2).filter((_, index) => index >= 2)
]

// every story, with 3 and 4 runners
export const stories: ReadonlyArray<Story.Story> = [
  ...rollingDeployment(2, "SIGTERM"),
  ...rollingDeployment(3, "SIGTERM"),
  ...rollingDeployment(2, "SIGKILL"),
  ...rollingDeployment(3, "SIGKILL"),
  ...scaling(2),
  ...scaling(3),
  ...everyRunnerKilled(3),
  ...everyRunnerKilled(4),
  ...crashLoop(2),
  ...crashLoop(3),
  stoppedBeyondTheLock(3),
  stoppedBeyondTheLock(4)
]
