// Registers every story against every world with `@effect/vitest`: one suite per world, built on the layer of the
// world, and one test per story. A world that is disabled is skipped as a whole, and a story that requires a
// capability the world lacks is reported as skipped, with the reason.
import { describe, layer } from "@effect/vitest"
import * as Effect from "effect/Effect"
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
