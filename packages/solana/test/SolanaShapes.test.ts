import type * as Confirmations from "@effect-blockchain/core/Confirmations"
import type * as SolanaIndexer from "@effect-blockchain/solana/SolanaIndexer"
import type * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import type * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import type { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import type { SolanaWireTransaction } from "@effect-blockchain/solana/SolanaWireTransaction"
import { describe, expectTypeOf, it } from "@effect/vitest"

// the Solana types satisfy the shapes of `Confirmations` without naming them: a change that breaks one fails `pnpm check`
describe("Solana satisfies the core shapes", () => {
  it("TransactionStatus", () => {
    expectTypeOf<SolanaRelayer.SolanaTransactionStatus>().toExtend<
      Confirmations.TransactionStatus<SolanaRpc.SolanaTransactionError>
    >()
  })

  it("SignedTransaction", () => {
    expectTypeOf<SolanaRelayer.SolanaSignedTransaction>().toExtend<
      Confirmations.SignedTransaction<SolanaTransactionHash, SolanaWireTransaction>
    >()
  })

  it("Relayer", () => {
    expectTypeOf<SolanaRelayer.SolanaRelayer["Service"]>().toExtend<
      Confirmations.Relayer<
        SolanaTransactionHash,
        SolanaWireTransaction,
        SolanaRpc.SolanaTransactionError,
        SolanaRelayer.SolanaBroadcastError | SolanaRpc.SolanaRpcError
      >
    >()
  })

  it("NativeMovement", () => {
    expectTypeOf<SolanaIndexer.SolanaNativeMovement>().toExtend<
      Confirmations.NativeMovement<SolanaTransactionHash, SolanaIndexer.SolanaNativeTransfer>
    >()
  })

  it("BlockRange", () => {
    expectTypeOf<SolanaIndexer.SolanaIndexerBatch>().toExtend<Confirmations.BlockRange>()
  })

  it("NativeBalance", () => {
    expectTypeOf<SolanaIndexer.SolanaNativeBalance>().toExtend<Confirmations.NativeBalance>()
  })
})
