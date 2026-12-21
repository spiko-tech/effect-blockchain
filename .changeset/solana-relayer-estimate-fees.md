---
"@effect-blockchain/solana": minor
---

`@effect-blockchain/solana` 0.14.0: `SolanaRelayer.estimateFees` returns the compute unit limit and price of a transaction before it is signed.

- `estimateFees({ address, instructions })`, or `{ signer, instructions }`, simulates the instructions paid by that account without a signature and without reading a blockhash, and returns a `SolanaComputeBudget` (`{ fees, computeUnitLimit }`) with the layer's fee strategy and `computeUnitMultiplier`. Instructions that would fail fail with the `SolanaSimulationError` of `sign`.
- `sign({ signer, instructions, ...budget })` reads only the latest blockhash, and nothing with a `blockhash` too. `sign` without these values estimates them as before, now while it reads the blockhash.
- `broadcast` returns the hash of a transaction that landed before its blockhash expired, where it failed with `BlockhashNotFound`: the node checks the blockhash before its status cache, so `broadcast` reads the status of the transaction on that answer.
- The module header states when instructions may be signed again: once every transaction signed before is `Expired`.
