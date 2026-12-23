import { run } from "@effect-blockchain/workflow/test/stories/core/runner"
import { stories } from "./utils/stories.ts"
import { timeout, validatorWorld } from "./utils/worlds.ts"

// The stories only a Solana node can tell, on the validator of `SOLANA_TEST_VALIDATOR_RPC_URL`. The one that waits for
// the status cache to forget a transaction lasts about 45 seconds
run([validatorWorld], stories, { timeout })
