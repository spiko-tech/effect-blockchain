---
"@effect-blockchain/evm": minor
---

Add block receipts, full blocks, call traces and fee fields to `EvmRpc`

- `EvmRpc.getBlockReceipts` reads the receipts of a block in one `eth_getBlockReceipts`, in block order.
- `EvmRpc.getBlockByNumber` takes `fullTransactions: true` and then returns an `EvmBlockWithTransactions`.
- `EvmRpc.traceTransaction` and `EvmRpc.traceBlockByNumber` read `debug_traceTransaction` and
  `debug_traceBlockByNumber` with the `callTracer`, as `EvmCallFrame` trees (new `EvmTrace` module).
- `EvmRpc.getTransactionCount` accepts `blockNumber` besides `blockTag`.
- `EvmTransactionReceipt` types the optional `l1Fee`, `blobGasUsed` and `blobGasPrice`, and
  `EvmTransaction.totalFee` computes the fee a receipt's sender paid.
- `EvmBlock` types the optional `withdrawals` (`EvmWithdrawal`).
- `EvmBlock`, `EvmTransaction` and `EvmTransactionReceipt` keep every field they do not type as the node returned
  it, instead of dropping it.
