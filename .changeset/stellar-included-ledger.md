---
"@effect-blockchain/stellar": patch
---

`StellarSubmission.observe` in `@effect-blockchain/stellar` 0.16.0 answers that an attempt left its ledger, after an `Included` observation, only when a node that holds that ledger answers `NOT_FOUND` to `getTransaction`: its `latestLedger` is at or above the ledger and its `oldestLedger` at or below it. In 0.15.0 a node behind that ledger made the workflow tell its hooks `Reorganized`, then `Included` again, with a `confirmations` above 0. The check adds 1 request to such a read.
