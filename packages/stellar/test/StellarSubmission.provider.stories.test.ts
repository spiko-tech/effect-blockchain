import { run } from "@effect-blockchain/workflow/test/stories/core/runner"
import { stories } from "@effect-blockchain/workflow/test/stories/outage"
import * as Provider from "@effect-blockchain/workflow/test/stories/Provider"
import { provider, quickstartWorld } from "./utils/worlds.ts"

// `QUICKSTART_RPC_URL=http://127.0.0.1:8000/rpc` runs the stories of a provider that fails on a local network, with a
// proxy between the workflow and Stellar RPC: `stories/README.md` of the workflow package tells what the proxy does.
// No story of `Outage.getsThroughADocumentedError` runs here: no public documentation of a Stellar RPC provider was
// found that gives the error object of its rate limit
run([Provider.withProxy(quickstartWorld, provider)], stories)

// the same node behind two endpoints, for the stories of a fallback
run(
  [Provider.withProxy(quickstartWorld, { ...provider, second: provider.upstream })],
  stories.filter((story) => story.requires.includes("TwoEndpoints"))
)
