import type * as Confirmations from "@effect-blockchain/core/Confirmations"
import type { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import type * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
import type * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import type * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import type { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import { describe, expectTypeOf, it } from "@effect/vitest"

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
})
