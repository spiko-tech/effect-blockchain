import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import { readdirSync, readFileSync } from "node:fs"
import { run } from "./stories/core/runner.ts"
import * as Story from "./stories/core/Story.ts"

// A domain that has nothing of a transaction: a light with a switch, and with a dimmer in some worlds
type Capability = "Switch" | "Dimmer"

class Light extends Context.Service<Light, {
  readonly name: string
  readonly capabilities: ReadonlySet<Capability>
  readonly absent: Partial<Record<Capability, string>>
  readonly brightness: () => number
  readonly set: (brightness: number) => void
}>()("test/StoryCore/Light") {}

const lightOf = (
  name: string,
  capabilities: ReadonlyArray<Capability>,
  absent: Partial<Record<Capability, string>>,
  disabled?: string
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
      }
    })
  })
})

const dimmable = lightOf("a dimmable light", ["Switch", "Dimmer"], {})
const plain = lightOf("a plain light", ["Switch"], { Dimmer: "it is wired to a switch only" })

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
    expect(files.sort()).toStrictEqual(["Story.ts", "runner.ts"])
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
