import { stories } from "@effect-blockchain/workflow/test/stories/all"
import { run } from "@effect-blockchain/workflow/test/stories/runner"
import * as ClientStories from "./utils/clientStories.ts"
import { anvilWorld, borWorld, etherlinkWorld, gethWorld, nitroWorld, rethWorld } from "./utils/worlds.ts"

// Each world runs when its variable is set, as the header of `utils/worlds.ts` lists them:
// `ANVIL_RPC_URL=http://127.0.0.1:8545` runs the stories on Anvil. The stories every chain shares also run on the
// simulated chain in the tests of the workflow package, and a world reports as skipped, with the reason, the ones
// that require a capability its node lacks. The stories of `utils/clientStories.ts` follow them: what one client
// does differently from the others
run([anvilWorld], [...stories, ...ClientStories.anvil])
run([gethWorld], [...stories, ...ClientStories.geth])
run([rethWorld], [...stories, ...ClientStories.reth])
run([borWorld], [...stories, ...ClientStories.bor])
run([nitroWorld], [...stories, ...ClientStories.nitro])
run([etherlinkWorld], [...stories, ...ClientStories.etherlink])
