// every story, by behaviour family
import * as Cancellation from "./cancellation.ts"
import * as Confirmation from "./confirmation.ts"
import * as Replacement from "./replacement.ts"
import type * as Story from "./Story.ts"

export const stories: ReadonlyArray<Story.Story> = [
  ...Confirmation.stories,
  ...Replacement.stories,
  ...Cancellation.stories
]
