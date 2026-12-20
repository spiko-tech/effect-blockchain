---
"@effect-blockchain/solana": patch
"@effect-blockchain/stellar": patch
---

`SolanaSimulationError` and `StellarSimulationError` carry a `cause`, as `EvmSimulationError` and `StarknetSimulationError` do, and the Solana native movement mismatch message uses the wording of the other chains.

- Solana 0.11.1: `SolanaSimulationError.cause` is an `Error` holding the `err` of the `simulateTransaction` reply. `SolanaNativeMovementsMismatch.message` reads "add up to" instead of "sum to".
- Stellar 0.12.1: `StellarSimulationError.cause` is an `Error` holding the `error` or the `restorePreamble` of the `simulateTransaction` reply, or naming the authorization entry no signer covers.
