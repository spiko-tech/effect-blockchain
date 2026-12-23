// The randomized mode of the process-kill stories: rounds of several executions that run together, whose runner is
// killed again and again, at a kill point drawn from the seed or from outside after a delay drawn from it. Blocks,
// cancels and bumps are drawn too. Once the kills of a round are done, a last runner ends every execution and the
// invariants of `Invariants.ts` are checked.
//
// The seed fixes what is drawn: the keys, the kill points, the delays and the order of the actions. A kill from
// outside lands where the runner is after its delay, which the seed does not fix.
import { afterAll, describe, expect, layer } from "@effect/vitest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Invariants from "./Invariants.ts"
import * as KillPoints from "./killPoints.ts"
import * as Processes from "./Processes.ts"
import * as Wire from "./Wire.ts"
import * as World from "./World.ts"

export interface Options {
  // the seed of the run, drawn and printed when it is not given
  readonly seed: number
  // the kills of the run, over all its rounds. 20 by default
  readonly kills: number
  // the only round to run, to replay the round a report names
  readonly round: number | undefined
}

// `STORY_CRASH_SEED`, `STORY_CRASH_KILLS` and `STORY_CRASH_ROUND`
export const optionsFromEnvironment = (environment: Record<string, string | undefined> = process.env): Options => {
  const natural = (name: string) => {
    const value = environment[name]
    if (value === undefined || value === "") return undefined
    if (!/^\d+$/.test(value)) throw new Error(`${name} is not a number: ${value}`)
    return Number(value)
  }
  return {
    seed: natural("STORY_CRASH_SEED") ?? Math.floor(Math.random() * 0x1_0000_0000),
    kills: natural("STORY_CRASH_KILLS") ?? 20,
    round: natural("STORY_CRASH_ROUND")
  }
}

// mulberry32: the same numbers for the same seed on every platform
const generator = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x1_0000_0000
  }
}

// the accounts the executions of a round are spread over
export type Layout = "one account" | "two accounts"

const sides = ["BeforeRecord", "AfterRecord"] as const

interface Round {
  readonly kills: number
  readonly log: ReadonlyArray<string>
  readonly problems: ReadonlyArray<string>
}

const round = Effect.fnUntraced(function*(
  world: World.World["Service"],
  layout: Layout,
  random: () => number
) {
  const session = yield* world.open()
  const has = (capability: World.Capability) => world.capabilities.has(capability)
  const below = (limit: number) => Math.floor(random() * limit)
  const pick = <A>(values: ReadonlyArray<A>): A => values[below(values.length)] as A
  const pause = (millis: number) => Effect.sleep(Duration.millis(below(millis)))
  const started = Date.now()
  const log: Array<string> = []
  const tell = (line: string) => void log.push(`${String(Date.now() - started).padStart(6)} ms  ${line}`)

  const keys = Array.from(
    { length: 3 + below(4) },
    (_, index) => `${layout === "two accounts" && index % 2 === 1 ? "bob/" : ""}payment-${index + 1}`
  )
  const waiting = [...keys]
  const submit = Effect.suspend(() => {
    const key = waiting.shift()
    if (key === undefined) return Effect.void
    tell(`submit ${key}`)
    return session.submit(key)
  })
  const running = Effect.fnUntraced(function*() {
    const submitted = session.keys()
    const outcomes = yield* Effect.forEach(submitted, session.outcome)
    return submitted.filter((_, index) => Option.isNone(outcomes[index] as Option.Option<World.Outcome>))
  })

  const act = Effect.fnUntraced(function*() {
    const drawn = random()
    if (drawn < 0.3) return yield* submit
    if (drawn < 0.5) {
      tell("block")
      return yield* session.produceBlock
    }
    const open = yield* running()
    if (open.length === 0) return
    const key = pick(open)
    // a cancelled transaction that a node may hold ends on a filler, which only some chains have
    if (drawn < 0.6 && has("FillSequence")) {
      tell(`cancel ${key}`)
      return yield* session.cancel(key)
    }
    if (drawn < 0.75 && has("ReplaceByFee")) {
      const attempts = (yield* session.signed(key)).filter((each) => !each.filler).length
      if (attempts === 0) return
      tell(`bump ${key} after attempt ${attempts}`)
      return yield* session.bump(key, attempts)
    }
  })

  // some executions are stored before any runner is alive
  for (let count = below(3); count > 0; count--) yield* submit

  let kills = 0
  for (let lives = 2 + below(4); lives > 0; lives--) {
    const killAt = random() < 0.6
      ? { key: pick(keys), activity: pick(KillPoints.activities), side: pick(sides) }
      : undefined
    const runner = yield* session.startRunner({ killAt })
    tell(killAt === undefined ? `runner ${runner}` : `runner ${runner}, killed ${Wire.describeKillPoint(killAt)}`)
    for (let actions = below(6); actions > 0 && session.runners().includes(runner); actions--) {
      yield* act()
      yield* pause(300)
    }
    if (session.runners().includes(runner)) {
      yield* pause(200)
      yield* session.killRunner(runner)
      tell(`runner ${runner} killed from outside`)
    } else {
      tell(`runner ${runner} died at its kill point`)
    }
    kills++
  }

  while (waiting.length > 0) yield* submit
  tell(`runner ${yield* session.startRunner()}, to the end`)
  // a block every 100 milliseconds until every execution ended: the invariants name the ones that did not
  yield* Effect.gen(function*() {
    while ((yield* running()).length > 0) {
      yield* session.produceBlock
      yield* Effect.sleep("100 millis")
    }
  }).pipe(Effect.timeoutOption("90 seconds"))
  tell("end")
  const problems = yield* Invariants.check(session, world)
  return { kills, log, problems } satisfies Round
})

