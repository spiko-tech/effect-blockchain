import * as Outage from "@effect-blockchain/workflow/test/stories/outage"
import * as Provider from "@effect-blockchain/workflow/test/stories/Provider"
import { run } from "@effect-blockchain/workflow/test/stories/runner"
import * as Accounts from "./utils/accounts.ts"
import { devnetUrl, devnetWorld, providerOf } from "./utils/worlds.ts"

const world = devnetWorld(Accounts.openZeppelin)
const provider = providerOf(devnetUrl)

// `STARKNET_DEVNET_DEMAND_RPC_URL=http://127.0.0.1:5051` runs the stories of a provider that fails on starknet-devnet
// in demand mode, with a proxy between the workflow and the node: `stories/README.md` of the workflow package tells
// what the proxy does. The account contract changes nothing to what a provider does: one kind is enough
run([Provider.withProxy(world, provider)], Outage.stories)

// the errors a provider of the chain documents
run([Provider.withProxy(world, provider)], Outage.infura.map(Outage.getsThroughADocumentedError))

// the same node behind two endpoints, for the stories of a fallback
run(
  [Provider.withProxy(world, { ...provider, second: provider.upstream })],
  Outage.stories.filter((story) => story.requires.includes("TwoEndpoints"))
)
