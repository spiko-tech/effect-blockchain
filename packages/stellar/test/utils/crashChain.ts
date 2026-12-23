// What the runner process of the process-kill stories and the test process share on a Stellar node: the workflows of
// the accounts over `StellarSubmission`, and the services they need. `node` runs this file and `crashRunner.ts` as
// they are, removing the types only: relative imports, no enum.
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as TransactionWorkflow from "../../../workflow/src/TransactionWorkflow.ts"
import * as Runner from "../../../workflow/test/stories/crash/RunnerProcess.ts"
import type * as Wire from "../../../workflow/test/stories/crash/Wire.ts"
import * as StellarRelayer from "../../src/StellarRelayer.ts"
import * as StellarRpc from "../../src/StellarRpc.ts"
import * as StellarSigner from "../../src/StellarSigner.ts"
import * as StellarSubmission from "../../src/StellarSubmission.ts"

export interface Options {
  readonly node: string
  readonly url: string
  // one workflow per account: `StellarSubmission.make` serves one signing account
  readonly accounts: ReadonlyArray<{ readonly name: string; readonly secret: string }>
  // the fee of an operation, in stroops
  readonly fee: string
}

const network = "StellarStandalone"

export const layerOf = (options: Options) =>
  StellarRelayer.layer({ confirmations: 0, fees: () => ({ fee: BigInt(options.fee) }) }).pipe(
    Layer.provideMerge(
      StellarRpc.layer({ network, endpoints: [{ name: options.node, url: Redacted.make(options.url) }] })
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.orDie
  )

export const workflowName = (account: string) => `StellarPayments/${account}`

// the workflow of each account, the same in the runner that runs it and in the test process that sends to it
export const workflowsOf = (options: Options, settings: Wire.Settings) =>
  options.accounts.map(({ name, secret }) => {
    const signer = Effect.runSync(StellarSigner.fromPrivateKey({ key: Redacted.make(secret) }))
    const transactions = TransactionWorkflow.make({
      name: workflowName(name),
      submission: StellarSubmission.make({ signer, network }),
      isFinal: StellarSubmission.isFinal,
      ...Runner.settingsOf(settings)
    })
    return {
      account: name,
      signer,
      transactions,
      attemptOf: ({ hash, sequence }: StellarSubmission.StellarSubmissionAttempt) => ({
        hash: hash as string,
        sequence
      })
    }
  })
