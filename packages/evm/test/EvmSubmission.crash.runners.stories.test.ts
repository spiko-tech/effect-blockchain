import { run } from "@effect-blockchain/workflow/test/stories/crash/runner"
import * as SeveralRunners from "@effect-blockchain/workflow/test/stories/crash/severalRunners"
import { anvilWorld, gethWorld } from "./utils/crashWorlds.ts"

// The stories of several runner processes that arrive and leave on one PostgreSQL while executions are in flight on
// a real node: a rolling deployment, a scale up and down, every runner killed at once and a runner that dies again
// and again. `STORY_CRASH_ALL` adds the stories a pull request leaves to the night.
// `packages/workflow/test/stories/README.md` tells how they are built
const stories = process.env.STORY_CRASH_ALL === undefined ? SeveralRunners.selected : SeveralRunners.stories

run([anvilWorld], stories, { timeout: SeveralRunners.timeout })
run([gethWorld], stories, { timeout: SeveralRunners.timeout })
