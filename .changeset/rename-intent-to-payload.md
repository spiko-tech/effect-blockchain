---
"@effect-blockchain/core": minor
"@effect-blockchain/evm": minor
"@effect-blockchain/solana": minor
"@effect-blockchain/starknet": minor
"@effect-blockchain/stellar": minor
"@effect-blockchain/workflow": minor
---

Rename `intent` to `payload`: what a submission sends is the content of a transaction in the format of its chain, without its sequence, its fees and its signature. This is a breaking change of `@effect-blockchain/core` 0.7.0, `@effect-blockchain/evm` 0.15.0, `@effect-blockchain/solana` 0.15.0, `@effect-blockchain/starknet` 0.13.0, `@effect-blockchain/stellar` 0.16.0 and `@effect-blockchain/workflow` 0.2.0.

- The `intent` field of the options of `prepare`, `lane`, `sign`, `observe`, `replace` and `fill` of `Submission`, of `schemas`, and of the input of `TransactionWorkflow.execute`, is now `payload`: `transfers.workflow.execute({ key, payload })`.
- `EvmIntent`, `SolanaIntent`, `StarknetSubmissionIntent` and `StellarSubmissionIntent` are now `EvmPayload`, `SolanaPayload`, `StarknetSubmissionPayload` and `StellarSubmissionPayload`.
- `TransactionWorkflow.Payload`, the input of an execution, is now `TransactionWorkflow.Input`.
- The journal of an execution started with `@effect-blockchain/workflow` 0.1.0 stores `intent` and is not read by 0.2.0: let these executions end before the upgrade.
