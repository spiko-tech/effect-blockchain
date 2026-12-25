import { describe, expect, it } from "@effect/vitest"
import * as Arbitrary from "effect/Arbitrary"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import { readdirSync, readFileSync } from "node:fs"
import * as Explore from "./stories/core/Explore.ts"
import { explore, replay, run } from "./stories/core/runner.ts"
import * as Story from "./stories/core/Story.ts"

// A domain that has nothing of a transaction: a light with a switch, and with a dimmer in some worlds
type Capability = "Switch" | "Dimmer"

class Light extends Context.Service<Light, {
  readonly name: string
  readonly capabilities: ReadonlySet<Capability>
  readonly absent: Partial<Record<Capability, string>>
  readonly brightness: () => number
  readonly set: (brightness: number) => void
  // what its dimmer gives back, when the light is switched on, of the level it was left at
  readonly remembered: (level: number) => number
}>()("test/StoryCore/Light") {}

const lightOf = (
  name: string,
  capabilities: ReadonlyArray<Capability>,
  absent: Partial<Record<Capability, string>>,
  disabled?: string,
  remembered: (level: number) => number = (level) => level
): Story.Definition<Capability, Light> => ({
  name,
  capabilities: new Set(capabilities),
  absent,
  live: false,
  disabled,
  layer: Layer.sync(Light, () => {
    let brightness = 0
    return Light.of({
      name,
      capabilities: new Set(capabilities),
      absent,
      brightness: () => brightness,
      set: (value) => {
        brightness = value
      },
      remembered
    })
  })
})

const dimmable = lightOf("a dimmable light", ["Switch", "Dimmer"], {})
const plain = lightOf("a plain light", ["Switch"], { Dimmer: "it is wired to a switch only" })
// the planted bug: its dimmer gives back twice a level above 50%
const faulty = lightOf(
  "a dimmable light with a faulty memory",
  ["Switch", "Dimmer"],
  {},
  undefined,
  (level) => level > 50 ? level * 2 : level
)

// the vocabulary of the domain, on the cursor of the core
const make = Effect.gen(function*() {
  const light = yield* Light
  const { atTheEnd, need, step, steps } = yield* Story.make(light)
  atTheEnd(() => light.brightness() === 0 ? [] : [`the light is left on at ${light.brightness()}%`])
  return {
    atTheEnd,
    steps,
    given: { aLightThatIsOn: () => step("given", "a light that is on", Effect.sync(() => light.set(100))) },
    when: {
      itIsSwitchedOff: () => step("when", "it is switched off", Effect.sync(() => light.set(0))),
      itIsDimmedTo: (percent: number) =>
        step(
          "when",
          `it is dimmed to ${percent}%`,
          Effect.andThen(need("Dimmer"), Effect.sync(() => light.set(percent)))
        )
    },
    // oxlint-disable-next-line unicorn/no-thenable
    then: {
      itShines: (percent: number) =>
        step("then", `it shines at ${percent}%`, Effect.sync(() => expect(light.brightness()).toBe(percent)))
    }
  }
})

// the message a story fails with, and what its reporter received
const failureOf = (story: Effect.Effect<void, never, Light | Scope.Scope>, world = dimmable) =>
  Effect.gen(function*() {
    const reports: Array<string> = []
    const exit = yield* story.pipe(
      Effect.scoped,
      Effect.provideService(Story.Reporter, (report) => Effect.sync(() => void reports.push(report))),
      Effect.provide(world.layer),
      Effect.exit
    )
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
    return { message: error instanceof Error ? error.message : undefined, reports }
  })

