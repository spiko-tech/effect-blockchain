---
"@effect-blockchain/evm": minor
---

Fetch the native movements of an address per transaction.

- `EvmIndexer.fetchNativeMovements({ address, fromBlock, toBlock, retry? })` returns one `EvmNativeMovement` per
  transaction that moved native coin from or to the address or made it pay a fee:
  `{ transactionHash, block, transactionIndex, valueIn, valueOut, fee, failed, transfers }`, in wei, ordered by block
  then by position in the block. Each `EvmNativeTransfer` is `{ from, to, value, internal }`.
- The changed blocks are found by bisection of the balance and the transaction count for an address without code, and
  by reading the balance at every block for an address with code. Internal transfers are read with
  `debug_traceBlockByNumber`, only for a block its transactions and receipts do not explain.
- Each range of at most `maxBlockRange` blocks is checked against the change of the balance and fails with
  `EvmNativeMovementsMismatch` when they differ.
- `EvmIndexer.nativeTransfersOf(address, frame)` lists the transfers of an address in an `EvmCallFrame`.
- `EvmRpc.getCode` reads `eth_getCode` at a block.
- `EvmTransactionReceipt` types the optional `contractAddress`.
