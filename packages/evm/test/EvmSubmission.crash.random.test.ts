import { run } from "@effect-blockchain/workflow/test/stories/crash/Random"
import { anvilWorld, gethWorld } from "./utils/crashWorlds.ts"

// Runners killed at random while several executions run on one account and on two, on a real node. The nightly
// workflow runs it: `STORY_CRASH_SEED` and `STORY_CRASH_KILLS` set the run, and the seed is printed.
// `packages/workflow/test/stories/README.md` tells how to replay a round
run([anvilWorld])
run([gethWorld])