describe("the story core", () => {
  it("imports only effect, @effect/vitest, vitest and its own files", () => {
    const directory = new URL("./stories/core/", import.meta.url)
    const files = readdirSync(directory)
    expect(files.sort()).toStrictEqual(["Explore.ts", "Story.ts", "runner.ts"])
    const imports = files.flatMap((file) =>
      [...readFileSync(new URL(file, directory), "utf8").matchAll(/from "([^"]+)"/g)].map(([, source]) => source)
    )
    expect(imports.length).toBeGreaterThan(0)
    expect(imports.filter((source) => !/^(effect\/|@effect\/vitest$|vitest$|\.\/)/.test(source ?? ""))).toStrictEqual(
      []
    )
  })

  it("names each capability a world lacks, with the reason", () => {
    expect(Story.unmet({ requires: ["Switch"] }, plain)).toStrictEqual([])
    expect(Story.unmet({ requires: ["Switch", "Dimmer"] }, plain)).toStrictEqual([
      "a plain light lacks Dimmer: it is wired to a switch only"
    ])
    expect(Story.unmet({ requires: ["Dimmer"] }, { ...plain, absent: {} })).toStrictEqual([
      "a plain light lacks Dimmer: no reason given"
    ])
  })

  it.effect("records the sentence of each step under its kind", () =>
    Effect.gen(function*() {
      const { given, steps, then, when } = yield* make
      yield* given.aLightThatIsOn()
      yield* when.itIsDimmedTo(40)
      yield* then.itShines(40)
      yield* when.itIsSwitchedOff()
      expect(steps()).toStrictEqual([
        "given a light that is on",
        "when it is dimmed to 40%",
        "then it shines at 40%",
        "when it is switched off"
      ])
    }).pipe(Effect.provide(dimmable.layer)))

  it.effect("reports the steps run and the step that failed, and skips the end checks", () =>
    Effect.gen(function*() {
      const { message, reports } = yield* failureOf(Effect.gen(function*() {
        const { given, then, when } = yield* make
        yield* given.aLightThatIsOn()
        yield* when.itIsDimmedTo(40)
        yield* then.itShines(100)
        yield* when.itIsSwitchedOff()
      }))
      const steps = [
        "Steps of the story:",
        "  + given a light that is on",
        "  + when it is dimmed to 40%",
        "  x then it shines at 100%"
      ].join("\n")
      expect(message?.startsWith(`${steps}\n\n`)).toBe(true)
      expect(message).toContain("expected 40 to be 100")
      // the light is left on, and the failure reports only itself
      expect(reports).toStrictEqual([steps])
    }))

  it.effect("fails at the end with the lines of every end check, in the order they were registered", () =>
    Effect.gen(function*() {
      const { message, reports } = yield* failureOf(Effect.gen(function*() {
        const { atTheEnd, given } = yield* make
        atTheEnd(() => ["nobody paid the bill", "the meter still runs"])
        atTheEnd(() => [])
        yield* given.aLightThatIsOn()
      }))
      const text = [
        "The story ends with work it did not account for:",
        "  - the light is left on at 100%",
        "  - nobody paid the bill",
        "  - the meter still runs",
        "",
        "Steps of the story:",
        "  + given a light that is on"
      ].join("\n")
      expect(message).toBe(text)
      expect(reports).toStrictEqual([text])
    }))

  it.effect("refuses a step whose capability the world lacks", () =>
    Effect.gen(function*() {
      const { message } = yield* failureOf(
        Effect.gen(function*() {
          const { given, when } = yield* make
          yield* given.aLightThatIsOn()
          yield* when.itIsDimmedTo(40)
        }),
        plain
      )
      expect(message).toContain("  x when it is dimmed to 40%")
      expect(message).toContain("a plain light lacks Dimmer: the story must list it in `requires`")
    }))
})

// The runner, on the same domain: three tests pass, the dimmer story is reported as skipped on the plain light with
// the reason, and the disabled world is skipped as a whole
run<Capability, Light>(
  [dimmable, plain, lightOf("a light in another room", ["Switch"], {}, "its door is locked")],
  [
    Story.story(
      "switches a light off",
      { requires: ["Switch"] },
      Effect.gen(function*() {
        const { given, then, when } = yield* make
        yield* given.aLightThatIsOn()
        yield* when.itIsSwitchedOff()
        yield* then.itShines(0)
      })
    ),
    Story.story(
      "dims a light, then switches it off",
      { requires: ["Switch", "Dimmer"] },
      Effect.gen(function*() {
        const { given, then, when } = yield* make
        yield* given.aLightThatIsOn()
        yield* when.itIsDimmedTo(40)
        yield* then.itShines(40)
        yield* when.itIsSwitchedOff()
      })
    )
  ]
)

