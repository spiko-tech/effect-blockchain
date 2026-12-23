import { run } from "@effect-blockchain/workflow/test/stories/crash/Random"
import { quickstartWorld } from "./utils/crashWorlds.ts"

// Runners killed at random while several executions wait for one leased account, and for two, on the local Stellar
// network. The nightly workflow runs it: `STORY_CRASH_SEED` and `STORY_CRASH_KILLS` set the run, and the seed is
// printed. `packages/workflow/test/stories/README.md` tells how to replay a round
run([quickstartWorld])
