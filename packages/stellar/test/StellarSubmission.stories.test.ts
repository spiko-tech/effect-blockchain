import { stories } from "@effect-blockchain/workflow/test/stories/all"
import { run } from "@effect-blockchain/workflow/test/stories/core/runner"
import * as Answers from "./stories/answers.ts"
import * as Queue from "./stories/queue.ts"
import { quickstartWorld } from "./utils/worlds.ts"

// `QUICKSTART_RPC_URL=http://127.0.0.1:8000/rpc` runs the shared stories of the workflow and the stories only Stellar
// has on a local network, and `QUICKSTART_ADMIN_URL=http://127.0.0.1:11626` adds the ones that keep a transaction in
// the queue of the validator. `utils/quickstart.ts` tells how to start the node
run([quickstartWorld], [...stories, ...Queue.stories, ...Answers.stories])
