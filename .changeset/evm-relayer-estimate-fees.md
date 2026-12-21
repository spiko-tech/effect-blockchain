---
"@effect-blockchain/evm": minor
---

`EvmRelayer` in `@effect-blockchain/evm` 0.14.0 separates the estimates from the signature, so that a caller can simulate a transaction before it takes a nonce. `estimateFees` takes `{ signer }` or `{ address }` with `to`, `data` and `value`, and returns the `{ gas, fees }` that `sign` would use: `eth_estimateGas` times the layer's `gasMultiplier`, and the layer's fee strategy. A call the node refuses to estimate fails with an `EvmSimulationError`, as in `sign`. `sign` given `nonce`, `gas` and `fees` sends no request. `fetchNonce` reads the pending transaction count of an address, the nonce `sign` uses when none is given. `fetchConfirmedNonce` reads the transaction count at the last confirmed block, with that block, using the layer's `confirmations`: every nonce below it is used by a transaction that `fetchTransactionStatus` reports as `Confirmed` or `Failed`. The module documents how a replacement is signed.

Breaking: a hand-built `EvmRelayer` service (`EvmRelayer.of`, `Layer.succeed`) needs the three new members, `estimateFees`, `fetchNonce` and `fetchConfirmedNonce`. `sign` is unchanged.
