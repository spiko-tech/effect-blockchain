import { stories } from "@effect-blockchain/workflow/test/stories/all"
import { run } from "@effect-blockchain/workflow/test/stories/runner"
import * as Accounts from "./utils/accounts.ts"
import {
  keepsTheAttemptWhenThePoolRefusesEveryReplacement,
  leavesAGapWhenTheNodeRefusesTheFiller,
  waitsWhenTheNodeDropsTheFillerTheAccountRefuses
} from "./utils/stories.ts"
import { devnetWorld, madaraWorld, modelWorld, modelWorldRefusingNoCall, transferOfNothing } from "./utils/worlds.ts"

run(
  [
    modelWorld,
    ...Accounts.kinds.map((kind) => devnetWorld(kind)),
    ...Accounts.kinds.map((kind) => madaraWorld(kind)),
    // the filler a Braavos account takes: `fillerCalls` of `StarknetSubmission.make`
    madaraWorld(Accounts.braavos, transferOfNothing)
  ],
  stories
)

// The empty filler on an account that refuses it. A node that validates first refuses the broadcast: the model. Madara
// takes the filler and drops it when it builds a block
run([modelWorldRefusingNoCall], [leavesAGapWhenTheNodeRefusesTheFiller])
run([madaraWorld(Accounts.braavos)], [waitsWhenTheNodeDropsTheFillerTheAccountRefuses])
// what the mempool of Madara answers, whatever the account
run([madaraWorld(Accounts.openZeppelin)], [keepsTheAttemptWhenThePoolRefusesEveryReplacement])
