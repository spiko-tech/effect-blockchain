---
"@effect-blockchain/evm": patch
---

Fix `EvmRelayer.broadcast` in `@effect-blockchain/evm` 0.14.1: go-ethereum's refusal `transaction gas price below minimum`, which a node answers for a priority fee under its `miner.gasprice` (measured on go-ethereum 1.17.12), now fails with an `EvmBroadcastError` of reason `FeeTooLow`. It failed with the `EvmRpcError` of the node before.
