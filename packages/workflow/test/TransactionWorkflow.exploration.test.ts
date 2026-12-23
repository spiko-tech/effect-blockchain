import { exploration } from "./stories/exploration/all.ts"
import { found } from "./stories/exploration/found.ts"
import * as Exploration from "./stories/exploration/World.ts"
import { explore, replay } from "./stories/runner.ts"

// Sequences of chain events and operator actions nobody wrote a story for, on the simulated chain of each lane. The
// budget of a pull request is fixed, and so is its seed: 1000 sequences per lane take about 30 seconds. The nightly job
// sets `STORY_EXPLORE_RUNS` and a `STORY_EXPLORE_SEED` that it prints: `stories/README.md` tells how to replay what
// it finds
explore(Exploration.definitions, exploration, { runs: 1000, seed: 1, steps: 30 })

// the sequences found so far, on every lane that has their actions
replay(Exploration.definitions, exploration, found)
