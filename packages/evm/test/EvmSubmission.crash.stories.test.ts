import { selected } from "@effect-blockchain/workflow/test/stories/crash/all"
import { run } from "@effect-blockchain/workflow/test/stories/crash/runner"
import { anvilWorld, gethWorld } from "./utils/crashWorlds.ts"

// The stories of a runner process killed with SIGKILL, on a real node: `ANVIL_RPC_URL` or `GETH_RPC_URL` names the
// node, and `WORKFLOW_POSTGRES_URL` the PostgreSQL server that holds the journal, the allocations and the hook rows.
// `STORY_CRASH_ALL` adds the stories a pull request leaves to the night.
// `packages/workflow/test/stories/README.md` tells how they are built
run([anvilWorld], selected)
run([gethWorld], selected)
