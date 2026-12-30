// every process-kill story
import * as Frozen from "./frozen.ts"
import * as KillPoints from "./killPoints.ts"
import * as Lease from "./lease.ts"
import * as Restarts from "./restarts.ts"
import type * as Story from "./Story.ts"

export const stories: ReadonlyArray<Story.Story> = [
  ...KillPoints.stories,
  ...Restarts.stories,
  ...Frozen.stories,
  ...Lease.stories
]

// The stories of a pull request: a kill after the work of each activity and before its record, the restarts and the
// runners that stop and run again.
// `STORY_CRASH_ALL` adds the kills after each record, which the nightly workflow runs
export const selected: ReadonlyArray<Story.Story> = process.env.STORY_CRASH_ALL === undefined
  ? [...KillPoints.unrecorded, ...Restarts.stories, ...Frozen.stories, ...Lease.unrecorded]
  : stories
