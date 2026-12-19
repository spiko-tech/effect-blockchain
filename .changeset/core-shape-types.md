---
"@effect-blockchain/core": minor
"@effect-blockchain/evm": patch
"@effect-blockchain/solana": patch
"@effect-blockchain/starknet": patch
"@effect-blockchain/stellar": patch
---

Add the shape types every chain satisfies to `Confirmations` in `@effect-blockchain/core` 0.4.0: `TransactionStatus`,
`SignedTransaction`, `Relayer`, `NativeMovement`, `BlockRange` and `NativeBalance`, with the `isFinal` and `netOf`
helpers. The relayers of `@effect-blockchain/evm` 0.11.1, `@effect-blockchain/solana` 0.11.1,
`@effect-blockchain/starknet` 0.9.1 and `@effect-blockchain/stellar` 0.12.1 wait with `Confirmations.isFinal`, and
their indexers sum native movements with `Confirmations.netOf`. Their public types are unchanged.
