// Registers every story against every world with `@effect/vitest`: one suite per world, built on the layer of the
// world, and one test per story. A world that is disabled is skipped as a whole, and a story that requires a
// capability the world lacks is reported as skipped, with the reason.
import { describe, layer } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Explore from "./Explore.ts"
import * as Story from "./Story.ts"

export const run = <Capability extends string, World>(
  worlds: ReadonlyArray<Story.Definition<Capability, World>>,
  stories: ReadonlyArray<Story.Story<Capability, World>>,
  // the timeout of one story in milliseconds: 60 seconds on a live world and 20 seconds otherwise, by default
  options: { readonly timeout?: number | undefined } = {}
): void => {
  for (const world of worlds) {
    const title = world.disabled === undefined
      ? `stories on ${world.name}`
      : `stories on ${world.name} [skipped: ${world.disabled}]`
    // the stories of a world share what its layer builds: they run one after the other
    describe.skipIf(world.disabled !== undefined)(title, { concurrent: false }, () => {
      // a live world runs in real time: its stories get no test clock
      layer(world.layer, { excludeTestServices: world.live })((it) => {
        for (const story of stories) {
          const reasons = Story.unmet(story, world)
          if (reasons.length > 0) {
            it(story.name, (context) => context.skip(reasons.join("; ")))
            continue
          }
          const failure = Story.knownFailure(story, world)
          if (failure !== undefined && (process.env.STORIES_KNOWN_FAILURES ?? "") === "") {
            const reason = `known failure: ${failure}`
            it(story.name, (context) => context.skip(reason))
            continue
          }
          it.effect(
            story.name,
            (context) =>
              story.run.pipe(
                Effect.provideService(Story.Reporter, (report) => Effect.promise(() => context.annotate(report)))
              ),
            options.timeout ?? (world.live ? 60_000 : 20_000)
          )
        }
      })
    })
  }
}

// Registers one exploration against every world: one suite per world and one test, which generates the sequences of
// `options`, read over the environment as `Explore.optionsFromEnvironment` tells. The test prints its seed and what
// it ran, and fails with the report of the first sequence that breaks an invariant
export const explore = <Capability extends string, World, Config, Session, State>(
  worlds: ReadonlyArray<Story.Definition<Capability, World>>,
  exploration: Explore.Exploration<Capability, World, Config, Session, State>,
  // `timeout`: the one of the test in milliseconds, one minute and 200 milliseconds per sequence by default
  defaults: Explore.Options & { readonly timeout?: number | undefined } = {}
): void => {
  const options = Explore.optionsFromEnvironment(defaults)
  for (const world of worlds) {
    const title = world.disabled === undefined
      ? `exploration on ${world.name}`
      : `exploration on ${world.name} [skipped: ${world.disabled}]`
    describe.skipIf(world.disabled !== undefined)(title, { concurrent: false }, () => {
      layer(world.layer, { excludeTestServices: world.live })((it) => {
        it.effect(
          exploration.name,
          (context) =>
            Effect.gen(function*() {
              const started = Date.now()
              const explored = yield* Explore.explore(exploration, world, options)
              const summary = explored._tag === "Passed"
                ? `${explored.runs} sequences, ${explored.steps} steps run and ${explored.skipped} skipped`
                : `sequence ${explored.runs} breaks an invariant`
              const line = `exploration on ${world.name}: seed ${explored.seed}, ${summary}, in ${
                Date.now() - started
              } ms`
              // the seed of a run is read in the log of the job, whether the run passes or not
              console.log([line, ...explored.leftOut.map((reason) => `  without ${reason}`)].join("\n"))
              yield* Effect.promise(() => context.annotate(line))
              if (explored._tag === "Passed") return
              return yield* Effect.die(new Error(explored.report))
            }),
          defaults.timeout ?? 60_000 + (options.runs ?? 100) * 200
        )
      })
    })
  }
}

// Registers fixed sequences, as the report of an exploration prints them, against every world: one suite per world
// and one test per sequence. A world that lacks an action of a sequence skips it with the reason, and so does a
// sequence that names a `skip`
export const replay = <Capability extends string, World, Config, Session, State>(
  worlds: ReadonlyArray<Story.Definition<Capability, World>>,
  exploration: Explore.Exploration<Capability, World, Config, Session, State>,
  cases: ReadonlyArray<{
    readonly name: string
    readonly sequence: Explore.Sequence<Config>
    // the names of the worlds the sequence was found on, every world by default
    readonly worlds?: ReadonlyArray<string> | undefined
    readonly skip?: string | undefined
  }>,
  options: { readonly timeout?: number | undefined } = {}
): void => {
  for (const world of worlds) {
    const title = world.disabled === undefined
      ? `sequences on ${world.name}`
      : `sequences on ${world.name} [skipped: ${world.disabled}]`
    describe.skipIf(world.disabled !== undefined)(title, { concurrent: false }, () => {
      layer(world.layer, { excludeTestServices: world.live })((it) => {
        const { leftOut } = Explore.actionsOf(exploration, world)
        for (const each of cases) {
          if (each.worlds !== undefined && !each.worlds.includes(world.name)) continue
          const lacking = leftOut.filter((reason) =>
            each.sequence.steps.some(([name]) => reason.startsWith(`${name}: `))
          )
          const reasons = each.skip === undefined ? lacking : [each.skip]
          if (reasons.length > 0) {
            it(each.name, (context) => context.skip(reasons.join("; ")))
            continue
          }
          it.effect(each.name, () => Explore.replay(exploration, world, each.sequence), options.timeout ?? 20_000)
        }
      })
    })
  }
}
