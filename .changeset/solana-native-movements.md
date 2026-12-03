---
"@effect-blockchain/solana": minor
---

Fetch native movements per transaction

- `SolanaIndexer.fetchNativeMovements({ address, fromBlock, toBlock, retry? })` returns one `SolanaNativeMovement` (`{ transactionHash, block, change, fee, failed }`) per transaction of the slot range that changed the lamports of `address` or that it paid for, ordered by slot. `change` is the signed net change with the fee excluded, and `fee` is 0 when `address` is not the fee payer.
- The call fails with `SolanaNativeMovementsMismatch` (`{ address, fromBlock, toBlock, expected, actual }`) unless the records add up to the balance at the end of `toBlock` minus the balance at the end of `fromBlock - 1`.
- `SolanaIndexer.nativeChange(transaction, address)` returns `postBalances - preBalances` of an address in a `json` transaction, none when the address is not one of its accounts.
