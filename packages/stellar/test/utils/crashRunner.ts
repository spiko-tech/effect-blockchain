// The runner process of the process-kill stories on a Stellar node: `node crashRunner.ts`, with its options in the
// environment. `packages/workflow/test/stories/crash/RunnerProcess.ts` tells how it is wired.
import * as Runner from "../../../workflow/test/stories/crash/RunnerProcess.ts"
import * as CrashChain from "./crashChain.ts"

const options = Runner.options<CrashChain.Options>()

Runner.main(options, {
  workflows: CrashChain.workflowsOf(options.chain, options.settings),
  layer: CrashChain.layerOf(options.chain)
})
