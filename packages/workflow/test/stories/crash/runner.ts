// `run` of the story core, for the worlds and the stories of a killed runner. After the stories of the file, no
// runner process may be left alive, whether they passed or not.
import { afterAll, expect } from "@effect/vitest"
import * as Core from "../core/runner.ts"
import * as Processes from "./Processes.ts"
import type * as Story from "./Story.ts"
import type * as World from "./World.ts"

export const run = (
  worlds: ReadonlyArray<World.Definition>,
  stories: ReadonlyArray<Story.Story>,
  options?: { readonly timeout?: number | undefined }
): void => {
  Core.run(worlds, stories, options)
  afterAll(() => expect(Processes.leftAlive()).toStrictEqual([]))
}
