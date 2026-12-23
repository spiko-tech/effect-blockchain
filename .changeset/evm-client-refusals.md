---
"@effect-blockchain/evm": minor
---

Classify the refusals of every client in `@effect-blockchain/evm` 0.15.0. The messages were checked on go-ethereum 1.17.12, Bor 2.13.2, reth 2.12.1, Anvil 1.9.0, Nitro 3.13.0 and octez-evm-node 0.69, and read in the source of Erigon 3.8.3, Nethermind 2.3.0 and Besu 26.12.1.

- `EvmBroadcastError` has four new reasons. `NonceTooHigh` is the answer of a node that keeps no transaction behind a gap (Nitro `nonce too high`, Erigon `nonce gap too large`, Nethermind `nonce is too distant`). `PoolFull` is a pool or a sender at its limit (`txpool is full`, `transaction pool is full`, Etherlink `Limit of transaction for a user was reached`). `FeeTooHigh` is the cap of the node on the fee of one transaction (`exceeds the configured cap`, `fee cap exceeded`). `InvalidTransaction` is a transaction no node of the chain takes: intrinsic gas, gas limit above the block or the protocol cap, priority fee above the maximum fee, unknown type, undecodable bytes. These answers failed with the `EvmRpcError` of the node before.
- `EvmSubmission.isFinal` in 0.15.0 answers true for a broadcast refused with `InvalidTransaction`, so the workflow abandons the attempt at once. In 0.14.0 it broadcast it again until the caller cancelled.
- Fixed in 0.15.0: Erigon `could not replace existing tx` is now `ReplacementUnderpriced`, Besu `Upfront gas cost exceeds account balance` is now `InsufficientFunds`, and Besu `Gas price below current base fee`, reth and Erigon `fee too low` and Etherlink `Max gas fee too low` are now `FeeTooLow`. All of them failed with an `EvmRpcError` in 0.14.0.
- `EvmRelayer.estimateFees` in 0.15.0 offers a priority fee of at least 25 gwei on Polygon and Polygon Amoy, the minimum a Bor 2.13.2 node takes into its pool. `EvmFeeEstimate` has the new optional field `minimumPriorityFeePerGas` for that floor. In 0.14.0 a quiet fee history gave a lower fee, and the node refused the transaction with `transaction gas price below minimum`.
