import { stories } from "./stories/all.ts"
import { run } from "./stories/runner.ts"
import * as SimulatedWorld from "./stories/SimulatedWorld.ts"

run([SimulatedWorld.definition], stories)
