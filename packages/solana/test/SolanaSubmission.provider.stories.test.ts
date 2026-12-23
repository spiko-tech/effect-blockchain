import { run } from "@effect-blockchain/workflow/test/stories/core/runner"
import * as Outage from "@effect-blockchain/workflow/test/stories/outage"
import * as Provider from "@effect-blockchain/workflow/test/stories/Provider"
import { provider, timeout, validatorWorld } from "./utils/worlds.ts"

// `SOLANA_TEST_VALIDATOR_RPC_URL=http://127.0.0.1:8899` runs the stories of a provider that fails on the validator,
// with a proxy between the workflow and the node: `stories/README.md` of the workflow package tells what the proxy
// does. A transaction takes seconds to be final on the validator: the stories that tell another one again with one
// value changed are left out
run([Provider.withProxy(validatorWorld, provider)], [
  ...Outage.withoutTwins,
  // What Helius answers above the rate limit of a plan, "Error response shape" of its documentation
  Outage.getsThroughADocumentedError({
    provider: "Helius",
    what: "its rate limit",
    source: "https://www.helius.dev/docs/billing/rate-limits",
    status: 429,
    error: { code: -32005, message: "Too many requests" }
  })
], { timeout })

// the same validator behind two endpoints, for the stories of a fallback
run(
  [Provider.withProxy(validatorWorld, { ...provider, second: provider.upstream })],
  Outage.stories.filter((story) => story.requires.includes("TwoEndpoints")),
  { timeout }
)
