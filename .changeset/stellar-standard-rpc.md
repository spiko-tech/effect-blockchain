---
"@effect-blockchain/stellar": minor
---

`StellarRpc` covers every Stellar RPC method with `getTransactions` and `getVersionInfo`. `getTransactions` reads one page of the transactions applied from `startLedger` on, or after a cursor pinned to the endpoint that issued it, like `getLedgers`. `getVersionInfo` reads the version of the answering endpoint. A stub of the `StellarRpc` service needs both members.
