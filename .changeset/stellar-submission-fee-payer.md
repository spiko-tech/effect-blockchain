---
"@effect-blockchain/stellar": minor
---

`StellarSubmission.make` takes a `feePayer`: an account other than the source of the transaction, which signs and
pays a fee bump (CAP-0015) around every attempt, the first one included, and the fee bumps of `replace`. The
transaction itself offers no inclusion fee, so its source account, the `signer` or the `channel`, needs no XLM above
its minimum balance. The `hash` of an attempt is then the hash of its fee bump and `inner` the hash of the
transaction. The lane and the sequence number stay those of the source account, and one fee payer serves several
submissions at once. `StellarRelayer.Refused` gains an optional `inner`, `true` when a node refused the transaction a
fee bump wraps (`txFeeBumpInnerFailed`), and `StellarSubmission.isFinal` reads the refusals of a fee bump for its fee
source (`txInsufficientBalance`, `txNoAccount`, `txBadAuth`) as retryable.

Without `feePayer` nothing changes. The new fields are optional: the journal of an execution started on
`@effect-blockchain/stellar` 0.16.0 with `@effect-blockchain/workflow` 0.2.0 and `@effect-blockchain/core` 0.7.0
decodes on `@effect-blockchain/stellar` 0.17.0, and goes on with the options of the process that runs it.
