---
"@effect-blockchain/starknet": minor
---

Add the `StarknetSubmission` module to `@effect-blockchain/starknet` 0.12.0: the `Submission` of `@effect-blockchain/core` 0.6.0 for the `INVOKE` transactions of one account, over `StarknetRelayer` and `StarknetRpc`, which the `TransactionWorkflow` of `@effect-blockchain/workflow` 0.1.0 runs. `StarknetSubmission.make({ network, signer })` returns it, with the schemas of its intent (the calls), its prepared fees, its attempt (a signed `INVOKE` with its nonce), its failure reason, its observation and its errors.

- The lane is a `Counter` keyed by `starknet:<chain ID>:<address>`, whose floor is `StarknetRelayer.fetchNonce`.
- `prepare` calls `estimateFees`, and `sign` signs those fees at the allocated nonce without a request.
- `observe` folds the status of every attempt, and answers `SequenceTaken` when `fetchConfirmedNonce` is above the nonce while an endpoint that has reached that confirmed block knows no attempt in a block. A reverted attempt is `Failed`. There is no `Expired`.
- `replace` signs the same calls at the same nonce, with the `tip` and the `l2Gas` `maxPricePerUnit` raised by the higher of `policy.feeMultiplier` and the 10% the Starknet 0.14.4 sequencer asks for (`REPLACEMENT_PERCENT`), each by at least 1 FRI, so a `tip` of 0 becomes 1. `policy.feeCap` bounds the sum of that price and that tip, in FRI per unit of L2 gas.
- `fill` signs an `INVOKE` with an empty call list, which OpenZeppelin and Argent accounts run and which only uses the nonce. It replaces the last attempt with the fees `replace` would offer from `policy`, and fails with `FeeCapReached` as `replace` does.
- `StarknetSubmission.isFinal` is the `isFinal` of `TransactionWorkflow.make`: a `StarknetSimulationError` ends `prepare`, a `ValidationFailure` ends `broadcast`, and no other error is final. `InvalidNonce` is not, as a node answers it for a used nonce and for a replacement it refuses alike.

A replacement that a mempool accepts is verified against the sequencer source only: starknet-devnet 0.7.1 has no mempool.
