---
"@effect-blockchain/starknet": minor
---

Fetch the native movements of an address per transaction.

- `StarknetIndexer.fetchNativeMovements({ address, fromBlock, toBlock, retry? })` returns one `StarknetNativeMovement` per transaction that moved STRK from or to the address or made it pay a fee: `{ transactionHash, block, valueIn, valueOut, fee, failed, transfers }`, in fri, ordered by block then by position in the block.
- Each range of at most `maxBlockRange` blocks is checked against the change of the STRK balance and fails with `StarknetNativeMovementsMismatch` when they differ.
- `StarknetTransactionReceipt` gains `actualFee`, `executionStatus` and `raw`, which holds every other field of the receipt as the node returned it.