// The exploration, on the same domain: a lamp is a light with a switch, and with a dimmer that remembers its level
// while the light is off. Each sequence has its own lamp
interface Lamp {
  on: boolean
  // the level of the dimmer, which the light shines at when it is on
  level: number
  brightness: number
  readonly remembered: (level: number) => number
  // every action run on the lamp, for the tests that compare two explorations
  readonly log: Array<string>
}

type LampState = Pick<Lamp, "on" | "level" | "brightness">

const lampAction = Explore.action<Capability, Lamp, LampState>()

const percent = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })))

// `fuse`: the exploration also has an action that fails
const lamps = (options: { readonly fuse?: boolean; readonly log?: Array<string> } = {}): Explore.Exploration<
  Capability,
  Light,
  { readonly on: boolean },
  Lamp,
  LampState
> => ({
  name: "a lamp shines as its switch and its dimmer say",
  config: Arbitrary.schema(Schema.Struct({ on: Schema.Boolean })),
  given: (config) => [config.on ? "a light that is on" : "a light that is off"],
  open: (config) =>
    Effect.map(Light, (light) => ({
      on: config.on,
      level: 50,
      brightness: config.on ? 50 : 0,
      remembered: light.remembered,
      log: options.log ?? []
    })),
  observe: (lamp) => Effect.sync(() => ({ on: lamp.on, level: lamp.level, brightness: lamp.brightness })),
  actions: [
    lampAction({
      name: "switch on",
      requires: ["Switch"],
      args: Arbitrary.Constant(null),
      sentence: () => "it is switched on",
      enabled: (state) => !state.on,
      run: (lamp) =>
        Effect.sync(() => {
          lamp.log.push("switch on")
          if (lamp.on) throw new Error("a light that is on was switched on")
          lamp.on = true
          lamp.brightness = lamp.remembered(lamp.level)
        })
    }),
    lampAction({
      name: "switch off",
      requires: ["Switch"],
      args: Arbitrary.Constant(null),
      sentence: () => "it is switched off",
      enabled: (state) => state.on,
      run: (lamp) =>
        Effect.sync(() => {
          lamp.log.push("switch off")
          lamp.on = false
          lamp.brightness = 0
        })
    }),
    lampAction({
      name: "dim",
      requires: ["Dimmer"],
      args: percent,
      weight: 2,
      sentence: (level) => `it is dimmed to ${level}%`,
      run: (lamp, level) =>
        Effect.sync(() => {
          lamp.log.push(`dim ${level}`)
          lamp.level = level
          if (lamp.on) lamp.brightness = level
        })
    }),
    ...(options.fuse === true
      ? [lampAction({
        name: "blow the fuse",
        args: Arbitrary.Constant(null),
        sentence: () => "its fuse blows",
        enabled: (state) => state.on && state.level < 10,
        run: () => Effect.die(new Error("the fuse blew"))
      })]
      : [])
  ],
  invariants: [
    {
      sentence: "a light shines between 0% and 100%",
      check: (state) =>
        state.brightness >= 0 && state.brightness <= 100 ? [] : [`the light shines at ${state.brightness}%`]
    },
    {
      sentence: "a light that is off is dark",
      check: (state) =>
        state.on || state.brightness === 0 ? [] : [`the light is off and shines at ${state.brightness}%`]
    },
    {
      sentence: "the light is off once the room is left",
      holds: "atTheEnd",
      check: (state) => state.on ? ["the light is on"] : []
    }
  ],
  rest: {
    sentence: "the room is left",
    run: (lamp) =>
      Effect.sync(() => {
        lamp.on = false
        lamp.brightness = 0
      })
  }
})

