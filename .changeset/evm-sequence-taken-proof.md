---
"@effect-blockchain/evm": minor
---

Fixed in `@effect-blockchain/evm` 0.15.0: `EvmSubmission.observe` answered `SequenceTaken` for a transaction that was confirmed, behind a provider that balances its requests between nodes at different heads. In 0.14.0 it read the receipt of each attempt after a read of the head, in two requests: the first could be answered by a node at the head and the second by a node behind the block of the attempt, whose `null` ended the execution, and an application that then paid again paid twice.

- `observe` now looks for the transaction that used the nonce. It finds the block where the nonce of the account passed the one of the attempts (`eth_getTransactionCount` at block numbers, at most 64 reads), reads that block with its transactions, and looks in it for the transaction of the account at that nonce. An attempt found there is `Confirmed` or `Failed`. Any other transaction is `SequenceTaken`, with its hash in the new field `usedBy`.
- A read that no endpoint answers, a block without such a transaction and 64 reads without the block conclude nothing: the attempts stay observed. This is the case while the nonce was used before the state history of every endpoint (128 blocks on a go-ethereum full node), and when an EIP-7702 authorization or a contract created by delegated code used the nonce without a transaction of the account. 0.14.0 answered `SequenceTaken` there.
- After an `Included` observation, `observe` answers that the attempt left its block only when `eth_getBlockByNumber` answers a block at that height without it. In 0.14.0 a node behind that block made the workflow tell its hooks `Reorganized`, then `Included` again.
- The requests of a read are unchanged while the nonce is unused or an attempt is read in a block: 2, and 2 for each attempt. The search adds at most 66, and the check after `Included` adds 1.