// Registers the randomized run against every world, once per layout. The test prints its seed, and fails with the
// round, its seed and what happened in it when an invariant breaks.
export const run = (
  worlds: ReadonlyArray<World.Definition>,
  options: Options = optionsFromEnvironment()
): void => {
  const layouts: ReadonlyArray<Layout> = ["one account", "two accounts"]
  for (const world of worlds) {
    const title = world.disabled === undefined
      ? `random kills on ${world.name}`
      : `random kills on ${world.name} [skipped: ${world.disabled}]`
    describe.skipIf(world.disabled !== undefined)(title, { concurrent: false }, () => {
      layer(world.layer, { excludeTestServices: true })((it) => {
        for (const layout of layouts) {
          const share = Math.ceil(options.kills / layouts.length)
          it.effect(
            `keeps one transaction per business key on ${layout}`,
            (context) =>
              Effect.gen(function*() {
                const service = yield* World.World
                const began = Date.now()
                // read in the log of a run that a timeout ends
                console.log(`random kills on ${world.name}, ${layout}: seed ${options.seed}, ${share} kills to come`)
                let kills = 0
                let rounds = 0
                for (let index = options.round ?? 0; kills < share; index++) {
                  // a round has its own numbers: it is replayed alone with `STORY_CRASH_ROUND`
                  const random = generator(options.seed + Math.imul(index + 1, 0x9E3779B1) + layouts.indexOf(layout))
                  const played = yield* Effect.scoped(round(service, layout, random))
                  kills += played.kills
                  rounds++
                  if (played.problems.length > 0) {
                    return yield* Effect.die(
                      new Error(
                        [
                          `random kills on ${world.name}, ${layout}: round ${index} of seed ${options.seed} breaks`,
                          ...played.problems.map((problem) => `  ${problem}`),
                          `Replay with STORY_CRASH_SEED=${options.seed} STORY_CRASH_ROUND=${index}. The round:`,
                          ...played.log
                        ].join("\n")
                      )
                    )
                  }
                  if (options.round !== undefined) break
                }
                const line =
                  `random kills on ${world.name}, ${layout}: seed ${options.seed}, ${kills} kills in ${rounds}` +
                  ` rounds, in ${Date.now() - began} ms`
                // the seed of a run is read in the log of the job, whether the run passes or not
                console.log(line)
                yield* Effect.promise(() => context.annotate(line))
              }),
            120_000 + share * 30_000
          )
        }
      })
    })
  }
  afterAll(() => expect(Processes.leftAlive()).toStrictEqual([]))
}
