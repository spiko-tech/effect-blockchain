import { run } from "@effect-blockchain/workflow/test/stories/core/runner"
import { secondNodeStories } from "./utils/stories.ts"
import { validatorWorld } from "./utils/worlds.ts"

// The stories of a second node, which does not vote and started from a snapshot of the validator: `utils/worlds.ts`
// lists its variables, and a story is skipped without them. `SolanaSubmission.seed.test.ts` runs before that node
// starts
run([validatorWorld], secondNodeStories, { timeout: 180_000 })
