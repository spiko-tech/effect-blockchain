import type * as Submission from "@effect-blockchain/core/Submission"
import type * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import type * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import type { SolanaSigner } from "@effect-blockchain/solana/SolanaSigner"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import type { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import type * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import type * as Arr from "effect/Array"
import type * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { describe, expect, it } from "tstyche"

declare const signer: SolanaSigner
declare const policy: Submission.Policy
declare const instructions: Arr.NonEmptyReadonlyArray<SolanaRelayer.SolanaInstruction>
declare const payload: SolanaSubmission.SolanaPayload
declare const attempt: SolanaSubmission.SolanaAttempt

describe("SolanaSubmission", () => {
  const submission = SolanaSubmission.make({ signer })

  it("is the Submission of Solana, which needs the relayer only", () => {
    expect(submission).type.toBe<SolanaSubmission.SolanaSubmission>()
    expect(submission).type.toBeAssignableTo<
      Submission.Submission<
        SolanaSubmission.SolanaPayload,
        SolanaSubmission.SolanaPrepared,
        SolanaSubmission.SolanaAttempt,
        SolanaTransactionHash,
        SolanaRpc.SolanaTransactionError,
        SolanaSubmission.SolanaSubmissionError,
        SolanaRelayer.SolanaRelayer
      >
    >()
    expect(submission.prepare(payload)).type.toBe<
      Effect.Effect<
        SolanaSubmission.SolanaPrepared,
        SolanaSubmission.SolanaSubmissionError,
        SolanaRelayer.SolanaRelayer
      >
    >()
    expect(submission.lane(payload)).type.toBe<
      Submission.Lane<SolanaSubmission.SolanaSubmissionError, SolanaRelayer.SolanaRelayer>
    >()
  })

  it("takes the instructions of the relayer as a payload, and gives them back", () => {
    expect<SolanaSubmission.SolanaPayload>().type.toBeAssignableFrom({ instructions })
    expect(payload.instructions).type.toBeAssignableTo<Arr.NonEmptyReadonlyArray<SolanaRelayer.SolanaInstruction>>()
    expect<SolanaSubmission.SolanaPayload>().type.not.toBeAssignableFrom({ instructions: [] })
  })

  it("signs attempts that the relayer reads and broadcasts", () => {
    expect(attempt).type.toBeAssignableTo<SolanaRelayer.SolanaSignedTransaction>()
    expect(attempt).type.toBeAssignableTo<SolanaRelayer.SolanaTransactionStatusOptions>()
    expect(attempt).type.toBeAssignableTo<Submission.Attempt<SolanaTransactionHash, string>>()
    expect(attempt.blockhashSlot).type.toBe<bigint>()
    expect(SolanaSubmission.make).type.not.toBeCallableWith({})
  })

  it("the prepared values are the compute budget of the relayer", () => {
    expect<SolanaSubmission.SolanaPrepared>().type.toBe<SolanaRelayer.SolanaComputeBudget>()
  })

  it("runs in a TransactionWorkflow with its isFinal", () => {
    const transfers = TransactionWorkflow.make({
      name: "SolanaTransfers",
      submission,
      policy,
      isFinal: SolanaSubmission.isFinal
    })
    expect(transfers.workflow.execute({ key: "payment-1", payload })).type.toBe<
      Effect.Effect<
        TransactionWorkflow.Outcome<
          SolanaSubmission.SolanaAttempt,
          SolanaTransactionHash,
          SolanaRpc.SolanaTransactionError,
          SolanaSubmission.SolanaSubmissionError
        >,
        never,
        WorkflowEngine.WorkflowEngine
      >
    >()
    expect(transfers.layer).type.toBe<
      Layer.Layer<
        never,
        never,
        | WorkflowEngine.WorkflowEngine
        | Sequencer.Sequencer
        | TransactionHooks.TransactionHooks
        | SolanaRelayer.SolanaRelayer
      >
    >()
  })
})
