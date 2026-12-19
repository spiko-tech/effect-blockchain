---
"@effect-blockchain/evm": minor
---

`EvmRpc.call` and `EvmRpc.estimateGas` take the call fields of an `EvmCallRequest` and a block like the other state reads of `EvmRpc` 0.11.0: a `blockTag`, a `blockNumber` sent only to an endpoint whose head has reached it, or a `blockHash` (EIP-1898). The block of `estimateGas` is optional and left out of the request when not given, as in 0.11.0.

Breaking: `EvmRpc.call` takes an `EvmCallRequest & EvmBlockId` instead of `{ to, data, from?, blockTag }`. `to` and `data` become optional, and a call at `blockNumber` fails with `Lagging` when no endpoint has reached it.

Breaking: `EvmRpc.estimateGas` takes an `EvmCallRequest & Partial<EvmBlockId>` instead of `{ from, to, value?, data? }`. `from` and `to` become optional, and a stub of the `EvmRpc` service must accept the new options.
