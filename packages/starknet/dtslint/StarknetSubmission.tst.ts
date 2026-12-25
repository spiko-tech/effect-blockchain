import type * as Submission from "@effect-blockchain/core/Submission"
import type { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import type * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import type * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import type * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import type { StarknetInvokeTransaction } from "@effect-blockchain/starknet/StarknetTransaction"
import type { StarknetTransactionHash } from "@effect-blockchain/starknet/StarknetTransactionHash"
import type * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import type * as Arr from "effect/Array"
import type * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { describe, expect, it } from "tstyche"

declare const signer: StarknetSigner.StarknetSigner
declare const policy: Submission.Policy
declare const token: StarknetAddress

type Requirements = StarknetRelayer.StarknetRelayer | StarknetRpc.StarknetRpc

describe("StarknetSubmission", () => {
  const submission = StarknetSubmission.make({ network: "Starknet", signer })

  it("is a Submission over the relayer and the rpc, with a fill", () => {
    expect(submission).type.toBeAssignableTo<
      Submission.Submission<
        StarknetSubmission.StarknetSubmissionPayload,
        StarknetSubmission.StarknetSubmissionPrepared,
        StarknetSubmission.StarknetSubmissionAttempt,
        StarknetTransactionHash,
        string | undefined,
        StarknetSubmission.StarknetSubmissionError,
        Requirements
      >
    >()
    expect(submission.fill).type.not.toBeAssignableTo<undefined>()
    expect(submission.lane).type.toBe<
      (
        payload: StarknetSubmission.StarknetSubmissionPayload
      ) => Submission.Lane<StarknetSubmission.StarknetSubmissionError, Requirements>
    >()
  })

  it("takes a network name or a custom network", () => {
    expect(StarknetSubmission.make).type.toBeCallableWith({ network: "StarknetSepolia", signer })
    expect(StarknetSubmission.make).type.toBeCallableWith({
      network: { name: "devnet", chainId: "SN_SEPOLIA", confirmations: 0, feeTokenAddress: token },
      signer
    })
    expect(StarknetSubmission.make).type.not.toBeCallableWith({ network: "Ethereum", signer })
    expect(StarknetSubmission.make).type.not.toBeCallableWith({ network: "Starknet" })
  })

  it("has the relayer's calls as its payload and the relayer's signed INVOKE as its attempt", () => {
    expect<StarknetSubmission.StarknetSubmissionPayload>().type.toBe<{
      readonly calls: readonly [
        {
          readonly contractAddress: StarknetAddress
          readonly entrypoint: string
          readonly calldata: ReadonlyArray<string>
        },
        ...Array<
          {
            readonly contractAddress: StarknetAddress
            readonly entrypoint: string
            readonly calldata: ReadonlyArray<string>
          }
        >
      ]
    }>()
    expect<StarknetSubmission.StarknetSubmissionPayload["calls"]>().type.toBeAssignableTo<
      Arr.NonEmptyReadonlyArray<StarknetRelayer.StarknetCall>
    >()
    expect<StarknetSubmission.StarknetSubmissionAttempt>().type.toBeAssignableTo<
      StarknetRelayer.StarknetSignedTransaction
    >()
    expect<StarknetSubmission.StarknetSubmissionAttempt["signed"]>().type.toBeAssignableTo<StarknetInvokeTransaction>()
    expect<StarknetInvokeTransaction>().type.toBeAssignableTo<StarknetSubmission.StarknetSubmissionAttempt["signed"]>()
    expect<StarknetRelayer.StarknetFees>().type.toBeAssignableTo<
      Omit<StarknetSubmission.StarknetSubmissionPrepared, "overallFee">
    >()
  })

  it("fails each step with the errors of the relayer", () => {
    expect<StarknetSubmission.StarknetSubmissionError>().type.toBe<
      | StarknetRpc.StarknetRpcError
      | StarknetRelayer.StarknetBroadcastError
      | StarknetRelayer.StarknetSimulationError
      | StarknetSigner.StarknetSignerError
    >()
    expect<ReturnType<typeof submission.replace>>().type.toBe<
      Effect.Effect<
        StarknetSubmission.StarknetSubmissionAttempt,
        Submission.Unreplaceable | StarknetSubmission.StarknetSubmissionError,
        Requirements
      >
    >()
  })

  it("gives TransactionWorkflow its isFinal, and the workflow the chain's types", () => {
    const transfers = TransactionWorkflow.make({
      name: "StarknetTransfers",
      submission,
      policy,
      isFinal: StarknetSubmission.isFinal
    })
    const payload = { calls: [{ contractAddress: token, entrypoint: "transfer", calldata: ["0x1"] }] } as const
    expect(transfers.workflow.execute({ key: "payment-1", payload })).type.toBe<
      Effect.Effect<
        TransactionWorkflow.Outcome<
          StarknetSubmission.StarknetSubmissionAttempt,
          StarknetTransactionHash,
          string | undefined,
          StarknetSubmission.StarknetSubmissionError
        >,
        never,
        WorkflowEngine.WorkflowEngine
      >
    >()
    expect(transfers.layer).type.toBe<
      Layer.Layer<
        never,
        never,
        WorkflowEngine.WorkflowEngine | Sequencer.Sequencer | TransactionHooks.TransactionHooks | Requirements
      >
    >()
    expect(StarknetSubmission.isFinal).type.not.toBeCallableWith(new Error("any"), "prepare")
  })
})
