---
"@effect-blockchain/starknet": minor
---

Fixed in `@effect-blockchain/starknet` 0.13.0: `StarknetSubmission.observe` answered `SequenceTaken` for a transaction that was confirmed, behind a provider that balances its requests between nodes at different heads. In 0.12.0 it read the status of each attempt after a read of the head, in two requests: the second could be answered by a node behind the block of the attempt, whose `TXN_HASH_NOT_FOUND` ended the execution.

- `observe` now looks for the transaction that used the nonce. It finds the block where the nonce of the account passed the one of the attempts (`starknet_getNonce` at block numbers, at most 64 reads), reads that block with `starknet_getBlockWithReceipts`, and looks in it for the transaction of the account at that nonce. An attempt found there is `Confirmed` or `Failed`. Any other transaction is `SequenceTaken`, with its hash in the new field `usedBy`. Checked on starknet-devnet 0.12.0 (JSON-RPC 0.10.2).
- A read that no endpoint answers, a block without such a transaction and 64 reads without the block conclude nothing: the attempts stay observed.
- After an `Included` observation, `observe` answers that the attempt left its block only when `starknet_getBlockWithTxHashes` answers a block at that height without it. In 0.12.0 a node behind that block made the workflow tell its hooks `Reorganized`, then `Included` again.
- The requests of a read are unchanged while the nonce is unused or an attempt is read in a block. The search adds at most 65, and the check after `Included` adds 1.
