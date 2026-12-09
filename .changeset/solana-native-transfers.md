---
"@effect-blockchain/solana": minor
---

`SolanaIndexer.fetchNativeMovements` 0.9.0 returns the counterparties of each movement

- `SolanaNativeMovement` gets `valueIn`, `valueOut` and `transfers`, the lamport transfers from or to the address in execution order, decoded from the instructions and inner instructions of the `getTransaction` it already reads: no new request.
- `SolanaNativeTransfer` holds `from`, `to`, `value`, `instructionIndex` and `innerIndex`. The decoded instructions are System `CreateAccount`, `CreateAccountWithSeed`, `Transfer`, `TransferWithSeed` and `WithdrawNonceAccount`, Stake `Withdraw`, and Token or Token-2022 `CloseAccount`, with accounts resolved through lookup tables.
- Lamports moved by any other program come last as one transfer with a `null` `from` or `to`, so `valueIn - valueOut` always equals `change`. A failed transaction has no transfers.
- `change`, `fee` and `failed` are unchanged from 0.8.0. A transaction whose transfers to and from the address cancel out is now returned with them.
