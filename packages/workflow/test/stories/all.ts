// every story, by behaviour family
import * as Cancellation from "./cancellation.ts"
import * as Confirmation from "./confirmation.ts"
import * as Expiry from "./expiry.ts"
import * as Failure from "./failure.ts"
import * as Lanes from "./lanes.ts"
import * as Refusal from "./refusal.ts"
import * as Replacement from "./replacement.ts"
import type * as Story from "./Story.ts"

export const stories: ReadonlyArray<Story.Story> = [
  ...Confirmation.stories,
  ...Replacement.stories,
  ...Cancellation.stories,
  ...Expiry.stories,
  ...Failure.stories,
  ...Refusal.stories,
  ...Lanes.stories
]
