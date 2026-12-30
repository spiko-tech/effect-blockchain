# @effect-blockchain/evm

## 0.16.0

### Minor Changes

- [#204](https://github.com/spiko-tech/effect-blockchain/pull/204) [`25cc469`](https://github.com/spiko-tech/effect-blockchain/commit/25cc4697ddf79016ca386172d3c5eb52029dc2f5) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - New in `@effect-blockchain/evm` 0.16.0: `EvmSubmission` creates contracts. In 0.15.0 `to` was required in `EvmPayload`, in `EvmRelayer.sign` and `estimateFees` and in the transaction a signer receives, so a creation could not be expressed. Every call written for 0.15.0 compiles and behaves as before, and the payloads, attempts and outcomes stored by `@effect-blockchain/evm` 0.15.0 with `@effect-blockchain/workflow` 0.2.0 decode unchanged (`@effect-blockchain/core` 0.7.0 is unchanged).
  
  - `to` is optional in `EvmPayload`, in `EvmRelayer.sign`, in `EvmRelayer.estimateFees` and in `EvmUnsignedTransaction`. Without it the transaction is an EIP-1559 creation whose init code is `data`. `EvmSigner.fromPrivateKey`, `EvmSigner.fromHashSigner` and the signers built on it sign it.
  - A transaction with neither `to` nor `data` is refused everywhere: by the signers with an `EvmSignerError`, and by `sign`, `estimateFees` and `EvmSubmission.prepare` with an `EvmSimulationError` of the new reason `MissingInitCode`, before any request.
  - `EvmSubmission.prepare` of a creation estimates the init code, then reads with `eth_call` the code it deploys and fails with the new reason `NoCodeDeployed` when there is none. Init code that reverts, that is above the size the chain allows (EIP-3860) or that returns more code than the chain allows (EIP-170) fails with `SimulationFailed`. `EvmSimulationError.reason` is now a union of the three reasons, and all are final for `EvmSubmission.isFinal`.
  - `EvmAddress.createdAddress({ sender, nonce })` computes the address of the created contract. The attempts of a creation hold it in the new optional key `contractAddress`, which a replacement keeps. The attempts of a call and the filler have no such key.
  - `EvmRelayer.broadcast` reads `max initcode size exceeded` and the `initcode exceeded the allowed size` of Etherlink as `InvalidTransaction`, and the relayer reads the `transaction failed: Halt` of an Etherlink estimate as a failed simulation.
  - `@effect-blockchain/evm` 0.15.0 cannot decode a creation payload written by 0.16.0: upgrade every runner before the first creation is submitted.

## 0.15.0

### Minor Changes

- [#191](https://github.com/spiko-tech/effect-blockchain/pull/191) [`706ac9c`](https://github.com/spiko-tech/effect-blockchain/commit/706ac9c928d0455e08d24b7240432fd8a4a2147b) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Classify the refusals of every client in `@effect-blockchain/evm` 0.15.0. The messages were checked on go-ethereum 1.17.12, Bor 2.13.2, reth 2.12.1, Anvil 1.9.0, Nitro 3.13.0 and octez-evm-node 0.69, and read in the source of Erigon 3.8.3, Nethermind 2.3.0 and Besu 26.12.1.
  
  - `EvmBroadcastError` has four new reasons. `NonceTooHigh` is the answer of a node that keeps no transaction behind a gap (Nitro `nonce too high`, Erigon `nonce gap too large`, Nethermind `nonce is too distant`). `PoolFull` is a pool or a sender at its limit (`txpool is full`, `transaction pool is full`, Etherlink `Limit of transaction for a user was reached`). `FeeTooHigh` is the cap of the node on the fee of one transaction (`exceeds the configured cap`, `fee cap exceeded`). `InvalidTransaction` is a transaction no node of the chain takes: intrinsic gas, gas limit above the block or the protocol cap, priority fee above the maximum fee, unknown type, undecodable bytes. These answers failed with the `EvmRpcError` of the node before.
  - `EvmSubmission.isFinal` in 0.15.0 answers true for a broadcast refused with `InvalidTransaction`, so the workflow abandons the attempt at once. In 0.14.0 it broadcast it again until the caller cancelled.
  - Fixed in 0.15.0: Erigon `could not replace existing tx` is now `ReplacementUnderpriced`, Besu `Upfront gas cost exceeds account balance` is now `InsufficientFunds`, and Besu `Gas price below current base fee`, reth and Erigon `fee too low` and Etherlink `Max gas fee too low` are now `FeeTooLow`. All of them failed with an `EvmRpcError` in 0.14.0.
  - `EvmRelayer.estimateFees` in 0.15.0 offers a priority fee of at least 25 gwei on Polygon and Polygon Amoy, the minimum a Bor 2.13.2 node takes into its pool. `EvmFeeEstimate` has the new optional field `minimumPriorityFeePerGas` for that floor. In 0.14.0 a quiet fee history gave a lower fee, and the node refused the transaction with `transaction gas price below minimum`.

- [#200](https://github.com/spiko-tech/effect-blockchain/pull/200) [`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fixed in `@effect-blockchain/evm` 0.15.0: `EvmSubmission.observe` answered `SequenceTaken` for a transaction that was confirmed, behind a provider that balances its requests between nodes at different heads. In 0.14.0 it read the receipt of each attempt after a read of the head, in two requests: the first could be answered by a node at the head and the second by a node behind the block of the attempt, whose `null` ended the execution, and an application that then paid again paid twice.
  
  - `observe` now looks for the transaction that used the nonce. It finds the block where the nonce of the account passed the one of the attempts (`eth_getTransactionCount` at block numbers, at most 64 reads), reads that block with its transactions, and looks in it for the transaction of the account at that nonce. An attempt found there is `Confirmed` or `Failed`. Any other transaction is `SequenceTaken`, with its hash in the new field `usedBy`.
  - A read that no endpoint answers, a block without such a transaction and 64 reads without the block conclude nothing: the attempts stay observed. This is the case while the nonce was used before the state history of every endpoint (128 blocks on a go-ethereum full node), and when an EIP-7702 authorization or a contract created by delegated code used the nonce without a transaction of the account. 0.14.0 answered `SequenceTaken` there.
  - After an `Included` observation, `observe` answers that the attempt left its block only when `eth_getBlockByNumber` answers a block at that height without it. In 0.14.0 a node behind that block made the workflow tell its hooks `Reorganized`, then `Included` again.
  - The requests of a read are unchanged while the nonce is unused or an attempt is read in a block: 2, and 2 for each attempt. The search adds at most 66, and the check after `Included` adds 1.

- [#201](https://github.com/spiko-tech/effect-blockchain/pull/201) [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Rename `intent` to `payload`: what a submission sends is the content of a transaction in the format of its chain, without its sequence, its fees and its signature. This is a breaking change of `@effect-blockchain/core` 0.7.0, `@effect-blockchain/evm` 0.15.0, `@effect-blockchain/solana` 0.15.0, `@effect-blockchain/starknet` 0.13.0, `@effect-blockchain/stellar` 0.16.0 and `@effect-blockchain/workflow` 0.2.0.
  
  - The `intent` field of the options of `prepare`, `lane`, `sign`, `observe`, `replace` and `fill` of `Submission`, of `schemas`, and of the input of `TransactionWorkflow.execute`, is now `payload`: `transfers.workflow.execute({ key, payload })`.
  - `EvmIntent`, `SolanaIntent`, `StarknetSubmissionIntent` and `StellarSubmissionIntent` are now `EvmPayload`, `SolanaPayload`, `StarknetSubmissionPayload` and `StellarSubmissionPayload`.
  - `TransactionWorkflow.Payload`, the input of an execution, is now `TransactionWorkflow.Input`.
  - The journal of an execution started with `@effect-blockchain/workflow` 0.1.0 stores `intent` and is not read by 0.2.0: let these executions end before the upgrade.

### Patch Changes

- [#193](https://github.com/spiko-tech/effect-blockchain/pull/193) [`df3d53b`](https://github.com/spiko-tech/effect-blockchain/commit/df3d53b5c35c97a2fcaf4c4f7d39f4c224fbb4eb) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fixed in `@effect-blockchain/evm` 0.15.0: `EvmRelayer.estimateFees` and `sign` now fail with an `EvmSimulationError` when octez-evm-node 0.69 (Etherlink) refuses an estimate. That node answers `execution reverted` and `Invalid run transaction: transaction validation error` with the code -32005, which `EvmRpc` reads as `Unavailable`, so in 0.14.0 the call failed with a retryable `EvmRpcError` and the `prepare` step of a transaction workflow retried a reverting call without end.

- [#189](https://github.com/spiko-tech/effect-blockchain/pull/189) [`1fa9125`](https://github.com/spiko-tech/effect-blockchain/commit/1fa9125804fd7feba8abfe561b78f6e702f1218f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fix `EvmRelayer.broadcast` in `@effect-blockchain/evm` 0.14.1: go-ethereum's refusal `transaction gas price below minimum`, which a node answers for a priority fee under its `miner.gasprice` (measured on go-ethereum 1.17.12), now fails with an `EvmBroadcastError` of reason `FeeTooLow`. It failed with the `EvmRpcError` of the node before.
- Updated dependencies [[`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4), [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2), [`8d400f2`](https://github.com/spiko-tech/effect-blockchain/commit/8d400f22dfe3a380c276bca85ce5471d21f2eb64)]:
  - @effect-blockchain/core@0.7.0

## 0.14.0

### Minor Changes

- [#173](https://github.com/spiko-tech/effect-blockchain/pull/173) [`82464e7`](https://github.com/spiko-tech/effect-blockchain/commit/82464e74338a894dd0453cf0b4a4a85555a8f73a) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `EvmRelayer` in `@effect-blockchain/evm` 0.14.0 separates the estimates from the signature, so that a caller can simulate a transaction before it takes a nonce. `estimateFees` takes `{ signer }` or `{ address }` with `to`, `data` and `value`, and returns the `{ gas, fees }` that `sign` would use: `eth_estimateGas` times the layer's `gasMultiplier`, and the layer's fee strategy. A call the node refuses to estimate fails with an `EvmSimulationError`, as in `sign`. `sign` given `nonce`, `gas` and `fees` sends no request. `fetchNonce` reads the pending transaction count of an address, the nonce `sign` uses when none is given. `fetchConfirmedNonce` reads the transaction count at the last confirmed block, with that block, using the layer's `confirmations`: every nonce below it is used by a transaction that `fetchTransactionStatus` reports as `Confirmed` or `Failed`. The module documents how a replacement is signed.
  
  Breaking: a hand-built `EvmRelayer` service (`EvmRelayer.of`, `Layer.succeed`) needs the three new members, `estimateFees`, `fetchNonce` and `fetchConfirmedNonce`. `sign` is unchanged.

- [#178](https://github.com/spiko-tech/effect-blockchain/pull/178) [`26d6395`](https://github.com/spiko-tech/effect-blockchain/commit/26d6395cdfe00b38fc8cb61f291399871b9e6cf1) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add `EvmSubmission` to `@effect-blockchain/evm` 0.14.0: the `Submission` of `@effect-blockchain/core` 0.6.0 for one signing account, over `EvmRelayer` and `EvmRpc`. `EvmSubmission.make({ signer, network })` returns it, with the schemas `EvmIntent` (`to`, `data`, `value`), `EvmPrepared` (`gas`, `fees`), `EvmAttempt` (`hash`, `signed`, `nonce`, `gas`, `fees`), `EvmObservation`, `EvmFailureReason` and `EvmSubmissionError`. The lane is a `Counter` keyed `evm:<chainId>:<address>`. `sign` given a sequence sends no request. `observe` answers `SequenceTaken` from the confirmed nonce only when no attempt has a receipt on an endpoint that reached the confirmed block. `replace` keeps the nonce and the gas and raises both fees by the higher of `policy.feeMultiplier` and 10%, at least to a new estimate, with `policy.feeCap` bounding `maxFeePerGas` in wei per gas. `fill` signs a transfer of 0 to the zero address, which runs no code, and replaces the last attempt with the fees `replace` would offer from `policy`, failing with `FeeCapReached` as `replace` does. `EvmSubmission.isFinal` is the `isFinal` option of `TransactionWorkflow.make` in `@effect-blockchain/workflow` 0.1.0, and takes a `Submission.Step`: only a simulation error at `prepare` is final.

### Patch Changes

- Updated dependencies [[`851e30c`](https://github.com/spiko-tech/effect-blockchain/commit/851e30ceea9742eea6ed0440f933b5072255a51f), [`41dc470`](https://github.com/spiko-tech/effect-blockchain/commit/41dc47060f9bd2a06b388b4e9ae934db55d31a48)]:
  - @effect-blockchain/core@0.6.0

## 0.13.0

### Minor Changes

- [#168](https://github.com/spiko-tech/effect-blockchain/pull/168) [`aad6549`](https://github.com/spiko-tech/effect-blockchain/commit/aad6549af823f6a2ce687110a80c482825e419ef) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add relayer and indexer metrics, recorded with `effect/Metric` next to the RPC metrics. `Confirmations` in `@effect-blockchain/core` 0.5.0 exports `signsMetric` (`effect_blockchain_relayer_signs_total`), `broadcastsMetric` (`effect_blockchain_relayer_broadcasts_total`) and `confirmedBlockMetric` (`effect_blockchain_indexer_confirmed_block`), with `recordOutcome` and `recordConfirmedBlock`. The relayers of `@effect-blockchain/evm` 0.13.0, `@effect-blockchain/solana` 0.13.0, `@effect-blockchain/starknet` 0.11.0 and `@effect-blockchain/stellar` 0.14.0 count each `sign` (with `signDeployAccount` on Starknet and `feeBump` on Stellar) and each `broadcast` by `network` and `outcome`, `success` or the tag of the error's reason, and their indexers set the confirmed block gauge on every `lastConfirmedBlock`. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#metrics.

### Patch Changes

- Updated dependencies [[`aad6549`](https://github.com/spiko-tech/effect-blockchain/commit/aad6549af823f6a2ce687110a80c482825e419ef)]:
  - @effect-blockchain/core@0.5.0

## 0.12.0

### Minor Changes

- [#160](https://github.com/spiko-tech/effect-blockchain/pull/160) [`8647ceb`](https://github.com/spiko-tech/effect-blockchain/commit/8647ceba346f5a858e6948abeee39033575147f3) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The `network` option of `EvmRpc.layer`, `SolanaRpc.layer`, `StarknetRpc.layer` and `StellarRpc.layer` takes a preset name, as before, or a custom network for a chain the library does not list: `{ name, chainId, confirmations }` on EVM, `{ name, genesisHash, confirmations }` on Solana, `{ name, chainId, confirmations, feeTokenAddress }` on Starknet and `{ name, passphrase, confirmations }` on Stellar. The network check compares the identity of the network, `name` labels metrics, spans and errors, and `confirmations` is the default of the Relayer and the Indexer. `<Chain>Network.make` resolves a preset name to its network, and `layerConfig` reads either form with `Config.schema(<Chain>Network.<Chain>NetworkInput, path)`. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#networks.
  
  Breaking: `<Chain>Network.<Chain>Network` (`EvmNetwork`, `SolanaNetwork`, `StarknetNetwork`, `StellarNetwork`) is the resolved network struct. The literal union of preset names is now `<Chain>NetworkName`, and `isTestnet` takes one.
  
  Breaking: `<Chain>Rpc.network` is the resolved network struct instead of the preset name: read `rpc.network.name` for the name.
  
  Breaking: `EvmNetwork.toChainId`, `SolanaNetwork.toGenesisHash`, `StarknetNetwork.toChainId`, `StellarNetwork.toPassphrase` and the `defaultConfirmations` of the four chains are removed: read `<Chain>Network.make(name).chainId`, `.genesisHash`, `.passphrase` or `.confirmations`, or the same fields of `rpc.network`.
  
  Breaking: `EvmNetwork.fromChainId` returns the preset network struct instead of its name.
  
  Breaking: the `genesisHash` option of `SolanaRpc.layer` is removed: pass a custom network with that genesis hash.
  
  Breaking: `StarknetNetwork.StarknetChainId` accepts any short string of 1 to 31 ASCII characters instead of `"SN_MAIN" | "SN_SEPOLIA"`, so that a transaction can be signed for a devnet or an appchain.
  
  Breaking: the `network` of a `StellarUnsignedTransaction` and of the entry passed to `StellarSigner.signAuthEntry` is a `StellarNetwork` struct instead of a preset name: read its `passphrase`.

- [#157](https://github.com/spiko-tech/effect-blockchain/pull/157) [`0371b4f`](https://github.com/spiko-tech/effect-blockchain/commit/0371b4f7ac246e75a0a714b92deeb2d2e785d738) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Call a JSON-RPC method the library does not wrap, with the endpoint fallback, retries, network check, spans, metrics and `<Chain>RpcError` reasons of the wrapped methods. `JsonRpc.Method` and `JsonRpc.method` are public in `@effect-blockchain/core` 0.4.0: a method is a `name`, a `params` codec and a `result` codec over `Schema.Json`. `EvmRpc` (0.12.0), `StarknetRpc` (0.10.0) and `StellarRpc` (0.13.0) gain `request(method, params)` and `requestAt(method, params, toBlock)`, only answered by an endpoint whose head has reached `toBlock`. `SolanaRpc` (0.12.0) gains `request`, which reads an integer of the reply as a `number`, or its decimal string beyond `Number.MAX_SAFE_INTEGER`. The rule is in `docs/concepts.md`.
  
  Breaking: `JsonRpc.Method` takes two type parameters (`Params`, `A`) instead of three: the body type `J` is gone, and its `result` codec decodes from `Schema.Json`.
  
  Breaking: a stub of the `EvmRpc`, `StarknetRpc` or `StellarRpc` service needs the new `request` and `requestAt` members, and a stub of `SolanaRpc` the new `request` member.

- [#156](https://github.com/spiko-tech/effect-blockchain/pull/156) [`2e32638`](https://github.com/spiko-tech/effect-blockchain/commit/2e32638411f9159e0ef72b6bf3db8685a620b622) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `EvmRpc.call` and `EvmRpc.estimateGas` take the call fields of an `EvmCallRequest` and a block like the other state reads of `EvmRpc` 0.11.0: a `blockTag`, a `blockNumber` sent only to an endpoint whose head has reached it, or a `blockHash` (EIP-1898). The block of `estimateGas` is optional and left out of the request when not given, as in 0.11.0.
  
  Breaking: `EvmRpc.call` takes an `EvmCallRequest & EvmBlockId` instead of `{ to, data, from?, blockTag }`. `to` and `data` become optional, and a call at `blockNumber` fails with `Lagging` when no endpoint has reached it.
  
  Breaking: `EvmRpc.estimateGas` takes an `EvmCallRequest & Partial<EvmBlockId>` instead of `{ from, to, value?, data? }`. `from` and `to` become optional, and a stub of the `EvmRpc` service must accept the new options.

- [#159](https://github.com/spiko-tech/effect-blockchain/pull/159) [`8db66b2`](https://github.com/spiko-tech/effect-blockchain/commit/8db66b2f3648daa72553c4125e5b2f68bf3a653b) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add `EvmContract`: `EvmContract.make({ address, abi })` types the calls of a contract from an ABI declared `as const`, with viem 2.58 encoding and decoding. `read` calls a `view` or `pure` function with `eth_call` and decodes its result, `write` encodes a state-changing call as the `to`, `data` and `value` of `EvmRelayer.sign`, `simulate` runs any function with `eth_simulateV1` and fails a revert with a `Reverted` reason holding the decoded custom error, `Error(string)` or `Panic(uint256)`, and `decodeRevert` decodes revert data. Arguments that do not encode and data that does not decode fail with an `EvmContractError`.

- [#155](https://github.com/spiko-tech/effect-blockchain/pull/155) [`e6e9ede`](https://github.com/spiko-tech/effect-blockchain/commit/e6e9edee4603730f91fe5b32a80d4cd62c253062) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Signers can be provided through layers. `EvmSigner.layerConfig` (evm 0.12.0), `SolanaSigner.layerConfig` (solana 0.12.0), `StarknetSigner.layerConfig` (starknet 0.10.0) and `StellarSigner.layerConfig` (stellar 0.13.0) provide a `Context.Service` that the application declares per account, with a `<Chain>Signer` shape, from a key read from `Config` (`Config.Redacted`). A custody adapter is provided under the same service with `Layer.succeed`. The existing constructors are unchanged.

- [#161](https://github.com/spiko-tech/effect-blockchain/pull/161) [`f4c6e21`](https://github.com/spiko-tech/effect-blockchain/commit/f4c6e21436fd774f25bf2c9e7136fc24a3828d96) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Invalid options fail with a typed error instead of a defect, with one rule on the four chains, described in `docs/concepts.md#invalid-options`. The new `Options` module of `@effect-blockchain/core` 0.4.0 holds the checks (`NonNegativeInt`, `PositiveInt`, `Multiplier`, `PositiveDuration`, `NonNegativeDuration`) and `validate` and `validateLayer`. Valid options behave as before.
  
  Breaking: `EvmRpc.layer`, `StarknetRpc.layer`, `SolanaRpc.layer` and `StellarRpc.layer` fail with a `Config.ConfigError` (their error type was `never`) when `timeout` is not a positive duration, `retries` is not an integer of at least 0 or `retryDelay` is a negative duration. An unparsable duration was a defect.
  
  Breaking: `EvmIndexer.layer`, `StarknetIndexer.layer` and `StellarIndexer.layer` fail with a `Config.ConfigError` naming `maxBlockRange` when it is not a positive integer, and `SolanaIndexer.layer` names `maxBatchSize`. They died with a `RangeError`.
  
  Breaking: the four `<Chain>Indexer.layer` and `<Chain>Relayer.layer` fail with a `Config.ConfigError` when `confirmations` is not an integer of at least 0, `StarknetIndexer.layer` when `chunkSize` is not a positive integer, and `StellarIndexer.layer` when `limit` is not an integer from 1 to 10000. These options were not checked.
  
  Breaking: `EvmRelayer.layer` (`gasMultiplier`), `StarknetRelayer.layer` (`feeMultiplier`) and `SolanaRelayer.layer` (`computeUnitMultiplier`) fail with a `Config.ConfigError` when the multiplier is not a finite number of at least 1. A multiplier below 1 was accepted and lowered the estimate.
  
  Breaking: `StellarRelayer.layer` fails with a `Config.ConfigError` when `validity` is not a positive integer, and when `resourceFeeMultiplier` is not a finite number of at least 1, which failed each `sign` call with a `StellarSignerError`. A `resourceFeeMultiplier` given to `sign` still fails that call with a `StellarSignerError`.
  
  Breaking: `streamNativeBalance` of the four indexers fails with a `Schema.SchemaError` naming `step` when it is not a positive safe integer, and its error type includes `Schema.SchemaError`. It died with a `RangeError`.

### Patch Changes

- [#162](https://github.com/spiko-tech/effect-blockchain/pull/162) [`7e727a2`](https://github.com/spiko-tech/effect-blockchain/commit/7e727a2b8f5f688a082811b8b27332dabecc548f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add the shape types every chain satisfies to `Confirmations` in `@effect-blockchain/core` 0.4.0: `TransactionStatus`,
  `SignedTransaction`, `Relayer`, `NativeMovement`, `BlockRange` and `NativeBalance`, with the `isFinal` and `netOf`
  helpers. The relayers of `@effect-blockchain/evm` 0.11.1, `@effect-blockchain/solana` 0.11.1,
  `@effect-blockchain/starknet` 0.9.1 and `@effect-blockchain/stellar` 0.12.1 wait with `Confirmations.isFinal`, and
  their indexers sum native movements with `Confirmations.netOf`. Their public types are unchanged.

- [#163](https://github.com/spiko-tech/effect-blockchain/pull/163) [`16bbfed`](https://github.com/spiko-tech/effect-blockchain/commit/16bbfede52aa392418befd0daf275c30b045b55e) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The indexer stream engine moves into `Confirmations` of `@effect-blockchain/core` 0.4.0: `retryTransient` retries an effect while it fails with a transient reason, `followConfirmed` streams a step over the confirmed block ranges, and `sampleConfirmed` streams a sample every `step` confirmed blocks, both with the rules of `docs/concepts.md#indexer-streams`.
  
  `EvmIndexer`, `StarknetIndexer`, `StellarIndexer` and `SolanaIndexer` (except `streamTransactions`) stream through them, with the same public types. One fix: `StellarIndexer.streamNativeBalance` ends when `poll` ends before the next sample is confirmed, like the other chains, where it read the unconfirmed ledger.
- Updated dependencies [[`7e727a2`](https://github.com/spiko-tech/effect-blockchain/commit/7e727a2b8f5f688a082811b8b27332dabecc548f), [`0371b4f`](https://github.com/spiko-tech/effect-blockchain/commit/0371b4f7ac246e75a0a714b92deeb2d2e785d738), [`16bbfed`](https://github.com/spiko-tech/effect-blockchain/commit/16bbfede52aa392418befd0daf275c30b045b55e), [`f4c6e21`](https://github.com/spiko-tech/effect-blockchain/commit/f4c6e21436fd774f25bf2c9e7136fc24a3828d96)]:
  - @effect-blockchain/core@0.4.0

## 0.11.0

### Minor Changes

- [#152](https://github.com/spiko-tech/effect-blockchain/pull/152) [`b4198dd`](https://github.com/spiko-tech/effect-blockchain/commit/b4198dd613751b26bf877ead5a8e91a8de2b1124) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `EvmRpc` covers the standard methods of the execution-apis spec (`eth`, `net`, `web3` and the raw `debug` reads), without filters, uncles, mining or the methods a node signs with its own keys. New methods: `getBlockByHash`, `getBlockTransactionCountByHash`, `getBlockTransactionCountByNumber`, `getTransactionByBlockHashAndIndex`, `getTransactionByBlockNumberAndIndex`, `getStorageAt`, `getProof`, `gasPrice`, `maxPriorityFeePerGas`, `blobBaseFee`, `createAccessList`, `simulateV1`, `syncing`, `version`, `listening`, `peerCount`, `clientVersion`, `sha3`, `getRawBlock`, `getRawHeader`, `getRawReceipts`, `getRawTransaction` and `getBadBlocks`.
  
  `EvmBlockTag` adds `safe`, `finalized` and `earliest`. The new state reads take an `EvmBlockId`: an `EvmBlockPosition` or a `blockHash` (EIP-1898). A stub of the `EvmRpc` service needs the new members.

### Patch Changes

- [#148](https://github.com/spiko-tech/effect-blockchain/pull/148) [`d0597ce`](https://github.com/spiko-tech/effect-blockchain/commit/d0597ce2e350e72f22b4ad74fcf3cbe8dd5b579a) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The JSON-RPC engine holds the call policies every chain repeated: a call with fallback, a call only answered by an endpoint whose head reached a block, a call pinned to the endpoint of its cursor, and the head of an endpoint. The four chain RPC layers use them. No public API or behavior changes.
- Updated dependencies [[`d0597ce`](https://github.com/spiko-tech/effect-blockchain/commit/d0597ce2e350e72f22b4ad74fcf3cbe8dd5b579a)]:
  - @effect-blockchain/core@0.3.1

## 0.10.0

### Minor Changes

- [#146](https://github.com/spiko-tech/effect-blockchain/pull/146) [`151bbd7`](https://github.com/spiko-tech/effect-blockchain/commit/151bbd7a69b17aa903786f008f41cf8a4edd2154) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `fetchNativeMovements` returns the time of the block of each movement as `blockTimestamp`, a `bigint` in seconds since the Unix epoch, under the same name on the three packages. It is read from a response the call already fetches: no new request.
  
  - EVM 0.9.1: `EvmNativeMovement.blockTimestamp` is the `timestamp` of the `eth_getBlockByNumber` block.
  - Stellar 0.10.0: `StellarNativeMovement.blockTimestamp` is the ledger close time, the `createdAt` of the `getTransaction` reply.
  - Solana 0.9.0: `SolanaNativeMovement.blockTimestamp` is the `blockTime` of `getTransaction`, else the one of the `getSignaturesForAddress` entry. When neither has one, the call fails with an `InvalidResponse` `SolanaRpcError` naming the slot.
  
  Every other field is unchanged.

## 0.9.1

### Patch Changes

- [#144](https://github.com/spiko-tech/effect-blockchain/pull/144) [`e26291d`](https://github.com/spiko-tech/effect-blockchain/commit/e26291d642c3d3b7aa0cd8165ae5e5ffb77e32fd) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Decode a receipt whose `l1Fee`, `blobGasUsed` or `blobGasPrice` is `null`, as Base sends them on non-blob transactions, like one without the key. Before 0.9.1, one such receipt failed `eth_getTransactionReceipt`, the whole `eth_getBlockReceipts` block and `fetchNativeMovements`.

## 0.9.0

### Minor Changes

- [#136](https://github.com/spiko-tech/effect-blockchain/pull/136) [`91edad2`](https://github.com/spiko-tech/effect-blockchain/commit/91edad2637e8f9e5014cc26c7091bfbdffebe684) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `EvmIndexer.fetchNativeMovements` 0.9.0 can bisect the balance of an address with code
  
  - `codeScan: "bisect"` finds the changed blocks of an address with code (a multisig, a smart account) by bisection on its balance: one `eth_getBalance` per halving, at most `ceil(log2(n))` per changed block of a range of `n` blocks, where `"everyBlock"` reads one per block.
  - `codeScan` defaults to `"everyBlock"`, the behaviour of 0.8.0. An address without code is read as in 0.8.0 with either value.
  - With `"bisect"`, transfers in and out of an address with code that cancel between two blocks read with the same balance are not returned, and the range check still passes.
  - `EvmIndexerCodeScan` is the type of the option.

## 0.8.0

### Minor Changes

- [#134](https://github.com/spiko-tech/effect-blockchain/pull/134) [`663c18f`](https://github.com/spiko-tech/effect-blockchain/commit/663c18fdc36f3681645dc1888a04c8759ff642fb) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fetch the native movements of an address per transaction.
  
  - `EvmIndexer.fetchNativeMovements({ address, fromBlock, toBlock, retry? })` returns one `EvmNativeMovement` per
    transaction that moved native coin from or to the address or made it pay a fee:
    `{ transactionHash, block, transactionIndex, valueIn, valueOut, fee, failed, transfers }`, in wei, ordered by block
    then by position in the block. Each `EvmNativeTransfer` is `{ from, to, value, internal }`.
  - The changed blocks are found by bisection of the balance and the transaction count for an address without code, and
    by reading the balance at every block for an address with code. Internal transfers are read with
    `debug_traceBlockByNumber`, only for a block its transactions and receipts do not explain.
  - Each range of at most `maxBlockRange` blocks is checked against the change of the balance and fails with
    `EvmNativeMovementsMismatch` when they differ.
  - `EvmIndexer.nativeTransfersOf(address, frame)` lists the transfers of an address in an `EvmCallFrame`.
  - `EvmRpc.getCode` reads `eth_getCode` at a block.
  - `EvmTransactionReceipt` types the optional `contractAddress`.

- [#131](https://github.com/spiko-tech/effect-blockchain/pull/131) [`14f6d79`](https://github.com/spiko-tech/effect-blockchain/commit/14f6d793c077ec7cf826ecd7815aa30b7d2f88d9) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add block receipts, full blocks, call traces and fee fields to `EvmRpc`
  
  - `EvmRpc.getBlockReceipts` reads the receipts of a block in one `eth_getBlockReceipts`, in block order.
  - `EvmRpc.getBlockByNumber` takes `fullTransactions: true` and then returns an `EvmBlockWithTransactions`.
  - `EvmRpc.traceTransaction` and `EvmRpc.traceBlockByNumber` read `debug_traceTransaction` and
    `debug_traceBlockByNumber` with the `callTracer`, as `EvmCallFrame` trees (new `EvmTrace` module).
  - `EvmRpc.getTransactionCount` accepts `blockNumber` besides `blockTag`.
  - `EvmTransactionReceipt` types the optional `l1Fee`, `blobGasUsed` and `blobGasPrice`, and
    `EvmTransaction.totalFee` computes the fee a receipt's sender paid.
  - `EvmBlock` types the optional `withdrawals` (`EvmWithdrawal`).
  - `EvmBlock`, `EvmTransaction` and `EvmTransactionReceipt` keep every field they do not type as the node returned
    it, instead of dropping it.

## 0.7.0

### Minor Changes

- [#123](https://github.com/spiko-tech/effect-blockchain/pull/123) [`952b383`](https://github.com/spiko-tech/effect-blockchain/commit/952b383d6eccdac1e24a2d500bac58c0557a9b75) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read native balances at many blocks in one call
  
  - `EvmIndexer.fetchNativeBalances({ address, blocks, concurrency?, retry? })` returns the balances in the order of `blocks`, with one `eth_getBalance` per distinct block and none for an empty `blocks`. `concurrency` is 1 by default.
  - `EvmIndexer.fetchNativeBalance` reads through `fetchNativeBalances` with one block.

## 0.6.0

### Minor Changes

- [#116](https://github.com/spiko-tech/effect-blockchain/pull/116) [`82ac02a`](https://github.com/spiko-tech/effect-blockchain/commit/82ac02afa9cc363abf48a6cf530574e2d292c6b9) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Retry transient failures in every `EvmIndexer` fetch
  
  - `EvmIndexer.fetchLogs` takes an optional second argument `{ retry }`, and `EvmIndexer.fetchNativeBalance` takes `retry` in its options. `retry` retries each `eth_getLogs` or `eth_getBalance` failing with a transient reason (`JsonRpc.isTransient`), so a retry keeps the ranges already read. It is off by default.
  - The JSDoc of both methods states their request cost.

### Patch Changes

- Updated dependencies [[`95dbf54`](https://github.com/spiko-tech/effect-blockchain/commit/95dbf54e9731e86edb85a675429c586320b8a747)]:
  - @effect-blockchain/core@0.3.0

## 0.5.0

### Minor Changes

- [#112](https://github.com/spiko-tech/effect-blockchain/pull/112) [`4450fe8`](https://github.com/spiko-tech/effect-blockchain/commit/4450fe8f88f605c5db7563caad4dfa04a227a463) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add `EvmRpc.call` in `@effect-blockchain/evm` 0.5.0
  
  - `EvmRpc.call({ to, data, from, blockTag })` sends `eth_call` and returns the call's return data as `EvmHexData`, with the same endpoint fallback, retries and error reasons as the other methods.
  - A call that reverts fails with `Rejected` and the node's code (3 on geth and its forks) and message.

## 0.4.0

### Minor Changes

- [#86](https://github.com/spiko-tech/effect-blockchain/pull/86) [`a878c81`](https://github.com/spiko-tech/effect-blockchain/commit/a878c81adfcc2ee8627be0e5c30cd7418fbbfb6a) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Align `EvmRelayer` and `EvmSigner` with the other chains.
  
  - `EvmRelayer.sign` fails with the new `EvmSimulationError` (`reason: SimulationFailed`, holding the node's message) when the node refuses `eth_estimateGas`, as for a call that reverts.
  - `EvmRelayer.layerConfig` builds the Relayer from `Config` (`confirmations`, `gasMultiplier`).
  - `EvmRelayer.EvmTransactionStatusOptions` is exported: the input of `fetchTransactionStatus` and `awaitConfirmation`.
  - Breaking: `EvmSigner.fromPrivateKey(key)` is now `EvmSigner.fromPrivateKey({ key })`.
  - Breaking: the `EvmBroadcastError` reason `NonceTooLow` is renamed `InvalidNonce`.
  - Breaking: a refused gas estimate in `EvmRelayer.sign` is no longer an `EvmRpcError` with reason `Rejected`: catch `EvmSimulationError`. Transport and node failures stay `EvmRpcError`.
  - Breaking: `reason` of the `Failed` status is typed `undefined` (was `EvmHexData | undefined`, and never set): a receipt does not carry the revert data.

- [#85](https://github.com/spiko-tech/effect-blockchain/pull/85) [`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `EvmRelayer.awaitConfirmation` no longer ends on a transient RPC error.
  
  - A status read failing with a transient reason (`JsonRpc.isTransient`: `Unavailable`, `InvalidResponse`, `Lagging`) is read again on `poll`. It used to fail the wait, leaving the caller unable to tell whether the transaction landed. Any other error still fails the wait, and a `poll` that ends first returns the last read.
  - `EvmRelayer.DEFAULT_POLL_INTERVAL` is exported, the same value as `EvmIndexer.DEFAULT_POLL_INTERVAL`.

### Patch Changes

- [#91](https://github.com/spiko-tech/effect-blockchain/pull/91) [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Shorten the module docs and document the shared semantics once
  
  - Module headers are 1 to 3 sentences with one `@example`, and link to `docs/concepts.md` for the rules shared by the chains: endpoint fallback, error reasons, stream options, the stateless relayer, transaction statuses, confirmations and signers.
  - `EvmRpcError` and the Indexer stream options link to the shared description instead of repeating it.
  - The README has an Rpc and Indexer example and a Relayer example, both type-checked.
  - The default confirmations of `EvmNetwork` cite protocol documentation, and the Polygon and BNB Smart Chain entries say why they keep a margin.

- [#83](https://github.com/spiko-tech/effect-blockchain/pull/83) [`be71305`](https://github.com/spiko-tech/effect-blockchain/commit/be71305609118c749c0e38b46d60bcb4c45520eb) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Pin `@effect-blockchain/core` to the exact version released with this package (`workspace:*`)
  
  - The chain packages use core APIs marked `@internal`, so each release now depends on one exact core version instead of a caret range.
- Updated dependencies [[`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633), [`2c0d672`](https://github.com/spiko-tech/effect-blockchain/commit/2c0d672c3288722af9019ec503bf9519b1df51cd), [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897)]:
  - @effect-blockchain/core@0.2.0

## 0.3.0

### Minor Changes

- [#65](https://github.com/spiko-tech/effect-blockchain/pull/65) [`0b69ff2`](https://github.com/spiko-tech/effect-blockchain/commit/0b69ff24148e98bc31d5ac82fe2b078e75d15e76) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read the native balance (wei) of an address at a block.
  
  - `EvmRpc.getBalance({ address, blockNumber })` over `eth_getBalance`, only answered by an endpoint whose head has reached the block. Past blocks need archive endpoints.
  - `EvmIndexer.fetchNativeBalance({ address, block })` and `EvmIndexer.streamNativeBalance({ address, fromBlock, toBlock?, step, poll?, retry? })`, a sample every `step` blocks following the confirmed head.
  - New `EvmNativeBalance` and `EvmIndexerNativeBalanceOptions` types.
  
  The `EvmRpc` and `EvmIndexer` services gain members, so a hand-written fake of either service (`EvmRpc.of(...)`, `EvmIndexer.of(...)`) needs `getBalance`, `fetchNativeBalance` and `streamNativeBalance` entries.

- [#72](https://github.com/spiko-tech/effect-blockchain/pull/72) [`22083db`](https://github.com/spiko-tech/effect-blockchain/commit/22083db82609614738a1739e78d69d6c37ae99b3) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Sign and broadcast EVM transactions.
  
  - `EvmRelayer.sign({ signer, to, data?, value?, nonce?, gas?, fees? })` signs an EIP-1559 transaction and returns `{ hash, signed, nonce }` before anything is sent. A missing nonce is the sender's pending transaction count, a missing gas limit is `eth_estimateGas` times `gasMultiplier` (1.2 by default), missing fees come from the fee strategy.
  - `EvmRelayer.broadcast({ signed })` sends it and returns its hash. A node that already has the transaction is a success. `nonce too low`, `replacement transaction underpriced`, `insufficient funds` and a fee below the node's minimum fail with an `EvmBroadcastError` whose `reason` is `NonceTooLow`, `ReplacementUnderpriced`, `InsufficientFunds` or `FeeTooLow`.
  - `EvmRelayer.layer` takes `fees`, a strategy from an `EvmFeeEstimate` (the next base fee and the recent reward percentiles of `eth_feeHistory`) to `EvmFees`, and `gasMultiplier`. `EvmRelayer.defaultFees` is the default: the median 50th percentile reward, at least 0.001 gwei, and twice the next base fee plus that priority fee.
  - `EvmFeeHistory.baseFeePerGas` is a non-empty array: a reply without a base fee is an `InvalidResponse`.
  
  The `EvmRelayer` service gains `sign` and `broadcast`, so a hand-written fake (`EvmRelayer.of(...)`) needs the two new entries.

- [#71](https://github.com/spiko-tech/effect-blockchain/pull/71) [`dd7b859`](https://github.com/spiko-tech/effect-blockchain/commit/dd7b85967e226b9da19b6abf8ff8b8846a9a227d) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Follow a transaction until it is final, and sign EVM transactions.
  
  - `EvmRelayer.fetchTransactionStatus({ hash })` returns `Pending`, `Included { block }`, `Confirmed { block }`, `Failed { block, reason }` or `NotFound`. `Confirmed` and `Failed` are only reported at or below the last confirmed block, with the same `confirmations` rule as `EvmIndexer`.
  - `EvmRelayer.awaitConfirmation({ hash, poll? })` polls it until `Confirmed` or `Failed`.
  - `EvmSigner`: a signer value for EIP-1559 transactions, built with `fromPrivateKey` (a local key) or `fromHashSigner` (a custody API that signs a hash). Failures are an `EvmSignerError`.
  - `EvmRpc` gains `getTransactionByHash`, `getTransactionReceipt`, `sendRawTransaction`, `getTransactionCount`, `estimateGas` and `feeHistory`, with the `EvmTransaction`, `EvmTransactionReceipt`, `EvmFeeHistory` and `EvmBlockTag` models.
  
  The `EvmRpc` service gains members, so a hand-written fake (`EvmRpc.of(...)`) needs the six new entries.

## 0.2.0

### Minor Changes

- [#63](https://github.com/spiko-tech/effect-blockchain/pull/63) [`200541c`](https://github.com/spiko-tech/effect-blockchain/commit/200541cc2260b87c4d725a73c2a5cdd4b2393f09) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add the Anvil local network (chain ID 31337).
  
  `EvmNetwork` gains the `"Anvil"` literal, so an exhaustive `Record<EvmNetwork, ...>` in caller code needs an `Anvil` entry.

## 0.1.0

### Minor Changes

- [#58](https://github.com/spiko-tech/effect-blockchain/pull/58) [`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Initial release.
  
  - `EvmRpc`: typed, read-only EVM JSON-RPC methods (`eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_getLogs`) over an ordered list of endpoints with fallback.
  - `EvmIndexer`: the last confirmed block, the logs of a set of contracts over a block range, and a stream of them following the confirmed head.
  - `EvmNetwork`: named EVM networks and their chain IDs.
  - Schemas for `EvmAddress`, `EvmBlock`, `EvmLog`, `EvmHexData` and `EvmTransactionHash`, built on viem.

### Patch Changes

- Updated dependencies [[`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0)]:
  - @effect-blockchain/core@0.1.0
