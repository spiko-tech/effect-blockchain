---
"@effect-blockchain/solana": minor
---

`@effect-blockchain/solana` 0.14.0: `SolanaSubmission.make({ signer })` is the `Submission` of `@effect-blockchain/core` 0.6.0 for one Solana signing account, over `SolanaRelayer`. A `TransactionWorkflow` of `@effect-blockchain/workflow` 0.1.0 runs it.

- The intent is `{ instructions }` as plain data (`SolanaSubmission.SolanaIntent`, with `data` in base64). `prepare` is `estimateFees`, the lane is `None`, and there is no `fill`. Each attempt holds its `lastValidBlockHeight`, its `blockhashSlot` and its `computeUnitPrice`.
- `sign` with `previous` attempts, and `replace`, sign only when every earlier attempt is `Expired`: two transactions of the same instructions with different blockhashes can both land. Otherwise `sign` fails with a `SolanaAttemptNotExpired` and `replace` with `NotReplaceableYet`. Both fail with a `SolanaStaleBlockhash` when the blockhash read expires no later than an earlier attempt. `replace` raises the compute unit price with `Submission.bumpFee`, and `Policy.feeCap` is compared with that price, in micro-lamports per compute unit. A price above 2^64 - 1 is `FeeCapReached`.
- `prepare` fails with a `SolanaSignerError` when an instruction marks as signer an account that is neither the signer nor a cosigner.
- `SolanaSubmission.isFinal` is the `isFinal` of a `TransactionWorkflow`: a `SolanaSimulationError` or a `SolanaSignerError` at `prepare`, and a `SolanaAttemptNotExpired` of a finalized attempt at `sign`.
- `SolanaRelayer.fetchTransactionStatus` and `awaitConfirmation` take the `blockhashSlot` of the transaction. With it, `Expired` is answered only when one endpoint has finalized the block closing the window, does not know the transaction and holds its own ledger from that slot on, and `NotFound` otherwise: a node whose ledger starts later has forgotten a transaction that landed. Without it the status is read as in 0.13.0.
- `SolanaRelayer.sign` returns `blockhashSlot`, the slot its blockhash was read at, and its `blockhash` option takes an optional `slot` (`SolanaRelayer.SolanaBlockhash`).
- `SolanaRpc.getRetainedSignatureStatus({ signature })` reads the finalized `getSlot`, `getSignatureStatuses` over the transaction history, then `getFirstAvailableBlock` and `minimumLedgerSlot`, on one endpoint. A hand-written `SolanaRpc` service needs this new member.
