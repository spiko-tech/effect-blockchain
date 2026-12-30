// The randomized mode of the stories of several runners: rounds of several executions on one storage, while runners
// join, stop as SIGTERM stops them, are killed, and stop running for less than the shard lock expiration. A client
// process sends the submissions, the cancels and the bumps, and blocks are drawn between them. Once the events of a
// round are done, the runners that are left end every execution and the invariants of `Invariants.ts` are checked.
//
// The seed fixes what is drawn, before a round runs. What the runners do in real time is not fixed, as in
// `Random.ts`: the report of a failing round lists what happened in it, with the times.
import { afterAll, describe, expect, layer } from "@effect/vitest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Invariants from "./Invariants.ts"
import * as Processes from "./Processes.ts"
import { generator } from "./Random.ts"
import * as World from "./World.ts"

export interface Options {
  // the seed of the run, drawn and printed when it is not given
  readonly seed: number
  // the joins, stops, kills and freezes of the run, over all its rounds. 40 by default
  readonly events: number
  // the most runners alive at once. 3 by default
  readonly runners: number
  // the only round to run, to replay the round a report names
  readonly round: number | undefined
}

// `STORY_CRASH_SEED`, `STORY_CRASH_EVENTS`, `STORY_CRASH_RUNNERS` and `STORY_CRASH_ROUND`
export const optionsFromEnvironment = (environment: Record<string, string | undefined> = process.env): Options => {
  const natural = (name: string) => {
    const value = environment[name]
    if (value === undefined || value === "") return undefined
    if (!/^\d+$/.test(value)) throw new Error(`${name} is not a number: ${value}`)
    return Number(value)
  }
  return {
    seed: natural("STORY_CRASH_SEED") ?? Math.floor(Math.random() * 0x1_0000_0000),
    events: natural("STORY_CRASH_EVENTS") ?? 40,
    runners: Math.max(2, natural("STORY_CRASH_RUNNERS") ?? 3),
    round: natural("STORY_CRASH_ROUND")
  }
}

export type Layout = "one account" | "two accounts"

type Action =
  | { readonly _tag: "Submit" | "Block" | "Nothing" }
  | { readonly _tag: "Cancel" | "Bump"; readonly key: string }

// What happens to the runners. `runner` is a position among the runners alive, the oldest first
type Move =
  | { readonly _tag: "Join" }
  | { readonly _tag: "Stop" | "Kill"; readonly runner: number }
  // the runner stops running for `millis`, and `during` happens meanwhile
  | { readonly _tag: "Freeze"; readonly runner: number; readonly millis: number; readonly during: Action }

interface Plan {
  readonly keys: ReadonlyArray<string>
  // the executions stored before any runner is alive
  readonly submittedFirst: number
  readonly runners: number
  readonly steps: ReadonlyArray<
    { readonly move: Move | undefined; readonly action: Action; readonly pauseMillis: number }
  >
}

// Draws a round. Every number is drawn here, before the round runs. The number of runners alive after each move
// does not depend on what the runners do, so the plan keeps it between 0 and `most`
const draw = (
  layout: Layout,
  most: number,
  // a freeze lasts less than this: a runner that stops for longer loses its shards, which is another story
  longestFreezeMillis: number,
  random: () => number,
  has: (capability: World.Capability) => boolean
): Plan => {
  const below = (limit: number) => Math.floor(random() * limit)
  const pick = <A>(values: ReadonlyArray<A>): A => values[below(values.length)] as A
  const keys = Array.from(
    { length: 4 + below(5) },
    (_, index) => `${layout === "two accounts" && index % 2 === 1 ? "bob/" : ""}payment-${index + 1}`
  )
  const action = (): Action => {
    const drawn = random()
    const key = pick(keys)
    if (drawn < 0.3) return { _tag: "Submit" }
    if (drawn < 0.45) return { _tag: "Block" }
    // a cancelled transaction that a node may hold ends on a filler, which only some chains have
    if (drawn < 0.6) return has("FillSequence") ? { _tag: "Cancel", key } : { _tag: "Nothing" }
    if (drawn < 0.8) return has("ReplaceByFee") ? { _tag: "Bump", key } : { _tag: "Nothing" }
    return { _tag: "Nothing" }
  }
  const runners = 1 + below(most)
  let alive = runners
  const move = (): Move | undefined => {
    const drawn = random()
    const runner = below(Math.max(alive, 1))
    const millis = 200 + below(Math.max(1, longestFreezeMillis - 200))
    const during = action()
    if (alive === 0 || (drawn < 0.3 && alive < most)) {
      alive++
      return { _tag: "Join" }
    }
    if (drawn < 0.3) return undefined
    if (drawn < 0.55) {
      alive--
      return { _tag: "Stop", runner }
    }
    if (drawn < 0.8) {
      alive--
      return { _tag: "Kill", runner }
    }
    return { _tag: "Freeze", runner, millis, during }
  }
  const submittedFirst = below(3)
  const steps = Array.from({ length: 6 + below(8) }, () => ({
    move: random() < 0.7 ? move() : undefined,
    action: action(),
    pauseMillis: below(500)
  }))
  return { keys, submittedFirst, runners, steps }
}