describe("the exploration of the story core", () => {
  it.effect("plays the sequences of a seed, the same ones each time, and skips a step whose precondition fails", () =>
    Effect.gen(function*() {
      const first: Array<string> = []
      const second: Array<string> = []
      const other: Array<string> = []
      const passed = yield* Explore.explore(lamps({ log: first }), dimmable, { runs: 200, seed: 7 })
      const again = yield* Explore.explore(lamps({ log: second }), dimmable, { runs: 200, seed: 7 })
      yield* Explore.explore(lamps({ log: other }), dimmable, { runs: 200, seed: 8 })
      expect(passed).toMatchObject({ _tag: "Passed", seed: 7, runs: 200, leftOut: [] })
      expect(again).toStrictEqual(passed)
      expect(second).toStrictEqual(first)
      expect(other).not.toStrictEqual(first)
      // `switch on` throws on a light that is on: no step ran against its precondition
      if (passed._tag !== "Passed") return
      expect(passed.steps).toBe(first.length)
      expect(passed.steps).toBeGreaterThan(1000)
      expect(passed.skipped).toBeGreaterThan(100)
    }).pipe(Effect.provide(dimmable.layer)))

  it.effect("draws a random seed when asked, and answers it", () =>
    Effect.gen(function*() {
      const first = yield* Explore.explore(lamps(), dimmable, { runs: 5, seed: "random" })
      const second = yield* Explore.explore(lamps(), dimmable, { runs: 5, seed: "random" })
      expect(first._tag).toBe("Passed")
      expect(Number.isSafeInteger(first.seed)).toBe(true)
      expect(second.seed).not.toBe(first.seed)
    }).pipe(Effect.provide(dimmable.layer)))

  it.effect("explores without the actions whose capability the world lacks, and says why", () =>
    Effect.gen(function*() {
      const log: Array<string> = []
      const passed = yield* Explore.explore(lamps({ log }), plain, { runs: 50 })
      expect(passed).toMatchObject({
        _tag: "Passed",
        leftOut: ["dim: a plain light lacks Dimmer: it is wired to a switch only"]
      })
      expect(log.length).toBeGreaterThan(0)
      expect(log.filter((entry) => entry.startsWith("dim"))).toStrictEqual([])
    }).pipe(Effect.provide(plain.layer)))

  // the fixed test a report prints, pasted here
  const counterexample = {
    config: { on: false },
    steps: [
      ["dim", 51],
      ["switch on", null]
    ]
  } as const

  it.effect("finds the planted bug, shrinks its sequence and reports it as a story that can be replayed", () =>
    Effect.gen(function*() {
      const found = yield* Explore.explore(lamps(), faulty, { runs: 200, seed: 7 })
      if (found._tag !== "Failed") return expect(found._tag).toBe("Failed")
      // the shortest sequence, with the lowest level that triggers the bug
      expect(found.sequence).toStrictEqual(counterexample)
      expect(found.failure).toStrictEqual({
        _tag: "BrokenInvariant",
        sentence: "a light shines between 0% and 100%",
        problems: ["the light shines at 102%"]
      })
      expect(found.report).toBe([
        "The exploration of a lamp shines as its switch and its dimmer say on a dimmable light with a faulty memory " +
        "found a sequence that breaks an invariant.",
        "",
        "Steps of the story:",
        "  + given a light that is off",
        "  + when it is dimmed to 51%",
        "  + when it is switched on",
        "",
        "Broken invariant: a light shines between 0% and 100%",
        "  - the light shines at 102%",
        "",
        `Found by sequence ${found.runs} of seed 7, and shrunk ${found.shrinks} times from ` +
        `${found.report.match(/from (\d+) steps/)?.[1]} steps.`,
        `Replay: ${found.replay}`,
        "As a fixed test:",
        "{",
        "  config: { on: false },",
        "  steps: [",
        "    [\"dim\", 51],",
        "    [\"switch on\", null]",
        "  ]",
        "}"
      ].join("\n"))
      expect(found.shrinks).toBeGreaterThan(0)

      // the line carries the longest sequence and the seed in front of the token, which is not read
      expect(found.replay.startsWith("30/7/")).toBe(true)
      // the `Replay` line of the report plays the shrunk sequence alone, with its own seed and longest sequence
      const replayed = yield* Explore.explore(lamps(), faulty, { replay: found.replay, runs: 1, seed: 99 })
      expect(replayed).toMatchObject({ _tag: "Failed", seed: 7, sequence: found.sequence, failure: found.failure })
      // the same seed finds the same sequence
      expect(yield* Explore.explore(lamps(), faulty, { runs: 200, seed: 7 })).toStrictEqual(found)
      // a seed below zero is carried as it is
      const negative = yield* Explore.explore(lamps(), faulty, { runs: 500, seed: -7 })
      if (negative._tag !== "Failed") return expect(negative._tag).toBe("Failed")
      expect(negative.replay.startsWith("30/-7/")).toBe(true)
      expect(yield* Explore.explore(lamps(), faulty, { replay: negative.replay })).toMatchObject({
        _tag: "Failed",
        seed: -7,
        sequence: negative.sequence
      })
      // a token alone is not a `Replay` line: nothing is read from inside it
      const token = found.replay.slice("30/7/".length)
      const exit = yield* Effect.exit(Explore.explore(lamps(), faulty, { replay: token }))
      expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain("is not the `Replay` line of a report")
    }).pipe(Effect.provide(faulty.layer)))

  it.effect("replays a fixed sequence: it fails with its story where the bug is, and passes where it is not", () =>
    Effect.gen(function*() {
      const exit = yield* Effect.exit(Explore.replay(lamps(), faulty, counterexample))
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
      expect(error instanceof Error ? error.message : undefined).toBe([
        "Steps of the story:",
        "  + given a light that is off",
        "  + when it is dimmed to 51%",
        "  + when it is switched on",
        "",
        "Broken invariant: a light shines between 0% and 100%",
        "  - the light shines at 102%"
      ].join("\n"))
      yield* Explore.replay(lamps(), dimmable, counterexample).pipe(Effect.provide(dimmable.layer))
      const { played, story } = yield* Explore.tell(lamps(), dimmable, counterexample).pipe(
        Effect.provide(dimmable.layer)
      )
      expect(played.failure).toBeUndefined()
      expect(story).toBe([
        "Steps of the story:",
        "  + given a light that is off",
        "  + when it is dimmed to 51%",
        "  + when it is switched on",
        "  + when the room is left"
      ].join("\n"))
    }).pipe(Effect.provide(faulty.layer)))

  it.effect("fails a fixed sequence whose step no longer applies, and one that names no action", () =>
    Effect.gen(function*() {
      const stale = yield* Explore.tell(lamps(), dimmable, { config: { on: true }, steps: [["switch on", null]] })
      expect(stale.played.failure).toStrictEqual({
        _tag: "FailedStep",
        sentence: "when it is switched on",
        problems: ["its precondition does not hold: the sequence no longer applies"]
      })
      expect(stale.story).toContain("  x when it is switched on")
      const unknown = yield* Explore.tell(lamps(), plain, { config: { on: true }, steps: [["dim", 10]] })
      expect(unknown.played.failure?.problems).toStrictEqual(["a plain light has no action named dim"])
    }).pipe(Effect.provide(dimmable.layer)))

  it.effect("reports a step that fails as the end of its story", () =>
    Effect.gen(function*() {
      const found = yield* Explore.explore(lamps({ fuse: true }), dimmable, { runs: 300, seed: 3 })
      if (found._tag !== "Failed") return expect(found._tag).toBe("Failed")
      expect(found.failure).toStrictEqual({
        _tag: "FailedStep",
        sentence: "when its fuse blows",
        problems: ["the fuse blew"]
      })
      expect(found.report).toContain("  x when its fuse blows\n\nFailed step: when its fuse blows\n  - the fuse blew")
      // a light that is on, dimmed under 10%: one step when the light starts on
      expect(found.sequence.steps.map(([name]) => name)).toStrictEqual(["dim", "blow the fuse"])
    }).pipe(Effect.provide(dimmable.layer)))

  it.effect("checks at the end the invariants that hold once the world is at rest", () =>
    Effect.gen(function*() {
      const restless = { ...lamps(), rest: undefined }
      const found = yield* Explore.explore(restless, dimmable, { runs: 50, seed: 1 })
      if (found._tag !== "Failed") return expect(found._tag).toBe("Failed")
      expect(found.failure.sentence).toBe("the light is off once the room is left")
      // a boolean shrinks to `false`: the light starts off, and one step switches it on
      expect(found.sequence).toStrictEqual({ config: { on: false }, steps: [["switch on", null]] })
    }).pipe(Effect.provide(dimmable.layer)))

  it("refuses two actions of one name", () => {
    const [first] = lamps().actions
    expect(() => Explore.actionsOf({ ...lamps(), actions: [first!, first!] }, dimmable)).toThrow(
      "two actions of a lamp shines as its switch and its dimmer say are named switch on"
    )
  })

  it("reads its options from the environment, over the defaults", () => {
    expect(Explore.optionsFromEnvironment({ runs: 5, seed: 3, steps: 10 }, {})).toStrictEqual({
      runs: 5,
      seed: 3,
      steps: 10,
      shrinks: undefined,
      replay: undefined
    })
    expect(
      Explore.optionsFromEnvironment({ runs: 5, seed: 3 }, {
        STORY_EXPLORE_RUNS: "5000",
        STORY_EXPLORE_SEED: "random",
        STORY_EXPLORE_STEPS: "40",
        STORY_EXPLORE_REPLAY: "30/7/[0,\"7\",1,2,[],\"ReturnedFalse\"]"
      })
    ).toStrictEqual({
      runs: 5000,
      seed: "random",
      steps: 40,
      shrinks: undefined,
      replay: "30/7/[0,\"7\",1,2,[],\"ReturnedFalse\"]"
    })
    expect(Explore.optionsFromEnvironment({}, { STORY_EXPLORE_SEED: "42" }).seed).toBe(42)
    expect(() => Explore.optionsFromEnvironment({}, { STORY_EXPLORE_RUNS: "many" })).toThrow(
      "STORY_EXPLORE_RUNS is not a natural number: many"
    )
  })

  it("prints a sequence as the source of a fixed test", () => {
    expect(Explore.print({ key: "a/b", "fee-cap": BigInt(5), none: undefined, list: [1, null, true] })).toBe(
      "{ key: \"a/b\", \"fee-cap\": BigInt(\"5\"), none: undefined, list: [1, null, true] }"
    )
    expect(Explore.printSequence({ config: {}, steps: [] })).toBe("{\n  config: {},\n  steps: [\n  ]\n}")
  })
})

// The runner, on the same domain: the exploration passes on the two lights without a bug, with the dimmer left out
// on the plain one, and the disabled world is skipped as a whole
explore<Capability, Light, { readonly on: boolean }, Lamp, LampState>(
  [dimmable, plain, lightOf("a light in another room", ["Switch"], {}, "its door is locked")],
  lamps(),
  { runs: 50 }
)

// the fixed sequences of the runner: one test per sequence and per world, skipped on the light that has no dimmer
replay<Capability, Light, { readonly on: boolean }, Lamp, LampState>([dimmable, plain], lamps(), [
  {
    name: "a light dimmed and switched on",
    sequence: { config: { on: false }, steps: [["dim", 51], ["switch on", null]] }
  },
  {
    name: "a sequence kept for a bug that is not fixed yet",
    sequence: { config: { on: false }, steps: [["switch on", null]] },
    skip: "the reason it is skipped for"
  }
])
