---
"@effect-blockchain/starknet": patch
---

Fix in `@effect-blockchain/starknet` 0.14.0: `StarknetRelayer.estimateFees` and `StarknetRelayer.sign` no longer fail with a `StarknetSimulationError` when the nonce of the account moves between their two requests. In 0.13.0 they read the nonce with `starknet_getNonce`, then estimated with `starknet_estimateFee`. When the node executed another transaction of the account in between, the estimate ran at a used nonce and the node answered `TRANSACTION_EXECUTION_ERROR` ("Invalid transaction nonce of contract at address [...]. Account nonce: 0x2; got: 0x1." on Madara 0.11.0-alpha.9), as it does for calls that revert. `StarknetSubmission.isFinal` reads that error as final at `prepare`, so the second of two submissions of one account in flight at once could end `Rejected` with a payload that does not revert.

- An estimate that failed at a nonce the relayer read is now kept unless the account is past that nonce. When it is, the estimate is made again at the nonce just read: one more `starknet_getNonce` after a failed estimate, and one more `starknet_estimateFee` when the nonce moved up.
- An estimate at a `nonce` the caller gives is not made again.
- Nothing changes in the types, in the errors or in what `StarknetSubmission` stores with `@effect-blockchain/workflow` 0.2.0 and `@effect-blockchain/core` 0.7.0.
