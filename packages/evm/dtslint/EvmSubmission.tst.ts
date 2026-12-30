import type * as Submission from "@effect-blockchain/core/Submission"
import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import type { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import type * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import type * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import type { EvmSigner, EvmSignerError } from "@effect-blockchain/evm/EvmSigner"
import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
import type { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import type * as Effect from "effect/Effect"
import { describe, expect, it } from "tstyche"

declare const signer: EvmSigner
declare const to: EvmAddress
declare const policy: Submission.Policy
declare const attempt: EvmSubmission.EvmAttempt
declare const prepared: EvmSubmission.EvmPrepared

type Failure = EvmRpc.EvmRpcError | EvmSignerError | EvmRelayer.EvmSimulationError | EvmRelayer.EvmBroadcastError
type Services = EvmRelayer.EvmRelayer | EvmRpc.EvmRpc

const submission = EvmSubmission.make({ signer, network: "Ethereum" })
// called through a constant: oxlint reads `.fill(object)` as `Array.prototype.fill`
const fill = submission.fill

describe("EvmSubmission.make", () => {
  it("is a Submission of the EVM types that needs the relayer and the rpc", () => {
    expect(submission).type.toBeAssignableTo<
      Submission.Submission<
        EvmSubmission.EvmPayload,
        EvmSubmission.EvmPrepared,
        EvmSubmission.EvmAttempt,
        EvmTransactionHash,
        undefined,
        Failure,
        Services
      >
    >()
    expect<EvmSubmission.EvmSubmissionError>().type.toBe<Failure>()
  })

  it("takes a preset name or a custom network, and requires the signer", () => {
    expect(EvmSubmission.make).type.not.toBeCallableWith({ signer, network: "Mainnet" })
    expect(EvmSubmission.make).type.not.toBeCallableWith({ network: "Ethereum" })
  })

  it("types the payload, the prepared values and the attempt", () => {
    expect<EvmSubmission.EvmPayload>().type.toBe<{
      readonly to?: EvmAddress | undefined
      readonly data?: EvmHexData | undefined
      readonly value?: bigint | undefined
    }>()
    expect<EvmSubmission.EvmPrepared>().type.toBe<{ readonly gas: bigint; readonly fees: EvmRelayer.EvmFees }>()
    // a call written for 0.15.0 and a creation are both payloads, and the attempt of a creation names its contract
    expect<{ readonly to: EvmAddress; readonly value: bigint }>().type.toBeAssignableTo<EvmSubmission.EvmPayload>()
    expect<{ readonly data: EvmHexData }>().type.toBeAssignableTo<EvmSubmission.EvmPayload>()
    expect<EvmSubmission.EvmAttempt["contractAddress"]>().type.toBe<EvmAddress | undefined>()
    expect(attempt).type.toBeAssignableTo<EvmRelayer.EvmSignedTransaction>()
    expect(attempt).type.toBeAssignableTo<Submission.Attempt<EvmTransactionHash, EvmHexData>>()
  })

  it("prepares, signs and observes with the EVM errors", () => {
    expect(submission.prepare({ to })).type.toBe<Effect.Effect<EvmSubmission.EvmPrepared, Failure, Services>>()
    expect(submission.observe({ payload: { to }, attempts: [attempt], sequence: BigInt(1) })).type.toBe<
      Effect.Effect<Submission.Observation<EvmTransactionHash, undefined>, Failure, Services>
    >()
    expect(submission.observe).type.not.toBeCallableWith({ payload: { to }, attempts: [], sequence: BigInt(1) })
  })

  it("always has fill, and a Counter lane", () => {
    expect(fill({ payload: { to }, prepared, sequence: BigInt(1), attempts: [], policy })).type.toBe<
      Effect.Effect<EvmSubmission.EvmAttempt, Submission.Unreplaceable | Failure, Services>
    >()
    expect(EvmSubmission.isFinal).type.toBe<(error: Failure, step: Submission.Step) => boolean>()
    expect(submission.lane({ to })).type.toBe<{
      readonly _tag: "Counter"
      readonly key: string
      readonly floor: Effect.Effect<bigint, Failure, Services>
    }>()
  })
})

describe("with TransactionWorkflow.make", () => {
  it("gives the workflow the EVM types, and isFinal fits its option", () => {
    const transfers = TransactionWorkflow.make({
      name: "Transfers",
      submission,
      policy,
      isFinal: EvmSubmission.isFinal
    })
    expect(transfers).type.toBe<
      TransactionWorkflow.TransactionWorkflow<
        "Transfers",
        EvmSubmission.EvmPayload,
        EvmSubmission.EvmAttempt,
        EvmTransactionHash,
        undefined,
        Failure,
        Services
      >
    >()
  })
})
