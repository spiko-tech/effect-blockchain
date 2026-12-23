import { stories } from "@effect-blockchain/workflow/test/stories/all"
import { run } from "@effect-blockchain/workflow/test/stories/runner"
import { anvilWorld, gethWorld } from "./utils/worlds.ts"

// `ANVIL_RPC_URL=http://127.0.0.1:8545` runs the stories on Anvil and `GETH_RPC_URL=http://127.0.0.1:8545` on
// go-ethereum in dev mode. The same stories run on the simulated chain in the tests of the workflow package
run([anvilWorld, gethWorld], stories)
