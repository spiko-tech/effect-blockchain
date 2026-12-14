---
"@effect-blockchain/starknet": minor
---

`StarknetRpc` covers every method of the Starknet JSON-RPC spec v0.10 read, trace and write APIs. New methods: `specVersion`, `blockHashAndNumber`, `syncing`, `getBlockWithTxs`, `getBlockWithReceipts`, `getBlockTransactionCount`, `getStateUpdate`, `getStorageAt`, `getTransactionByHash`, `getTransactionByBlockIdAndIndex`, `getClass`, `getClassAt`, `getStorageProof`, `getMessagesStatus`, `estimateMessageFee`, `traceTransaction`, `traceBlockTransactions`, `simulateTransactions` and `addDeclareTransaction`, with the `StarknetDeclareTransaction` model.

Each new read takes a `StarknetBlockId`: a `blockNumber`, only asked to an endpoint whose head has reached it, a `blockHash` or a `blockTag`. `StarknetBlockTag` adds `l1_accepted`. Contract classes, traces and storage proofs are returned as JSON objects under their JSON-RPC names. A stub of the `StarknetRpc` service needs the new members.
