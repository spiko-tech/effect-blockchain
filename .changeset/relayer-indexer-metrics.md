---
"@effect-blockchain/core": minor
"@effect-blockchain/evm": minor
"@effect-blockchain/solana": minor
"@effect-blockchain/starknet": minor
"@effect-blockchain/stellar": minor
---

Add relayer and indexer metrics, recorded with `effect/Metric` next to the RPC metrics. `Confirmations` in `@effect-blockchain/core` 0.4.0 exports `signsMetric` (`effect_blockchain_relayer_signs_total`), `broadcastsMetric` (`effect_blockchain_relayer_broadcasts_total`) and `confirmedBlockMetric` (`effect_blockchain_indexer_confirmed_block`), with `recordOutcome` and `recordConfirmedBlock`. The relayers of `@effect-blockchain/evm` 0.12.0, `@effect-blockchain/solana` 0.12.0, `@effect-blockchain/starknet` 0.10.0 and `@effect-blockchain/stellar` 0.13.0 count each `sign` (with `signDeployAccount` on Starknet and `feeBump` on Stellar) and each `broadcast` by `network` and `outcome`, `success` or the tag of the error's reason, and their indexers set the confirmed block gauge on every `lastConfirmedBlock`. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#metrics.
