import type * as Confirmations from "@effect-blockchain/core/Confirmations"
import type * as Submission from "@effect-blockchain/core/Submission"
import type { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import type * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
import type * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import type * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import type { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import { describe, expectTypeOf, it } from "@effect/vitest"
import type * as Effect from "effect/Effect"

// the Evm types satisfy the shapes of `Confirmations` without naming them: a change that breaks one fails `pnpm check`
describe("Evm satisfies the core shapes", () => {
  it("TransactionStatus", () => {
    expectTypeOf<EvmRelayer.EvmTransactionStatus>().toExtend<
      Confirmations.TransactionStatus<undefined>
    >()
  })

  it("SignedTransaction", () => {
    expectTypeOf<EvmRelayer.EvmSignedTransaction>().toExtend<
      Confirmations.SignedTransaction<EvmTransactionHash, EvmHexData>
    >()
  })

  it("Relayer", () => {
    expectTypeOf<EvmRelayer.EvmRelayer["Service"]>().toExtend<
      Confirmations.Relayer<
        EvmTransactionHash,
        EvmHexData,
        undefined,
        EvmRelayer.EvmBroadcastError | EvmRpc.EvmRpcError
      >
    >()
  })

  it("NativeMovement", () => {
    expectTypeOf<EvmIndexer.EvmNativeMovement>().toExtend<
      Confirmations.NativeMovement<EvmTransactionHash, EvmIndexer.EvmNativeTransfer>
    >()
  })

  it("BlockRange", () => {
    expectTypeOf<EvmIndexer.EvmIndexerBatch>().toExtend<Confirmations.BlockRange>()
  })

  it("NativeBalance", () => {
    expectTypeOf<EvmIndexer.EvmNativeBalance>().toExtend<Confirmations.NativeBalance>()
  })

  // the relayer's types can back the attempt and the observation of a `Submission`, before any adapter exists
  it("Submission", () => {
    type Attempt = EvmRelayer.EvmSignedTransaction & { readonly fees: EvmRelayer.EvmFees }
    expectTypeOf<Attempt>().toExtend<
      Submission.Attempt<EvmTransactionHash, EvmRelayer.EvmSignedTransaction["signed"]>
    >()
    expectTypeOf<{ readonly hash: EvmTransactionHash; readonly status: EvmRelayer.EvmTransactionStatus }>().toExtend<
      Submission.AttemptStatus<EvmTransactionHash, undefined>
    >()
    expectTypeOf<
      Submission.Submission<unknown, EvmRelayer.EvmFees, Attempt, EvmTransactionHash, undefined>["observe"]
    >().returns.toEqualTypeOf<Effect.Effect<Submission.Observation<EvmTransactionHash, undefined>>>()
  })
})
