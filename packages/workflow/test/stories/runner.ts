// `run` of the story core, for the worlds and the stories of the transaction workflow.
import * as Core from "./core/runner.ts"
import type * as Story from "./Story.ts"
import type * as World from "./World.ts"

export const run: (
  worlds: ReadonlyArray<World.Definition>,
  stories: ReadonlyArray<Story.Story>,
  options?: { readonly timeout?: number | undefined }
) => void = Core.run

// `explore` of the story core, registered as one test per world
export const explore = Core.explore

// `replay` of the story core, registered as one test per fixed sequence and per world
export const replay = Core.replay
