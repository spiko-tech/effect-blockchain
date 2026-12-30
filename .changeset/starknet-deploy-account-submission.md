---
"@effect-blockchain/starknet": minor
---

Add `StarknetSubmission.makeDeployAccount`, the `Submission` of the `DEPLOY_ACCOUNT` of an account, to `@effect-blockchain/starknet` 0.14.0. It runs under the `TransactionWorkflow` of `@effect-blockchain/workflow` 0.2.0 over `@effect-blockchain/core` 0.7.0, which do not change.

- `makeDeployAccount({ network, signer })` takes the payload `{ classHash, salt, constructorCalldata }`. Its lane is the `Counter` of the account the payload deploys, with the key `make` gives for that account: one sequencer allocates the nonce 0 to the deployment and the next ones to the `INVOKE`s of the account.
- `prepare` fails with `StarknetDeployAccountError` of reason `AddressMismatch` when the payload does not deploy at `signer.address`, and of reason `AccountAlreadyDeployed` when the nonce of the address is above 0. It estimates the deployment: OpenZeppelin and Argent accounts (0.4.0, 0.5.0) are estimated, the base class of a Braavos account (v1.2.0) is not and fails with a `StarknetSimulationError`.
- `sign` signs at the nonce 0 and fails with the reason `SequenceNotZero` for another sequence. There is no `fill`.
- An account that another transaction deployed after the signature is observed as `SequenceTaken`, with the hash of that transaction as `usedBy`.
- `StarknetSubmission.isFinal` now takes a `StarknetDeployAccountSubmissionError`, which contains every `StarknetSubmissionError`. Its answers for the errors of `make` are the same. A `StarknetDeployAccountError` is final at any step, and a `StarknetRpcError` of code 28 (`CLASS_HASH_NOT_FOUND`) is final at `broadcast`.
- `StarknetRelayer.broadcast` now fails with the reason `InsufficientFunds` when a node answers that the resource bounds exceed the balance under the code 55, as Madara 0.11.0-alpha.9 and the validator of the sequencer word it. It was `ValidationFailure`, which `isFinal` ends a submission on: the attempt of an `INVOKE` or of a `DEPLOY_ACCOUNT` refused for the balance is now sent again.
- The payload, the attempts and the errors that `StarknetSubmission.make` of 0.13.0 stored are read unchanged.
