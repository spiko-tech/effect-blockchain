import * as Outage from "@effect-blockchain/workflow/test/stories/outage"
import * as Provider from "@effect-blockchain/workflow/test/stories/Provider"
import { run } from "@effect-blockchain/workflow/test/stories/runner"
import { gethWorld, providerOf } from "./utils/worlds.ts"

const provider = providerOf("GETH_RPC_URL")

// `GETH_RPC_URL=http://127.0.0.1:8545` runs the stories of a provider that fails on go-ethereum, with a proxy between
// the workflow and the node: `stories/README.md` of the workflow package tells what the proxy does
run([Provider.withProxy(gethWorld, provider)], Outage.stories)

// the errors a provider of the chain documents
run([Provider.withProxy(gethWorld, provider)], Outage.infura.map(Outage.getsThroughADocumentedError))

// the same node behind two endpoints, for the stories of a fallback
run(
  [Provider.withProxy(gethWorld, { ...provider, second: provider.upstream })],
  Outage.stories.filter((story) => story.requires.includes("TwoEndpoints"))
)
