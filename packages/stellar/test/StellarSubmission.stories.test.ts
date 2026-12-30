import { stories } from "@effect-blockchain/workflow/test/stories/all"
import { run } from "@effect-blockchain/workflow/test/stories/core/runner"
import * as Answers from "./stories/answers.ts"
import * as FeePayer from "./stories/feePayer.ts"
import * as Queue from "./stories/queue.ts"
import { feePayerWorld, quickstartWorld } from "./utils/worlds.ts"

const all = [...stories, ...Queue.stories, ...Answers.stories, ...FeePayer.stories]

// The stories that wait for the 12 ledgers of an expiry, for a validator to drop a transaction or for the 10 ledgers
// of its ban, to end on a path another story of the fee payer world already takes: `signs again with a later bound`
// reads the expiry of a fee bump and signs the next one. They add 90 seconds to the world, which
// `QUICKSTART_FEE_PAYER_ALL=1` runs in full
const WAITS: ReadonlyArray<string> = [
  "treats a second broadcast of a fee bump that is in a ledger as a success, whatever the node answers",
  "cancels on a Lease lane while an attempt can still land: it is observed until it expires, and nothing is signed",
  "signs again at the same sequence once its attempt expired, and the new attempt lands",
  "abandons on a Lease lane a transaction that expired and may sign no further attempt",
  "sends a transaction the validator dropped again until the node takes it, and signs again when no ledger does",
  "stops replacing at the fee cap, then signs again at the same fee once the attempt expired"
]
for (const name of WAITS) {
  if (!all.some((story) => story.name === name)) throw new Error(`no story is named "${name}"`)
}
const withAFeePayer = (process.env.QUICKSTART_FEE_PAYER_ALL ?? "") === ""
  ? all.filter(({ name }) => !WAITS.includes(name))
  : all

// `QUICKSTART_RPC_URL=http://127.0.0.1:8000/rpc` runs the shared stories of the workflow and the stories only Stellar
// has on a local network, and `QUICKSTART_ADMIN_URL=http://127.0.0.1:11626` adds the ones that keep a transaction in
// the queue of the validator. `utils/quickstart.ts` tells how to start the node. The second world runs them for an
// account whose fees another account pays
run([quickstartWorld], all)
run([feePayerWorld], withAFeePayer)
