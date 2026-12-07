---
"@effect-blockchain/evm": minor
---

`EvmIndexer.fetchNativeMovements` 0.9.0 can bisect the balance of an address with code

- `codeScan: "bisect"` finds the changed blocks of an address with code (a multisig, a smart account) by bisection on its balance: one `eth_getBalance` per halving, at most `ceil(log2(n))` per changed block of a range of `n` blocks, where `"everyBlock"` reads one per block.
- `codeScan` defaults to `"everyBlock"`, the behaviour of 0.8.0. An address without code is read as in 0.8.0 with either value.
- With `"bisect"`, transfers in and out of an address with code that cancel between two blocks read with the same balance are not returned, and the range check still passes.
- `EvmIndexerCodeScan` is the type of the option.
