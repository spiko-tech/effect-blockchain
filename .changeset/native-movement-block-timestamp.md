---
"@effect-blockchain/evm": minor
"@effect-blockchain/stellar": minor
"@effect-blockchain/solana": minor
---

`fetchNativeMovements` returns the time of the block of each movement as `blockTimestamp`, a `bigint` in seconds since the Unix epoch, under the same name on the three packages. It is read from a response the call already fetches: no new request.

- EVM 0.9.1: `EvmNativeMovement.blockTimestamp` is the `timestamp` of the `eth_getBlockByNumber` block.
- Stellar 0.10.0: `StellarNativeMovement.blockTimestamp` is the ledger close time, the `createdAt` of the `getTransaction` reply.
- Solana 0.9.0: `SolanaNativeMovement.blockTimestamp` is the `blockTime` of `getTransaction`, else the one of the `getSignaturesForAddress` entry. When neither has one, the call fails with an `InvalidResponse` `SolanaRpcError` naming the slot.

Every other field is unchanged.
