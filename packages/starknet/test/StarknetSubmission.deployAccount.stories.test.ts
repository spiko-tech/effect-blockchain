import { run } from "@effect-blockchain/workflow/test/stories/runner"
import * as Accounts from "./utils/accounts.ts"
import { stories } from "./utils/deploymentStories.ts"
import { devnetDeploymentWorld, madaraDeploymentWorld, modelDeploymentWorld } from "./utils/worlds.ts"

// The account classes `prepare` supports: the node estimates their `DEPLOY_ACCOUNT`. It cannot estimate the one of a
// Braavos account, see `StarknetSubmission.makeDeployAccount`
const kinds = [Accounts.openZeppelin, Accounts.argent040, Accounts.argent050]

run(
  [
    modelDeploymentWorld,
    ...kinds.map((kind) => devnetDeploymentWorld(kind)),
    ...kinds.map((kind) => madaraDeploymentWorld(kind))
  ],
  stories
)
