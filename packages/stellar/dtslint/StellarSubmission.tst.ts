import type * as Submission from "@effect-blockchain/core/Submission"
import type * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import type * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import type * as StellarSigner from "@effect-blockchain/stellar/StellarSigner"
import * as StellarSubmission from "@effect-blockchain/stellar/StellarSubmission"
import type { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
import type * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import type * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import type * as Arr from "effect/Array"
import type * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { describe, expect, it } from "tstyche"

declare const signer: StellarSigner.StellarSigner
declare const policy: Submission.Policy
declare const operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>
declare const signed: StellarRelayer.StellarSignedTransaction
declare const fees: StellarRelayer.StellarFees
declare const failure: StellarRelayer.StellarTransactionFailure | undefined

type Errors =
  | StellarRpc.StellarRpcError
  | StellarSigner.StellarSignerError
  | StellarRelayer.StellarSimulationError
  | StellarRelayer.StellarBroadcastError

describe("StellarSubmission", () => {
  const submission = StellarSubmission.make({ network: "Stellar", signer })

  it("is a Submission over the relayer and the rpc, in the types of the relayer", () => {
    expect(submission).type.toBe<StellarSubmission.StellarSubmission>()
    expect(submission).type.toBeAssignableTo<
      Submission.Submission<
        StellarSubmission.StellarSubmissionPayload,
        StellarSubmission.StellarSubmissionPrepared,
        StellarSubmission.StellarSubmissionAttempt,
        StellarTransactionHash,
        StellarRelayer.StellarTransactionFailure | undefined,
        Errors,
        StellarRelayer.StellarRelayer | StellarRpc.StellarRpc
      >
    >()
    expect<StellarSubmission.StellarSubmissionError>().type.toBe<Errors>()
    expect(submission.prepare({ operations })).type.toBe<
      Effect.Effect<
        StellarSubmission.StellarSubmissionPrepared,
        Errors,
        StellarRelayer.StellarRelayer | StellarRpc.StellarRpc
      >
    >()
  })

  it("takes the operations and the fees of the relayer, and gives its signed transactions back", () => {
    expect<StellarSubmission.StellarSubmissionPayload>().type.toBe<{
      readonly operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>
    }>()
    expect(fees).type.toBeAssignableTo<StellarSubmission.StellarSubmissionPrepared["fees"]>()
    expect<StellarSubmission.StellarSubmissionPrepared["fees"]>().type.toBeAssignableTo<StellarRelayer.StellarFees>()
    expect<StellarSubmission.StellarSubmissionAttempt>().type.toBeAssignableTo<
      StellarRelayer.StellarSignedTransaction
    >()
    expect({ ...signed, fee: BigInt(100) }).type.toBeAssignableTo<StellarSubmission.StellarSubmissionAttempt>()
    expect(signed).type.not.toBeAssignableTo<StellarSubmission.StellarSubmissionAttempt>()
    expect(failure).type.toBe<StellarSubmission.StellarSubmissionFailure>()
    expect<StellarSubmission.StellarSubmissionObservation>().type.toBe<
      Submission.Observation<StellarTransactionHash, StellarSubmission.StellarSubmissionFailure>
    >()
  })

  it("needs a network and a signer, and takes no number as a ledger", () => {
    expect(StellarSubmission.make).type.toBeCallableWith({ network: "StellarTestnet", signer, channel: signer })
    expect(StellarSubmission.make).type.toBeCallableWith({
      network: { name: "Futurenet", passphrase: "Test SDF Future Network ; October 2022", confirmations: 0 },
      signer,
      cosigners: [signer],
      validity: 12
    })
    expect(StellarSubmission.make).type.not.toBeCallableWith({ signer })
    expect(StellarSubmission.make).type.not.toBeCallableWith({ network: "Stellar" })
    expect(StellarSubmission.make).type.not.toBeCallableWith({ network: "Stellar", signer, validity: BigInt(12) })
  })

  it("runs in a TransactionWorkflow with its isFinal, and requires the relayer and the rpc", () => {
    const payments = TransactionWorkflow.make({
      name: "StellarPayments",
      submission,
      policy,
      isFinal: StellarSubmission.isFinal
    })
    expect(payments.workflow.execute({ key: "payment-1", payload: { operations } })).type.toBe<
      Effect.Effect<
        TransactionWorkflow.Outcome<
          StellarSubmission.StellarSubmissionAttempt,
          StellarTransactionHash,
          StellarSubmission.StellarSubmissionFailure,
          Errors
        >,
        never,
        WorkflowEngine.WorkflowEngine
      >
    >()
    expect(payments.layer).type.toBe<
      Layer.Layer<
        never,
        never,
        | WorkflowEngine.WorkflowEngine
        | Sequencer.Sequencer
        | TransactionHooks.TransactionHooks
        | StellarRelayer.StellarRelayer
        | StellarRpc.StellarRpc
      >
    >()
    expect(StellarSubmission.isFinal).type.toBeAssignableTo<
      (error: Errors, step: TransactionWorkflow.Step) => boolean
    >()
    expect(StellarSubmission.isFinal).type.not.toBeCallableWith(new Error("unknown"), "broadcast")
  })
})
