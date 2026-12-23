---
"@effect-blockchain/solana": minor
---

Fixed in `@effect-blockchain/solana` 0.15.0: behind a provider that balances its requests between nodes at different slots, a node behind the slot of an included transaction made the workflow tell its hooks `Reorganized`, then `Included` again. `SolanaRelayer.fetchTransactionStatus` takes the new optional field `includedAt`, the slot an earlier read saw the transaction in: a node that does not know the transaction and whose answer carries a lower slot answers `Included` at that slot again. `SolanaSubmission.observe` gives it the slot of the last `Included` observation. No request is added.

Also fixed in 0.15.0: the second status read of the `Expired` proof (`SolanaRpc.getRetainedSignatureStatus`) is now taken only from a node whose slot reached the block closing the window of the transaction. In 0.14.0 a load-balanced URL could answer the finalized slot from a node at that block and the status from a node behind the block of the transaction, and `fetchTransactionStatus` answered `Expired` for a transaction that had landed: `SolanaSubmission` then signed the instructions again with a new blockhash.
