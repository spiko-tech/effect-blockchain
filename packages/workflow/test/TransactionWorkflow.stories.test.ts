import { stories } from "./stories/all.ts"
import { run } from "./stories/runner.ts"
import * as SimulatedWorld from "./stories/SimulatedWorld.ts"

// one world per lane: each story runs on the lanes that have what it requires
run(SimulatedWorld.definitions, stories)

// the same lanes on a chain that closes its blocks by itself: the stories that do not require `ManualBlocks`
run(SimulatedWorld.selfMining, stories)
