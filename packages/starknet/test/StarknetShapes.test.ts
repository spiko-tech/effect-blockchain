import type * as Confirmations from "@effect-blockchain/core/Confirmations"
import type * as Submission from "@effect-blockchain/core/Submission"
import type * as StarknetIndexer from "@effect-blockchain/starknet/StarknetIndexer"
import type * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import type * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import type { StarknetTransaction } from "@effect-blockchain/starknet/StarknetTransaction"
import type { StarknetTransactionHash } from "@effect-blockchain/starknet/StarknetTransactionHash"
import { describe, expectTypeOf, it } from "@effect/vitest"
import type * as Effect from "effect/Effect"

// the Starknet types satisfy the shapes of `Confirmations` without naming them: a change that breaks one fails `pnpm check`
describe("Starknet satisfies the core shapes", () => {
  it("TransactionStatus", () => {
    expectTypeOf<StarknetRelayer.StarknetTransactionStatus>().toExtend<
      Confirmations.TransactionStatus<string | undefined>
    >()
  })

  it("SignedTransaction", () => {
    expectTypeOf<StarknetRelayer.StarknetSignedTransaction>().toExtend<
      Confirmations.SignedTransaction<StarknetTransactionHash, StarknetTransaction>
    >()
  })

  it("Relayer", () => {
    expectTypeOf<StarknetRelayer.StarknetRelayer["Service"]>().toExtend<
      Confirmations.Relayer<
        StarknetTransactionHash,
        StarknetTransaction,
        string | undefined,
        StarknetRelayer.StarknetBroadcastError | StarknetRpc.StarknetRpcError
      >
    >()
  })

  it("NativeMovement", () => {
    expectTypeOf<StarknetIndexer.StarknetNativeMovement>().toExtend<
      Confirmations.NativeMovement<StarknetTransactionHash, StarknetIndexer.StarknetNativeTransfer>
    >()
  })

  it("BlockRange", () => {
    expectTypeOf<StarknetIndexer.StarknetIndexerBatch>().toExtend<Confirmations.BlockRange>()
  })

  it("NativeBalance", () => {
    expectTypeOf<StarknetIndexer.StarknetNativeBalance>().toExtend<Confirmations.NativeBalance>()
  })

  // the relayer's types can back the attempt and the observation of a `Submission`, before any adapter exists
  it("Submission", () => {
    type Attempt = StarknetRelayer.StarknetSignedTransaction & { readonly fees: StarknetRelayer.StarknetFees }
    expectTypeOf<Attempt>().toExtend<
      Submission.Attempt<StarknetTransactionHash, StarknetRelayer.StarknetSignedTransaction["signed"]>
    >()
    expectTypeOf<
      { readonly hash: StarknetTransactionHash; readonly status: StarknetRelayer.StarknetTransactionStatus }
    >().toExtend<
      Submission.AttemptStatus<StarknetTransactionHash, string | undefined>
    >()
    expectTypeOf<
      Submission.Submission<
        unknown,
        StarknetRelayer.StarknetFees,
        Attempt,
        StarknetTransactionHash,
        string | undefined
      >["observe"]
    >().returns.toEqualTypeOf<Effect.Effect<Submission.Observation<StarknetTransactionHash, string | undefined>>>()
  })
})
