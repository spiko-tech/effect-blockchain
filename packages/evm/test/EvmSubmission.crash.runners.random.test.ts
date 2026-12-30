import { run } from "@effect-blockchain/workflow/test/stories/crash/RandomRunners"
import { anvilWorld, gethWorld } from "./utils/crashWorlds.ts"

// Runners that join, stop, are killed and stop running for a while, at random, while several executions run on one
// account and on two, on a real node. The nightly workflow runs it: `STORY_CRASH_SEED`, `STORY_CRASH_EVENTS` and
// `STORY_CRASH_RUNNERS` set the run, and the seed is printed. `packages/workflow/test/stories/README.md` tells how
// to replay a round
run([anvilWorld])
run([gethWorld])
