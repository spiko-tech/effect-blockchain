---
"@effect-blockchain/evm": minor
---

Add `EvmContract`: `EvmContract.make({ address, abi })` types the calls of a contract from an ABI declared `as const`, with viem 2.58 encoding and decoding. `read` calls a `view` or `pure` function with `eth_call` and decodes its result, `write` encodes a state-changing call as the `to`, `data` and `value` of `EvmRelayer.sign`, `simulate` runs any function with `eth_simulateV1` and fails a revert with a `Reverted` reason holding the decoded custom error, `Error(string)` or `Panic(uint256)`, and `decodeRevert` decodes revert data. Arguments that do not encode and data that does not decode fail with an `EvmContractError`.
