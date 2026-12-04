---
"@effect-blockchain/stellar": minor
---

Fetch the native movements of an account per transaction.

- `StellarIndexer.fetchNativeMovements({ address, fromBlock, toBlock, retry? })` returns one `StellarNativeMovement` per transaction that moved XLM from or to the account or made it pay a fee: `{ transactionHash, block, transactionIndex, valueIn, valueOut, fee, failed, transfers }`, in stroops, ordered by ledger then by application order.
- It reads the `transfer`, `mint`, `burn`, `clawback` and `fee` events of the native asset contract (CAP-67), those of failed transactions included, and each transaction with `getTransaction` for its status and its application order. A Soroban fee refund is deducted from `fee`.
- A `StellarNativeTransfer` is `{ kind, from?, to?, value, operationIndex }`: an end is the strkey of an account, a contract, a claimable balance or a liquidity pool.
- Each range of at most `maxBlockRange` ledgers is checked against the change of the account balance and fails with `StellarNativeMovementsMismatch` when they differ.
- `StellarRpc.getTransaction` names the `endpoint` that answered in its reply (`StellarTransactionInfo.endpoint`), so an error raised from a `NOT_FOUND` reply names it. A reply built by hand needs the field.
