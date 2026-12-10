---
"@effect-blockchain/evm": patch
---

Decode a receipt whose `l1Fee`, `blobGasUsed` or `blobGasPrice` is `null`, as Base sends them on non-blob transactions, like one without the key. Before 0.9.1, one such receipt failed `eth_getTransactionReceipt`, the whole `eth_getBlockReceipts` block and `fetchNativeMovements`.
