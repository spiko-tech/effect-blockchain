import { stories } from "@effect-blockchain/workflow/test/stories/all"
import { run } from "@effect-blockchain/workflow/test/stories/core/runner"
import { timeout, validatorWorld } from "./utils/worlds.ts"

// The shared stories that wait for the expiry of an attempt, on the validator of `SOLANA_TEST_VALIDATOR_RPC_URL`: the
// 150 blocks of a blockhash and the slots that finalize the last one, about 25 seconds a story at 16 ticks per slot
run([validatorWorld], stories.filter((story) => story.requires.includes("Expiry")), { timeout })
