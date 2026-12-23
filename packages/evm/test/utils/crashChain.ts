// What the runner process of the process-kill stories and the test process share on an EVM node: the workflows of the
// accounts over `EvmSubmission`, and the services they need. `node` runs this file and `crashRunner.ts` as they are,
// removing the types only: relative imports, no enum.
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as TransactionWorkflow from "../../../workflow/src/TransactionWorkflow.ts"
import * as Runner from "../../../workflow/test/stories/crash/RunnerProcess.ts"
import type * as Wire from "../../../workflow/test/stories/crash/Wire.ts"
import * as EvmNetwork from "../../src/EvmNetwork.ts"
import * as EvmRelayer from "../../src/EvmRelayer.ts"
import * as EvmRpc from "../../src/EvmRpc.ts"
import * as EvmSigner from "../../src/EvmSigner.ts"
import * as EvmSubmission from "../../src/EvmSubmission.ts"

export interface Options {
  readonly node: string
  readonly url: string
  readonly network: string | { readonly name: string; readonly chainId: number; readonly confirmations: number }
  // one workflow per account: `EvmSubmission.make` serves one signer
  readonly accounts: ReadonlyArray<{ readonly name: string; readonly key: string }>
  // what the fee strategy of the relayer answers, in wei per gas
  readonly fees: { readonly maxFeePerGas: string; readonly maxPriorityFeePerGas: string }
}

const networkOf = (network: Options["network"]): EvmNetwork.EvmNetworkInput =>
  typeof network === "string"
    ? network as EvmNetwork.EvmNetworkInput
    : { ...network, chainId: EvmNetwork.EvmChainId.make(network.chainId) }

export const layerOf = (options: Options) =>
  EvmRelayer.layer({
    confirmations: 0,
    fees: () => ({
      maxFeePerGas: BigInt(options.fees.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(options.fees.maxPriorityFeePerGas)
    })
  }).pipe(
    Layer.provideMerge(
      EvmRpc.layer({
        network: networkOf(options.network),
        endpoints: [{ name: options.node, url: Redacted.make(options.url) }]
      })
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.orDie
  )

export const workflowName = (account: string) => `EvmTransfers/${account}`

// the workflow of each account, the same in the runner that runs it and in the test process that sends to it
export const workflowsOf = (options: Options, settings: Wire.Settings) =>
  options.accounts.map(({ key, name }) => {
    const signer = Effect.runSync(EvmSigner.fromPrivateKey({ key: Redacted.make(key) }))
    const transactions = TransactionWorkflow.make({
      name: workflowName(name),
      submission: EvmSubmission.make({ signer, network: networkOf(options.network) }),
      isFinal: EvmSubmission.isFinal,
      ...Runner.settingsOf(settings)
    })
    return {
      account: name,
      signer,
      transactions,
      attemptOf: ({ hash, nonce }: EvmSubmission.EvmAttempt) => ({ hash: hash as string, sequence: nonce })
    }
  })
