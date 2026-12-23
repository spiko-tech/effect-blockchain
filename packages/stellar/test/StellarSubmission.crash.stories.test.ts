import { selected } from "@effect-blockchain/workflow/test/stories/crash/all"
import { run } from "@effect-blockchain/workflow/test/stories/crash/runner"
import { quickstartWorld } from "./utils/crashWorlds.ts"

// The stories of a runner process killed with SIGKILL, on the local Stellar network: `QUICKSTART_RPC_URL` names the
// node, and `WORKFLOW_POSTGRES_URL` the PostgreSQL server that holds the journal, the allocations and the hook rows.
// `STORY_CRASH_ALL` adds the stories a pull request leaves to the night.
// `packages/workflow/test/stories/README.md` tells how they are built
run([quickstartWorld], selected)
