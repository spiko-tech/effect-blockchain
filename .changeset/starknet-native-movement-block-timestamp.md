---
"@effect-blockchain/starknet": minor
---

Starknet 0.10.0: `fetchNativeMovements` returns the time of the block of each movement as `StarknetNativeMovement.blockTimestamp`, a `bigint` in seconds since the Unix epoch, as on EVM, Solana and Stellar. It is the `timestamp` of the `starknet_getBlockWithTxHashes` header, read once per block holding a movement, which also orders the transactions of the block: the call no longer reads a block only when the node returns no `transaction_index`.

Every other field is unchanged.
