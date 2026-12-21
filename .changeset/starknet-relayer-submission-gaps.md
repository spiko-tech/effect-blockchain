---
"@effect-blockchain/starknet": minor
---

Close the gaps of `StarknetRelayer` for a caller that stores each step of a submission, in `@effect-blockchain/starknet` 0.12.0. `StarknetRpc.getNonce` takes any block id (`blockNumber`, `blockHash` or `blockTag`), a block number being asked only to an endpoint whose head has reached it. `StarknetRelayer` gains `fetchNonce`, the nonce at the pre-confirmed block that `sign` uses when none is given, and `fetchConfirmedNonce`, the nonce at the last confirmed block with that block's number, measured with the layer's `confirmations` as the `Confirmed` status is: a nonce above the one of a transaction that is in no block means another transaction used it. Both read 0 for an address without a contract. `sign` with a `nonce` and the `fees` of `estimateFees` is now documented and tested to send no request.

The documentation of `InvalidNonce` and `ReplacementUnderpriced` now states what a node does with a second transaction at a nonce: the Starknet 0.14.4 sequencer replaces the one in its mempool when both the `tip` and the `l2Gas` `maxPricePerUnit` are at least 10% higher, and answers `INVALID_TRANSACTION_NONCE`, so `InvalidNonce`, otherwise. starknet-devnet 0.7.1 has no mempool and always answers `InvalidNonce`.

Breaking: a `StarknetRelayer` service built by hand, as a test fake, must implement `fetchNonce` and `fetchConfirmedNonce`.
