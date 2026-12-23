---
"@effect-blockchain/starknet": minor
"@effect-blockchain/core": patch
---

`@effect-blockchain/starknet` 0.13.0 reads the refusals a node answers under the code of another one, and lets `StarknetSubmission` fill a nonce on an account contract that refuses an `INVOKE` without a call.

- `StarknetSubmission.make` takes `fillerCalls`, the calls of the `INVOKE` that `fill` signs. It defaults to no call, as in 0.12.0. A Braavos account (v1.2.0) refuses that `INVOKE`: with `fillerCalls` of one transfer of 0 STRK to the account itself, its nonce is filled (checked on Madara 0.11.0-alpha.9 and starknet-devnet 0.12.0).
- `StarknetRelayer.broadcast` fails with `ReplacementUnderpriced` when a node answers the code 52 of a used nonce and says in the `data` of its error that its mempool holds the nonce: `MempoolError(DuplicateNonce { .. })` of the Starknet sequencer through Juno, and the wording of Madara 0.11.0-alpha.9. In 0.12.0 it failed with `InvalidNonce`.
- `StarknetRelayer.broadcast` fails with `InsufficientResources` when the L2 gas price of the transaction is under the price of the block, which the sequencer answers through Juno as the code 63, "An unexpected error occurred", and Madara as the code 55. In 0.12.0 it failed with the `StarknetRpcError` of the node, or with `ValidationFailure`, which `StarknetSubmission.isFinal` reads as final.
- `SimulationFailed.error` of a `StarknetSimulationError` is the reason of the revert, read in the `data` of the node's error, as `ERC20: insufficient balance`. In 0.12.0 it was the message of the node, "Transaction execution error".
- `StarknetRpc.getTransactionStatus` reads the `"execution_status": null` that Madara 0.11.0-alpha.9 answers for a transaction it has only received. In 0.12.0 it failed with `InvalidResponse`.

`@effect-blockchain/core` 0.6.1 keeps the `data` member of a JSON-RPC error object, which 0.6.0 dropped, for the adapters that read it.
