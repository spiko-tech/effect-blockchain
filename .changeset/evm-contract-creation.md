---
"@effect-blockchain/evm": minor
---

New in `@effect-blockchain/evm` 0.16.0: `EvmSubmission` creates contracts. In 0.15.0 `to` was required in `EvmPayload`, in `EvmRelayer.sign` and `estimateFees` and in the transaction a signer receives, so a creation could not be expressed. Every call written for 0.15.0 compiles and behaves as before, and the payloads, attempts and outcomes stored by `@effect-blockchain/evm` 0.15.0 with `@effect-blockchain/workflow` 0.2.0 decode unchanged (`@effect-blockchain/core` 0.7.0 is unchanged).

- `to` is optional in `EvmPayload`, in `EvmRelayer.sign`, in `EvmRelayer.estimateFees` and in `EvmUnsignedTransaction`. Without it the transaction is an EIP-1559 creation whose init code is `data`. `EvmSigner.fromPrivateKey`, `EvmSigner.fromHashSigner` and the signers built on it sign it.
- A transaction with neither `to` nor `data` is refused everywhere: by the signers with an `EvmSignerError`, and by `sign`, `estimateFees` and `EvmSubmission.prepare` with an `EvmSimulationError` of the new reason `MissingInitCode`, before any request.
- `EvmSubmission.prepare` of a creation estimates the init code, then reads with `eth_call` the code it deploys and fails with the new reason `NoCodeDeployed` when there is none. Init code that reverts, that is above the size the chain allows (EIP-3860) or that returns more code than the chain allows (EIP-170) fails with `SimulationFailed`. `EvmSimulationError.reason` is now a union of the three reasons, and all are final for `EvmSubmission.isFinal`.
- `EvmAddress.createdAddress({ sender, nonce })` computes the address of the created contract. The attempts of a creation hold it in the new optional key `contractAddress`, which a replacement keeps. The attempts of a call and the filler have no such key.
- `EvmRelayer.broadcast` reads `max initcode size exceeded` and the `initcode exceeded the allowed size` of Etherlink as `InvalidTransaction`, and the relayer reads the `transaction failed: Halt` of an Etherlink estimate as a failed simulation.
- `@effect-blockchain/evm` 0.15.0 cannot decode a creation payload written by 0.16.0: upgrade every runner before the first creation is submitted.
