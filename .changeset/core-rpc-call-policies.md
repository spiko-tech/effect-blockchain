---
"@effect-blockchain/core": patch
"@effect-blockchain/evm": patch
"@effect-blockchain/solana": patch
"@effect-blockchain/starknet": patch
"@effect-blockchain/stellar": patch
---

The JSON-RPC engine holds the call policies every chain repeated: a call with fallback, a call only answered by an endpoint whose head reached a block, a call pinned to the endpoint of its cursor, and the head of an endpoint. The four chain RPC layers use them. No public API or behavior changes.
