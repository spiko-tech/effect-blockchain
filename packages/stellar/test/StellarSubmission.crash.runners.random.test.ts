import { run } from "@effect-blockchain/workflow/test/stories/crash/RandomRunners"
import { quickstartWorld } from "./utils/crashWorlds.ts"

// Runners that join, stop, are killed and stop running for a while, at random, while several executions wait for
// one leased account, and for two, on the local Stellar network. The nightly workflow runs it: `STORY_CRASH_SEED`,
// `STORY_CRASH_EVENTS` and `STORY_CRASH_RUNNERS` set the run, and the seed is printed.
// `packages/workflow/test/stories/README.md` tells how to replay a round
run([quickstartWorld])