interface Round {
  readonly events: number
  readonly log: ReadonlyArray<string>
  readonly problems: ReadonlyArray<string>
  readonly handovers: ReadonlyArray<World.Handover>
  readonly stops: ReadonlyArray<number>
}

const round = Effect.fnUntraced(function*(
  world: World.World["Service"],
  layout: Layout,
  most: number,
  random: () => number
) {
  const session = yield* world.open()
  const plan = draw(
    layout,
    most,
    Math.min(3000, Processes.lockExpirationMillis() / 3),
    random,
    (capability) => world.capabilities.has(capability)
  )
  const started = Date.now()
  const log: Array<string> = []
  const tell = (line: string) => void log.push(`${String(Date.now() - started).padStart(6)} ms  ${line}`)

  const client = yield* session.startClient
  const waiting = [...plan.keys]
  const submit = Effect.suspend(() => {
    const key = waiting.shift()
    if (key === undefined) return Effect.void
    tell(`submit ${key}`)
    return session.submit(key, client)
  })
  const running = Effect.fnUntraced(function*() {
    const submitted = session.keys()
    const outcomes = yield* Effect.forEach(submitted, session.outcome)
    return submitted.filter((_, index) => Option.isNone(outcomes[index] as Option.Option<World.Outcome>))
  })

  // an action on an execution that is not stored yet, or that ended, does nothing
  const act = Effect.fnUntraced(function*(action: Action) {
    switch (action._tag) {
      case "Nothing":
        return
      case "Submit":
        return yield* submit
      case "Block":
        tell("block")
        return yield* session.produceBlock
      case "Cancel": {
        if (!(yield* running()).includes(action.key)) return
        tell(`cancel ${action.key}`)
        return yield* session.cancel(action.key, client)
      }
      case "Bump": {
        if (!(yield* running()).includes(action.key)) return
        const attempts = (yield* session.signed(action.key)).filter((each) => !each.filler).length
        if (attempts === 0) return
        tell(`bump ${action.key} after attempt ${attempts}`)
        return yield* session.bump(action.key, attempts, client)
      }
    }
  })

  // the runners the round left alive: one that is gone without a move of the round ended by itself
  const expected: Array<number> = []
  const join = Effect.gen(function*() {
    const runner = yield* session.startRunner()
    expected.push(runner)
    tell(`runner ${runner} joins: ${expected.length} alive`)
  })
  // a runner that a move takes away must be alive until then: a kill of a process that ended succeeds as well
  const ended: Array<number> = []
  const leave = (position: number) => {
    const runner = expected.splice(position % expected.length, 1)[0] as number
    if (!session.runners().includes(runner)) ended.push(runner)
    return runner
  }

  let events = 0
  const play = Effect.fnUntraced(function*(move: Move) {
    events++
    switch (move._tag) {
      case "Join":
        return yield* join
      case "Stop": {
        const runner = leave(move.runner)
        tell(`runner ${runner} receives SIGTERM`)
        const millis = yield* session.stopRunner(runner)
        return tell(`runner ${runner} ended ${millis} ms after SIGTERM: ${expected.length} alive`)
      }
      case "Kill": {
        const runner = leave(move.runner)
        yield* session.killRunner(runner)
        return tell(`runner ${runner} killed: ${expected.length} alive`)
      }
      case "Freeze": {
        const runner = expected[move.runner % expected.length] as number
        tell(`runner ${runner} stops running for ${move.millis} ms`)
        yield* session.freezeRunner(runner)
        // The runner runs again `millis` after it stopped, however long the action lasts and however it ends: an
        // action can wait for a ledger or for a client, past the expiration of the shard locks
        yield* Effect.all([
          Effect.andThen(Effect.sleep(Duration.millis(move.millis)), session.wakeRunner(runner)),
          // the client of a frozen runner must not wait for it
          Effect.andThen(Effect.sleep(Duration.millis(move.millis / 2)), act(move.during))
        ], { concurrency: 2, discard: true }).pipe(Effect.onError(() => session.wakeRunner(runner)))
        return tell(`runner ${runner} runs again`)
      }
    }
  })

  for (let count = plan.submittedFirst; count > 0; count--) yield* submit
  for (let count = plan.runners; count > 0; count--) yield* join
  for (const { action, move, pauseMillis } of plan.steps) {
    if (move !== undefined) yield* play(move)
    yield* act(action)
    yield* Effect.sleep(Duration.millis(pauseMillis))
  }

  while (waiting.length > 0) yield* submit
  if (expected.length === 0) yield* join
  tell(`to the end with ${expected.length} runners`)
  // a block every 100 milliseconds until every execution ended: the invariants name the ones that did not
  yield* Effect.gen(function*() {
    while ((yield* running()).length > 0) {
      yield* session.produceBlock
      yield* Effect.sleep("100 millis")
    }
  }).pipe(Effect.timeoutOption(Duration.seconds(Processes.patienceSeconds() * 3)))
  tell("end")
  const gone = [...ended, ...expected.filter((runner) => !session.runners().includes(runner))]
  const problems = [
    ...gone.map((runner) => `the runner ${runner} ended by itself:\n${session.output(runner)}`),
    ...(session.clients().includes(client) ? [] : [`the client ${client} ended by itself:\n${session.output(client)}`]),
    ...(yield* Invariants.check(session, world))
  ]
  return { events, log, problems, handovers: yield* session.handovers, stops: session.stops() } satisfies Round
})

