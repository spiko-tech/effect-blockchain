import type * as Submission from "@effect-blockchain/core/Submission"
import type * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import type * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { describe, expect, it } from "tstyche"

interface RpcError {
  readonly _tag: "RpcError"
}
interface Rpc {
  readonly _: unique symbol
}
interface Payload {
  readonly to: string
}
type Hex = `0x${string}`
interface NonceAttempt extends Submission.Attempt<Hex, Hex> {
  readonly nonce: bigint
}

declare const submission: Submission.Submission<
  Payload,
  { readonly gas: bigint },
  NonceAttempt,
  Hex,
  string,
  RpcError,
  Rpc
>
declare const infallible: Submission.Submission<Payload, { readonly gas: bigint }, NonceAttempt, Hex>
declare const policy: Submission.Policy

describe("TransactionWorkflow", () => {
  const transfers = TransactionWorkflow.make({ name: "Transfers", submission, policy })

  it("succeeds with an outcome in the types of the chain, and never fails", () => {
    expect(transfers.workflow.execute({ key: "payment-1", payload: { to: "0xabc" } })).type.toBe<
      Effect.Effect<
        TransactionWorkflow.Outcome<NonceAttempt, Hex, string, RpcError>,
        never,
        WorkflowEngine.WorkflowEngine
      >
    >()
    expect(transfers.workflow._tag).type.toBe<"Transfers">()
  })

  it("requires the sequencer, the hooks, the engine and what the submission requires", () => {
    expect(transfers.layer).type.toBe<
      Layer.Layer<
        never,
        never,
        WorkflowEngine.WorkflowEngine | Sequencer.Sequencer | TransactionHooks.TransactionHooks | Rpc
      >
    >()
  })

  it("sends its signals with the engine alone", () => {
    expect(TransactionWorkflow.cancel(transfers, { key: "payment-1" })).type.toBe<
      Effect.Effect<void, never, WorkflowEngine.WorkflowEngine>
    >()
    expect(TransactionWorkflow.bump(transfers, { key: "payment-1", attempt: 1 })).type.toBe<
      Effect.Effect<void, never, WorkflowEngine.WorkflowEngine>
    >()
    expect(TransactionWorkflow.bump).type.not.toBeCallableWith(transfers, { key: "payment-1" })
    // a submission that never fails and requires nothing
    const plain = TransactionWorkflow.make({ name: "Plain", submission: infallible, policy })
    expect(TransactionWorkflow.cancel).type.toBeCallableWith(plain, { key: "payment-1" })
    expect(plain.layer).type.toBe<
      Layer.Layer<
        never,
        never,
        WorkflowEngine.WorkflowEngine | Sequencer.Sequencer | TransactionHooks.TransactionHooks
      >
    >()
  })

  it("narrows an event to the types of the chain", () => {
    const event = {} as TransactionHooks.TransactionEvent
    if (event._tag === "Signed") {
      expect(event.signed.hash).type.toBe<unknown>()
      if (transfers.isEvent(event)) expect(event.signed).type.toBe<NonceAttempt>()
    }
  })

  it("asks isFinal about the errors of the chain", () => {
    TransactionWorkflow.make({
      name: "Transfers",
      submission,
      policy,
      isFinal: (error, step) => {
        expect(error).type.toBe<RpcError>()
        expect(step).type.toBe<Submission.Step>()
        expect<TransactionWorkflow.Step>().type.toBe<Submission.Step>()
        return false
      }
    })
  })
})
