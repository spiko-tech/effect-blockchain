---
"@effect-blockchain/evm": minor
---

`EvmRpc` covers the standard methods of the execution-apis spec (`eth`, `net`, `web3` and the raw `debug` reads), without filters, uncles, mining or the methods a node signs with its own keys. New methods: `getBlockByHash`, `getBlockTransactionCountByHash`, `getBlockTransactionCountByNumber`, `getTransactionByBlockHashAndIndex`, `getTransactionByBlockNumberAndIndex`, `getStorageAt`, `getProof`, `gasPrice`, `maxPriorityFeePerGas`, `blobBaseFee`, `createAccessList`, `simulateV1`, `syncing`, `version`, `listening`, `peerCount`, `clientVersion`, `sha3`, `getRawBlock`, `getRawHeader`, `getRawReceipts`, `getRawTransaction` and `getBadBlocks`.

`EvmBlockTag` adds `safe`, `finalized` and `earliest`. The new state reads take an `EvmBlockId`: an `EvmBlockPosition` or a `blockHash` (EIP-1898). A stub of the `EvmRpc` service needs the new members.