const summary = (handovers: ReadonlyArray<World.Handover>, stops: ReadonlyArray<number>): string =>
  ([...(["Stopped", "Killed", "Rebalanced", "Frozen"] as const), "SIGTERM to the end of the process"] as const)
    .flatMap((how) => {
      const millis = (how === "SIGTERM to the end of the process"
        ? [...stops]
        : handovers.filter((each) => each.how === how).map((each) => each.millis))
        .sort((one, other) => one - other)
      return millis.length === 0
        ? []
        : [`${how} ${millis.length}: ${millis[0]} / ${millis[Math.floor(millis.length / 2)]} / ${millis.at(-1)} ms`]
    }).join("; ")

// Registers the randomized run against every world, once per layout. The test prints its seed, and fails with the
// round, its seed and what happened in it when an invariant breaks.
export const run = (
  worlds: ReadonlyArray<World.Definition>,
  options: Options = optionsFromEnvironment()
): void => {
  const layouts: ReadonlyArray<Layout> = ["one account", "two accounts"]
  for (const world of worlds) {
    const title = world.disabled === undefined
      ? `random moves of up to ${options.runners} runners on ${world.name}`
      : `random moves of up to ${options.runners} runners on ${world.name} [skipped: ${world.disabled}]`
    describe.skipIf(world.disabled !== undefined)(title, { concurrent: false }, () => {
      layer(world.layer, { excludeTestServices: true })((it) => {
        for (const layout of layouts) {
          const share = Math.ceil(options.events / layouts.length)
          const name = `random moves of up to ${options.runners} runners on ${world.name}, ${layout}`
          it.effect(
            `keeps one transaction per business key on ${layout}`,
            (context) =>
              Effect.gen(function*() {
                const service = yield* World.World
                const began = Date.now()
                // read in the log of a run that a timeout ends
                console.log(`${name}: seed ${options.seed}, ${share} events to come`)
                let events = 0
                let rounds = 0
                const handovers: Array<World.Handover> = []
                const stops: Array<number> = []
                for (let index = options.round ?? 0; events < share; index++) {
                  // a round has its own numbers: it is replayed alone with `STORY_CRASH_ROUND`
                  const random = generator(options.seed + Math.imul(index + 1, 0x9E3779B1) + layouts.indexOf(layout))
                  const played = yield* Effect.scoped(round(service, layout, options.runners, random))
                  events += played.events
                  rounds++
                  handovers.push(...played.handovers)
                  stops.push(...played.stops)
                  if (played.problems.length > 0) {
                    return yield* Effect.die(
                      new Error(
                        [
                          `${name}: round ${index} of seed ${options.seed} breaks`,
                          ...played.problems.map((problem) => `  ${problem}`),
                          `Replay with STORY_CRASH_SEED=${options.seed} STORY_CRASH_ROUND=${index}` +
                          ` STORY_CRASH_RUNNERS=${options.runners}. The round:`,
                          ...played.log
                        ].join("\n")
                      )
                    )
                  }
                  if (options.round !== undefined) break
                }
                const line = `${name}: seed ${options.seed}, ${events} events in ${rounds} rounds, in ${
                  Date.now() - began
                } ms. Time without a runner (min / median / max): ${summary(handovers, stops)}`
                // the seed of a run is read in the log of the job, whether the run passes or not
                console.log(line)
                yield* Effect.promise(() => context.annotate(line))
              }),
            120_000 + share * 20_000
          )
        }
      })
    })
  }
  afterAll(() => expect(Processes.leftAlive()).toStrictEqual([]))
}
