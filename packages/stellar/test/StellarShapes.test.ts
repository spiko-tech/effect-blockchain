import type * as Confirmations from "@effect-blockchain/core/Confirmations"
import type * as Submission from "@effect-blockchain/core/Submission"
import type * as StellarIndexer from "@effect-blockchain/stellar/StellarIndexer"
import type * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import type * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import type { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
import type * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import { describe, expectTypeOf, it } from "@effect/vitest"
import type * as Effect from "effect/Effect"

// the Stellar types satisfy the shapes of `Confirmations` without naming them: a change that breaks one fails `pnpm check`
describe("Stellar satisfies the core shapes", () => {
  it("TransactionStatus", () => {
    expectTypeOf<StellarRelayer.StellarTransactionStatus>().toExtend<
      Confirmations.TransactionStatus<StellarRelayer.StellarTransactionFailure | undefined>
    >()
  })

  it("SignedTransaction", () => {
    expectTypeOf<StellarRelayer.StellarSignedTransaction>().toExtend<
      Confirmations.SignedTransaction<StellarTransactionHash, StellarXdr.StellarTransactionEnvelopeXdr>
    >()
  })

  it("Relayer", () => {
    expectTypeOf<StellarRelayer.StellarRelayer["Service"]>().toExtend<
      Confirmations.Relayer<
        StellarTransactionHash,
        StellarXdr.StellarTransactionEnvelopeXdr,
        StellarRelayer.StellarTransactionFailure | undefined,
        StellarRelayer.StellarBroadcastError | StellarRpc.StellarRpcError
      >
    >()
  })

  it("NativeMovement", () => {
    expectTypeOf<StellarIndexer.StellarNativeMovement>().toExtend<
      Confirmations.NativeMovement<StellarTransactionHash, StellarIndexer.StellarNativeTransfer>
    >()
  })

  it("BlockRange", () => {
    expectTypeOf<StellarIndexer.StellarIndexerBatch>().toExtend<Confirmations.BlockRange>()
  })

  it("NativeBalance", () => {
    expectTypeOf<StellarIndexer.StellarNativeBalance>().toExtend<Confirmations.NativeBalance>()
  })

  // the relayer's types can back the attempt and the observation of a `Submission`, before any adapter exists
  it("Submission", () => {
    type Attempt = StellarRelayer.StellarSignedTransaction & { readonly fees: StellarRelayer.StellarFees }
    expectTypeOf<Attempt>().toExtend<
      Submission.Attempt<StellarTransactionHash, StellarRelayer.StellarSignedTransaction["signed"]>
    >()
    expectTypeOf<{ readonly hash: StellarTransactionHash; readonly status: StellarRelayer.StellarTransactionStatus }>()
      .toExtend<
        Submission.AttemptStatus<StellarTransactionHash, StellarRelayer.StellarTransactionFailure | undefined>
      >()
    expectTypeOf<
      Submission.Submission<
        unknown,
        StellarRelayer.StellarFees,
        Attempt,
        StellarTransactionHash,
        StellarRelayer.StellarTransactionFailure | undefined
      >["observe"]
    >().returns.toEqualTypeOf<
      Effect.Effect<
        Submission.Observation<StellarTransactionHash, StellarRelayer.StellarTransactionFailure | undefined>
      >
    >()
  })
})
