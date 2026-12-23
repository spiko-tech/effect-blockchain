import { stories } from "@effect-blockchain/workflow/test/stories/all"
import { run } from "@effect-blockchain/workflow/test/stories/core/runner"
import { timeout, validatorWorld } from "./utils/worlds.ts"

// `SOLANA_TEST_VALIDATOR_RPC_URL=http://127.0.0.1:8899` runs the shared stories on a validator started as
// `utils/worlds.ts` tells. The same stories run on the simulated chain in the tests of the workflow package. The
// ones that wait for an expiry are in `SolanaSubmission.expiry.stories.test.ts`, which runs next to this file
run([validatorWorld], stories.filter((story) => !story.requires.includes("Expiry")), { timeout })
