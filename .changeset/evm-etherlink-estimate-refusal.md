---
"@effect-blockchain/evm": patch
---

Fixed in `@effect-blockchain/evm` 0.15.0: `EvmRelayer.estimateFees` and `sign` now fail with an `EvmSimulationError` when octez-evm-node 0.69 (Etherlink) refuses an estimate. That node answers `execution reverted` and `Invalid run transaction: transaction validation error` with the code -32005, which `EvmRpc` reads as `Unavailable`, so in 0.14.0 the call failed with a retryable `EvmRpcError` and the `prepare` step of a transaction workflow retried a reverting call without end.
