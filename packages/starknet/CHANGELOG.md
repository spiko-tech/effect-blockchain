# @effect-blockchain/starknet

## 0.14.0

### Minor Changes

- [#208](https://github.com/spiko-tech/effect-blockchain/pull/208) [`f68fa4e`](https://github.com/spiko-tech/effect-blockchain/commit/f68fa4e2578129cab88bbc0db41a0dda33dbb874) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add `StarknetSubmission.makeDeployAccount`, the `Submission` of the `DEPLOY_ACCOUNT` of an account, to `@effect-blockchain/starknet` 0.14.0. It runs under the `TransactionWorkflow` of `@effect-blockchain/workflow` 0.2.0 over `@effect-blockchain/core` 0.7.0, which do not change.
  
  - `makeDeployAccount({ network, signer })` takes the payload `{ classHash, salt, constructorCalldata }`. Its lane is the `Counter` of the account the payload deploys, with the key `make` gives for that account: one sequencer allocates the nonce 0 to the deployment and the next ones to the `INVOKE`s of the account.
  - `prepare` fails with `StarknetDeployAccountError` of reason `AddressMismatch` when the payload does not deploy at `signer.address`, and of reason `AccountAlreadyDeployed` when the nonce of the address is above 0. It estimates the deployment: OpenZeppelin and Argent accounts (0.4.0, 0.5.0) are estimated, the base class of a Braavos account (v1.2.0) is not and fails with a `StarknetSimulationError`.
  - `sign` signs at the nonce 0 and fails with the reason `SequenceNotZero` for another sequence. There is no `fill`.
  - An account that another transaction deployed after the signature is observed as `SequenceTaken`, with the hash of that transaction as `usedBy`.
  - `StarknetSubmission.isFinal` now takes a `StarknetDeployAccountSubmissionError`, which contains every `StarknetSubmissionError`. Its answers for the errors of `make` are the same. A `StarknetDeployAccountError` is final at any step, and a `StarknetRpcError` of code 28 (`CLASS_HASH_NOT_FOUND`) is final at `broadcast`.
  - `StarknetRelayer.broadcast` now fails with the reason `InsufficientFunds` when a node answers that the resource bounds exceed the balance under the code 55, as Madara 0.11.0-alpha.9 and the validator of the sequencer word it. It was `ValidationFailure`, which `isFinal` ends a submission on: the attempt of an `INVOKE` or of a `DEPLOY_ACCOUNT` refused for the balance is now sent again.
  - The payload, the attempts and the errors that `StarknetSubmission.make` of 0.13.0 stored are read unchanged.

### Patch Changes

- [#210](https://github.com/spiko-tech/effect-blockchain/pull/210) [`25a4297`](https://github.com/spiko-tech/effect-blockchain/commit/25a429786dffadfe8eb46ba699ed63cb1a8a8723) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fix in `@effect-blockchain/starknet` 0.14.0: `StarknetRelayer.estimateFees` and `StarknetRelayer.sign` no longer fail with a `StarknetSimulationError` when the nonce of the account moves between their two requests. In 0.13.0 they read the nonce with `starknet_getNonce`, then estimated with `starknet_estimateFee`. When the node executed another transaction of the account in between, the estimate ran at a used nonce and the node answered `TRANSACTION_EXECUTION_ERROR` ("Invalid transaction nonce of contract at address [...]. Account nonce: 0x2; got: 0x1." on Madara 0.11.0-alpha.9), as it does for calls that revert. `StarknetSubmission.isFinal` reads that error as final at `prepare`, so the second of two submissions of one account in flight at once could end `Rejected` with a payload that does not revert.
  
  - An estimate that failed at a nonce the relayer read is now kept unless the account is past that nonce. When it is, the estimate is made again at the nonce just read: one more `starknet_getNonce` after a failed estimate, and one more `starknet_estimateFee` when the nonce moved up.
  - An estimate at a `nonce` the caller gives is not made again.
  - Nothing changes in the types, in the errors or in what `StarknetSubmission` stores with `@effect-blockchain/workflow` 0.2.0 and `@effect-blockchain/core` 0.7.0.

## 0.13.0

### Minor Changes

- [#201](https://github.com/spiko-tech/effect-blockchain/pull/201) [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Rename `intent` to `payload`: what a submission sends is the content of a transaction in the format of its chain, without its sequence, its fees and its signature. This is a breaking change of `@effect-blockchain/core` 0.7.0, `@effect-blockchain/evm` 0.15.0, `@effect-blockchain/solana` 0.15.0, `@effect-blockchain/starknet` 0.13.0, `@effect-blockchain/stellar` 0.16.0 and `@effect-blockchain/workflow` 0.2.0.
  
  - The `intent` field of the options of `prepare`, `lane`, `sign`, `observe`, `replace` and `fill` of `Submission`, of `schemas`, and of the input of `TransactionWorkflow.execute`, is now `payload`: `transfers.workflow.execute({ key, payload })`.
  - `EvmIntent`, `SolanaIntent`, `StarknetSubmissionIntent` and `StellarSubmissionIntent` are now `EvmPayload`, `SolanaPayload`, `StarknetSubmissionPayload` and `StellarSubmissionPayload`.
  - `TransactionWorkflow.Payload`, the input of an execution, is now `TransactionWorkflow.Input`.
  - The journal of an execution started with `@effect-blockchain/workflow` 0.1.0 stores `intent` and is not read by 0.2.0: let these executions end before the upgrade.

- [#195](https://github.com/spiko-tech/effect-blockchain/pull/195) [`8d400f2`](https://github.com/spiko-tech/effect-blockchain/commit/8d400f22dfe3a380c276bca85ce5471d21f2eb64) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `@effect-blockchain/starknet` 0.13.0 reads the refusals a node answers under the code of another one, and lets `StarknetSubmission` fill a nonce on an account contract that refuses an `INVOKE` without a call.
  
  - `StarknetSubmission.make` takes `fillerCalls`, the calls of the `INVOKE` that `fill` signs. It defaults to no call, as in 0.12.0. A Braavos account (v1.2.0) refuses that `INVOKE`: with `fillerCalls` of one transfer of 0 STRK to the account itself, its nonce is filled (checked on Madara 0.11.0-alpha.9 and starknet-devnet 0.12.0).
  - `StarknetRelayer.broadcast` fails with `ReplacementUnderpriced` when a node answers the code 52 of a used nonce and says in the `data` of its error that its mempool holds the nonce: `MempoolError(DuplicateNonce { .. })` of the Starknet sequencer through Juno, and the wording of Madara 0.11.0-alpha.9. In 0.12.0 it failed with `InvalidNonce`.
  - `StarknetRelayer.broadcast` fails with `InsufficientResources` when the L2 gas price of the transaction is under the price of the block, which the sequencer answers through Juno as the code 63, "An unexpected error occurred", and Madara as the code 55. In 0.12.0 it failed with the `StarknetRpcError` of the node, or with `ValidationFailure`, which `StarknetSubmission.isFinal` reads as final.
  - `SimulationFailed.error` of a `StarknetSimulationError` is the reason of the revert, read in the `data` of the node's error, as `ERC20: insufficient balance`. In 0.12.0 it was the message of the node, "Transaction execution error".
  - `StarknetRpc.getTransactionStatus` reads the `"execution_status": null` that Madara 0.11.0-alpha.9 answers for a transaction it has only received. In 0.12.0 it failed with `InvalidResponse`.
  
  `@effect-blockchain/core` 0.6.1 keeps the `data` member of a JSON-RPC error object, which 0.6.0 dropped, for the adapters that read it.

- [#200](https://github.com/spiko-tech/effect-blockchain/pull/200) [`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fixed in `@effect-blockchain/starknet` 0.13.0: `StarknetSubmission.observe` answered `SequenceTaken` for a transaction that was confirmed, behind a provider that balances its requests between nodes at different heads. In 0.12.0 it read the status of each attempt after a read of the head, in two requests: the second could be answered by a node behind the block of the attempt, whose `TXN_HASH_NOT_FOUND` ended the execution.
  
  - `observe` now looks for the transaction that used the nonce. It finds the block where the nonce of the account passed the one of the attempts (`starknet_getNonce` at block numbers, at most 64 reads), reads that block with `starknet_getBlockWithReceipts`, and looks in it for the transaction of the account at that nonce. An attempt found there is `Confirmed` or `Failed`. Any other transaction is `SequenceTaken`, with its hash in the new field `usedBy`. Checked on starknet-devnet 0.12.0 (JSON-RPC 0.10.2).
  - A read that no endpoint answers, a block without such a transaction and 64 reads without the block conclude nothing: the attempts stay observed.
  - After an `Included` observation, `observe` answers that the attempt left its block only when `starknet_getBlockWithTxHashes` answers a block at that height without it. In 0.12.0 a node behind that block made the workflow tell its hooks `Reorganized`, then `Included` again.
  - The requests of a read are unchanged while the nonce is unused or an attempt is read in a block. The search adds at most 65, and the check after `Included` adds 1.

### Patch Changes

- [#185](https://github.com/spiko-tech/effect-blockchain/pull/185) [`21e4586`](https://github.com/spiko-tech/effect-blockchain/commit/21e458632867c351d27dea7486daf1d55103e90f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Document in `@effect-blockchain/starknet` 0.12.1 that a Braavos account (v1.2.0) refuses the empty `INVOKE` of `StarknetSubmission.fill`: its `__validate__` reads the first call, so a node answers `ValidationFailure` to the broadcast and the nonce stays unused. Checked on Starknet Sepolia with a fee estimate. No behaviour changes.
- Updated dependencies [[`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4), [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2), [`8d400f2`](https://github.com/spiko-tech/effect-blockchain/commit/8d400f22dfe3a380c276bca85ce5471d21f2eb64)]:
  - @effect-blockchain/core@0.7.0

## 0.12.0

### Minor Changes

- [#175](https://github.com/spiko-tech/effect-blockchain/pull/175) [`81d9056`](https://github.com/spiko-tech/effect-blockchain/commit/81d9056f1582a43c8f556647b79f8eb1ae289151) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Close the gaps of `StarknetRelayer` for a caller that stores each step of a submission, in `@effect-blockchain/starknet` 0.12.0. `StarknetRpc.getNonce` takes any block id (`blockNumber`, `blockHash` or `blockTag`), a block number being asked only to an endpoint whose head has reached it. `StarknetRelayer` gains `fetchNonce`, the nonce at the pre-confirmed block that `sign` uses when none is given, and `fetchConfirmedNonce`, the nonce at the last confirmed block with that block's number, measured with the layer's `confirmations` as the `Confirmed` status is: a nonce above the one of a transaction that is in no block means another transaction used it. Both read 0 for an address without a contract. `sign` with a `nonce` and the `fees` of `estimateFees` is now documented and tested to send no request.
  
  The documentation of `InvalidNonce` and `ReplacementUnderpriced` now states what a node does with a second transaction at a nonce: the Starknet 0.14.4 sequencer replaces the one in its mempool when both the `tip` and the `l2Gas` `maxPricePerUnit` are at least 10% higher, and answers `INVALID_TRANSACTION_NONCE`, so `InvalidNonce`, otherwise. starknet-devnet 0.7.1 has no mempool and always answers `InvalidNonce`.
  
  Breaking: a `StarknetRelayer` service built by hand, as a test fake, must implement `fetchNonce` and `fetchConfirmedNonce`.

- [#179](https://github.com/spiko-tech/effect-blockchain/pull/179) [`2d29c58`](https://github.com/spiko-tech/effect-blockchain/commit/2d29c5858cd72d00da5e19ee45bda536dbd2d6fe) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add the `StarknetSubmission` module to `@effect-blockchain/starknet` 0.12.0: the `Submission` of `@effect-blockchain/core` 0.6.0 for the `INVOKE` transactions of one account, over `StarknetRelayer` and `StarknetRpc`, which the `TransactionWorkflow` of `@effect-blockchain/workflow` 0.1.0 runs. `StarknetSubmission.make({ network, signer })` returns it, with the schemas of its intent (the calls), its prepared fees, its attempt (a signed `INVOKE` with its nonce), its failure reason, its observation and its errors.
  
  - The lane is a `Counter` keyed by `starknet:<chain ID>:<address>`, whose floor is `StarknetRelayer.fetchNonce`.
  - `prepare` calls `estimateFees`, and `sign` signs those fees at the allocated nonce without a request.
  - `observe` folds the status of every attempt, and answers `SequenceTaken` when `fetchConfirmedNonce` is above the nonce while an endpoint that has reached that confirmed block knows no attempt in a block. A reverted attempt is `Failed`. There is no `Expired`.
  - `replace` signs the same calls at the same nonce, with the `tip` and the `l2Gas` `maxPricePerUnit` raised by the higher of `policy.feeMultiplier` and the 10% the Starknet 0.14.4 sequencer asks for (`REPLACEMENT_PERCENT`), each by at least 1 FRI, so a `tip` of 0 becomes 1. `policy.feeCap` bounds the sum of that price and that tip, in FRI per unit of L2 gas.
  - `fill` signs an `INVOKE` with an empty call list, which OpenZeppelin and Argent accounts run and which only uses the nonce. It replaces the last attempt with the fees `replace` would offer from `policy`, and fails with `FeeCapReached` as `replace` does.
  - `StarknetSubmission.isFinal` is the `isFinal` of `TransactionWorkflow.make`: a `StarknetSimulationError` ends `prepare`, a `ValidationFailure` ends `broadcast`, and no other error is final. `InvalidNonce` is not, as a node answers it for a used nonce and for a replacement it refuses alike.
  
  A replacement that a mempool accepts is verified against the sequencer source only: starknet-devnet 0.7.1 has no mempool.

### Patch Changes

- Updated dependencies [[`851e30c`](https://github.com/spiko-tech/effect-blockchain/commit/851e30ceea9742eea6ed0440f933b5072255a51f), [`41dc470`](https://github.com/spiko-tech/effect-blockchain/commit/41dc47060f9bd2a06b388b4e9ae934db55d31a48)]:
  - @effect-blockchain/core@0.6.0

## 0.11.0

### Minor Changes

- [#168](https://github.com/spiko-tech/effect-blockchain/pull/168) [`aad6549`](https://github.com/spiko-tech/effect-blockchain/commit/aad6549af823f6a2ce687110a80c482825e419ef) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add relayer and indexer metrics, recorded with `effect/Metric` next to the RPC metrics. `Confirmations` in `@effect-blockchain/core` 0.5.0 exports `signsMetric` (`effect_blockchain_relayer_signs_total`), `broadcastsMetric` (`effect_blockchain_relayer_broadcasts_total`) and `confirmedBlockMetric` (`effect_blockchain_indexer_confirmed_block`), with `recordOutcome` and `recordConfirmedBlock`. The relayers of `@effect-blockchain/evm` 0.13.0, `@effect-blockchain/solana` 0.13.0, `@effect-blockchain/starknet` 0.11.0 and `@effect-blockchain/stellar` 0.14.0 count each `sign` (with `signDeployAccount` on Starknet and `feeBump` on Stellar) and each `broadcast` by `network` and `outcome`, `success` or the tag of the error's reason, and their indexers set the confirmed block gauge on every `lastConfirmedBlock`. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#metrics.

### Patch Changes

- Updated dependencies [[`aad6549`](https://github.com/spiko-tech/effect-blockchain/commit/aad6549af823f6a2ce687110a80c482825e419ef)]:
  - @effect-blockchain/core@0.5.0

## 0.10.0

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

- [#155](https://github.com/spiko-tech/effect-blockchain/pull/155) [`e6e9ede`](https://github.com/spiko-tech/effect-blockchain/commit/e6e9edee4603730f91fe5b32a80d4cd62c253062) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Signers can be provided through layers. `EvmSigner.layerConfig` (evm 0.12.0), `SolanaSigner.layerConfig` (solana 0.12.0), `StarknetSigner.layerConfig` (starknet 0.10.0) and `StellarSigner.layerConfig` (stellar 0.13.0) provide a `Context.Service` that the application declares per account, with a `<Chain>Signer` shape, from a key read from `Config` (`Config.Redacted`). A custody adapter is provided under the same service with `Layer.succeed`. The existing constructors are unchanged.

- [#164](https://github.com/spiko-tech/effect-blockchain/pull/164) [`1bc8c15`](https://github.com/spiko-tech/effect-blockchain/commit/1bc8c15aaa6c7aca595cfcc659511b55a76be4d0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Starknet 0.10.0: `fetchNativeMovements` returns the time of the block of each movement as `StarknetNativeMovement.blockTimestamp`, a `bigint` in seconds since the Unix epoch, as on EVM, Solana and Stellar. It is the `timestamp` of the `starknet_getBlockWithTxHashes` header, read once per block holding a movement, which also orders the transactions of the block: the call no longer reads a block only when the node returns no `transaction_index`.
  
  Every other field is unchanged.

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

## 0.9.0

### Minor Changes

- [#151](https://github.com/spiko-tech/effect-blockchain/pull/151) [`1f1a889`](https://github.com/spiko-tech/effect-blockchain/commit/1f1a889a442a30f067f2c16e7c9938c21c1d1560) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StarknetRpc` covers every method of the Starknet JSON-RPC spec v0.10 read, trace and write APIs. New methods: `specVersion`, `blockHashAndNumber`, `syncing`, `getBlockWithTxs`, `getBlockWithReceipts`, `getBlockTransactionCount`, `getStateUpdate`, `getStorageAt`, `getTransactionByHash`, `getTransactionByBlockIdAndIndex`, `getClass`, `getClassAt`, `getStorageProof`, `getMessagesStatus`, `estimateMessageFee`, `traceTransaction`, `traceBlockTransactions`, `simulateTransactions` and `addDeclareTransaction`, with the `StarknetDeclareTransaction` model.
  
  Each new read takes a `StarknetBlockId`: a `blockNumber`, only asked to an endpoint whose head has reached it, a `blockHash` or a `blockTag`. `StarknetBlockTag` adds `l1_accepted`. Contract classes, traces and storage proofs are returned as JSON objects under their JSON-RPC names. A stub of the `StarknetRpc` service needs the new members.

### Patch Changes

- [#148](https://github.com/spiko-tech/effect-blockchain/pull/148) [`d0597ce`](https://github.com/spiko-tech/effect-blockchain/commit/d0597ce2e350e72f22b4ad74fcf3cbe8dd5b579a) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The JSON-RPC engine holds the call policies every chain repeated: a call with fallback, a call only answered by an endpoint whose head reached a block, a call pinned to the endpoint of its cursor, and the head of an endpoint. The four chain RPC layers use them. No public API or behavior changes.
- Updated dependencies [[`d0597ce`](https://github.com/spiko-tech/effect-blockchain/commit/d0597ce2e350e72f22b4ad74fcf3cbe8dd5b579a)]:
  - @effect-blockchain/core@0.3.1

## 0.8.0

### Minor Changes

- [#130](https://github.com/spiko-tech/effect-blockchain/pull/130) [`2094f4a`](https://github.com/spiko-tech/effect-blockchain/commit/2094f4a07d3f3b8824418a63768781c15d1218b1) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fetch the native movements of an address per transaction.
  
  - `StarknetIndexer.fetchNativeMovements({ address, fromBlock, toBlock, retry? })` returns one `StarknetNativeMovement` per transaction that moved STRK from or to the address or made it pay a fee: `{ transactionHash, block, valueIn, valueOut, fee, failed, transfers }`, in fri, ordered by block then by position in the block.
  - Each range of at most `maxBlockRange` blocks is checked against the change of the STRK balance and fails with `StarknetNativeMovementsMismatch` when they differ.
  - `StarknetTransactionReceipt` gains `actualFee`, `executionStatus` and `raw`, which holds every other field of the receipt as the node returned it.

## 0.7.0

### Minor Changes

- [#123](https://github.com/spiko-tech/effect-blockchain/pull/123) [`952b383`](https://github.com/spiko-tech/effect-blockchain/commit/952b383d6eccdac1e24a2d500bac58c0557a9b75) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read native balances at many blocks in one call
  
  - `StarknetIndexer.fetchNativeBalances({ address, blocks, concurrency?, retry? })` returns the STRK balances in the order of `blocks`, with one `balanceOf` call per distinct block and none for an empty `blocks`. `concurrency` is 1 by default.
  - `StarknetIndexer.fetchNativeBalance` reads through `fetchNativeBalances` with one block.

## 0.6.0

### Minor Changes

- [#116](https://github.com/spiko-tech/effect-blockchain/pull/116) [`82ac02a`](https://github.com/spiko-tech/effect-blockchain/commit/82ac02afa9cc363abf48a6cf530574e2d292c6b9) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Retry transient failures in every `StarknetIndexer` fetch
  
  - `StarknetIndexer.fetchEvents` takes an optional second argument `{ retry }`, and `StarknetIndexer.fetchNativeBalance` takes `retry` in its options. `retry` retries each `starknet_getEvents` page or `starknet_call` failing with a transient reason (`JsonRpc.isTransient`), so a retry keeps the pages already read. A cursor page still failing after its retries restarts its range once, as before. It is off by default.
  - The JSDoc of both methods states their request cost.

### Patch Changes

- Updated dependencies [[`95dbf54`](https://github.com/spiko-tech/effect-blockchain/commit/95dbf54e9731e86edb85a675429c586320b8a747)]:
  - @effect-blockchain/core@0.3.0

## 0.5.0

### Minor Changes

- [#110](https://github.com/spiko-tech/effect-blockchain/pull/110) [`cb36590`](https://github.com/spiko-tech/effect-blockchain/commit/cb36590e773853038d7a8b42f648e640a89daa10) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Estimate fees and read class hashes
  
  - `StarknetRpc.getClassHashAt` reads `starknet_getClassHashAt` at a block tag. An address without a contract is `Rejected` with the code 20 (`CONTRACT_NOT_FOUND`), as in `getNonce`.
  - `StarknetRelayer.estimateFees` returns the `StarknetFees` that `sign` would use for the same calls, from a `signer` or an `address`, with the node's `overallFee`.
  - `StarknetRelayer.estimateDeployAccountFees` does the same for the deployment `signDeployAccount` would sign. Both share the estimate of `sign`, so the layer's `fees` strategy and `feeMultiplier` apply.

## 0.4.0

### Minor Changes

- [#100](https://github.com/spiko-tech/effect-blockchain/pull/100) [`89b39fd`](https://github.com/spiko-tech/effect-blockchain/commit/89b39fd1ef9c5e9cd87dad38cdd42f6d806bb465) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Require starknet.js 10
  
  - Breaking: users of `StarknetRelayer` and `StarknetSigner` must upgrade the optional `starknet` peer dependency from `^8.9.2` to `^10.0.0`.
  - Bump the `starknet` dev dependency from 8.9.2 to 10.8.0.

## 0.3.0

### Minor Changes

- [#87](https://github.com/spiko-tech/effect-blockchain/pull/87) [`e80c678`](https://github.com/spiko-tech/effect-blockchain/commit/e80c678461917654ffef322ae54eaeeebc77275f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StarknetRelayer` follows the shape of the other chains' relayers, and recovers better after an endpoint fallback.
  
  - Breaking: `sign` and `signDeployAccount` take `fees?: StarknetFees` (`{ resourceBounds, tip }`) instead of `resourceBounds` and `tip`.
  - Breaking: `defaultFees` and the layer's `fees` strategy return a `StarknetFees` instead of a `StarknetResourceBounds`.
  - Breaking: the `InsufficientBalance` broadcast reason is renamed `InsufficientFunds`.
  - Breaking: `sign` and `signDeployAccount` fail with the new `StarknetSimulationError` (reason `SimulationFailed`) when `starknet_estimateFee` answers `TRANSACTION_EXECUTION_ERROR`, instead of a `StarknetRpcError` with the reason `Rejected`. The `StarknetRpcError` is its `cause`.
  - Breaking: the `calls` of `sign` are an `Arr.NonEmptyReadonlyArray`.
  - `StarknetRelayer.layer` takes `feeMultiplier` (default 1.5), the margin of the default fee strategy over the estimate.
  - `StarknetRelayer.layerConfig` reads `confirmations` and `feeMultiplier` from `Config`.
  - `StarknetTransactionStatusOptions` is exported.
  - `broadcast` fails with the node's `StarknetRpcError` instead of dying on a transaction whose hash cannot be computed.
  - `broadcast` checks whether the node knows the transaction when any endpoint answers `INVALID_TRANSACTION_NONCE`, where it used to read only the first refusal of a fallback.
  - `StarknetRpc.getTransactionStatus` returns `null` when at least one endpoint answers `TXN_HASH_NOT_FOUND` and every other one fails with a transient reason, where it used to read only the last endpoint's code. An endpoint refusing the request is now an error wherever it comes in the order.

- [#85](https://github.com/spiko-tech/effect-blockchain/pull/85) [`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StarknetRelayer.awaitConfirmation` no longer ends on a transient RPC error.
  
  - A status read failing with a transient reason (`JsonRpc.isTransient`: `Unavailable`, `InvalidResponse`, `Lagging`) is read again on `poll`. It used to fail the wait, leaving the caller unable to tell whether the transaction landed. Any other error still fails the wait, and a `poll` that ends first returns the last read.
  - `StarknetRelayer.DEFAULT_POLL_INTERVAL` is exported, the same value as `StarknetIndexer.DEFAULT_POLL_INTERVAL`.

### Patch Changes

- [#91](https://github.com/spiko-tech/effect-blockchain/pull/91) [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Shorten the module docs and document the shared semantics once
  
  - Module headers are 1 to 3 sentences with one `@example`, and link to `docs/concepts.md` for the rules shared by the chains: endpoint fallback, error reasons, stream options, the stateless relayer, transaction statuses, confirmations and signers.
  - `StarknetRpcError` and the Indexer stream options link to the shared description instead of repeating it.
  - The README has an Rpc and Indexer example and a Relayer example, both type-checked.
  - `StarknetRpcEndpoint` documents that a `getEvents` cursor goes to the first endpoint with the name of the one that issued it.

- [#83](https://github.com/spiko-tech/effect-blockchain/pull/83) [`be71305`](https://github.com/spiko-tech/effect-blockchain/commit/be71305609118c749c0e38b46d60bcb4c45520eb) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Pin `@effect-blockchain/core` to the exact version released with this package (`workspace:*`)
  
  - The chain packages use core APIs marked `@internal`, so each release now depends on one exact core version instead of a caret range.
  - The `starknet` peer dependency is now optional: only `StarknetRelayer` and `StarknetSigner` import it. Import `StarknetRpc` and `StarknetIndexer` by subpath when it is not installed.
- Updated dependencies [[`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633), [`2c0d672`](https://github.com/spiko-tech/effect-blockchain/commit/2c0d672c3288722af9019ec503bf9519b1df51cd), [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897)]:
  - @effect-blockchain/core@0.2.0

## 0.2.0

### Minor Changes

- [#66](https://github.com/spiko-tech/effect-blockchain/pull/66) [`d02c4bf`](https://github.com/spiko-tech/effect-blockchain/commit/d02c4bfa8f5a8b10836008817db0603821a76796) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read the STRK balance of an address, in fri, at a block or sampled every `step` blocks.
  
  - `StarknetRpc.call`: `starknet_call` at a block number, returning the raw felts, behind the head guard.
  - `StarknetNetwork.STRK_TOKEN_ADDRESS`: the STRK token contract, the same on mainnet and Sepolia.
  - `StarknetIndexer.fetchNativeBalance` and `StarknetIndexer.streamNativeBalance`, with the `StarknetNativeBalance` and `StarknetIndexerNativeBalanceOptions` types.
  - The `StarknetRpc` and `StarknetIndexer` services gain these members, so a hand-written implementation of either (a test fake) needs them too.

- [#79](https://github.com/spiko-tech/effect-blockchain/pull/79) [`f36d150`](https://github.com/spiko-tech/effect-blockchain/commit/f36d1509feb52bb06aa3b4931bca22e56bf510f1) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Sign and broadcast Starknet transactions, and deploy an account.
  
  - `StarknetRelayer.sign({ signer, calls, nonce?, resourceBounds?, tip? })` signs an `INVOKE` V3 running `calls` (`{ contractAddress, entrypoint, calldata }`) through the `__execute__` entrypoint of a Cairo 1 account, and returns `{ hash, signed, nonce }` before anything is sent. A missing nonce is the account's nonce at the pre-confirmed block, missing resource bounds come from the fee strategy over `starknet_estimateFee`, a missing tip is 0.
  - `StarknetRelayer.signDeployAccount({ signer, classHash, salt, constructorCalldata, resourceBounds?, tip? })` signs the `DEPLOY_ACCOUNT` V3 of the signer's own account. The address these deploy to is computed and must be `signer.address`.
  - `StarknetRelayer.broadcast({ signed })` sends either transaction and returns its hash. A node that already has the transaction (`DUPLICATE_TX`, or an invalid nonce while it knows the hash) is a success. `INVALID_TRANSACTION_NONCE`, `INSUFFICIENT_ACCOUNT_BALANCE`, `INSUFFICIENT_RESOURCES_FOR_VALIDATE`, `FEE_BELOW_MINIMUM`, `VALIDATION_FAILURE` and `REPLACEMENT_TRANSACTION_UNDERPRICED` fail with a `StarknetBroadcastError` whose `reason` is `InvalidNonce`, `InsufficientBalance`, `InsufficientResources`, `ValidationFailure` or `ReplacementUnderpriced`.
  - `StarknetRelayer.layer` takes `fees`, a strategy from a `StarknetFeeEstimate` to `StarknetResourceBounds`. `StarknetRelayer.defaultFees` is the default: 1.5 times each estimated amount at 1.5 times its estimated price, after 300,000 L2 gas for the account's validation, which the unsigned estimate leaves out.
  - `StarknetRpc.estimateFee` takes and returns non-empty arrays: a reply without an estimate is an `InvalidResponse`.
  - `StarknetRpc.getTransactionStatus` accepts the `"failure_reason": null` that starknet-devnet answers.
  
  The `StarknetRelayer` service gains `sign`, `signDeployAccount` and `broadcast`, so a hand-written fake (`StarknetRelayer.of(...)`) needs the three new entries.

- [#73](https://github.com/spiko-tech/effect-blockchain/pull/73) [`b7f659d`](https://github.com/spiko-tech/effect-blockchain/commit/b7f659d2eb523eb660773785ff033f8eb03f4e2f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Follow a Starknet transaction until it is final.
  
  - `StarknetRelayer.fetchTransactionStatus({ hash })` returns `Pending`, `Included { block }`, `Confirmed { block }`, `Failed { block, reason }` or `NotFound`. A received, candidate or pre-confirmed transaction is `Pending`. `Confirmed` and `Failed` are only reported at or below the last confirmed block, with the same `confirmations` rule as `StarknetIndexer`, and `reason` is the node's revert message.
  - `StarknetRelayer.awaitConfirmation({ hash, poll? })` polls it until `Confirmed` or `Failed`.
  - `StarknetRpc.getTransactionStatus({ transactionHash })` over `starknet_getTransactionStatus` (JSON-RPC spec v0.9), with the `StarknetTransactionStatusResult` model. It returns `null` when the last endpoint tried answers `TXN_HASH_NOT_FOUND`.
  
  The `StarknetRpc` service gains a member, so a hand-written fake (`StarknetRpc.of(...)`) needs a `getTransactionStatus` entry.

- [#78](https://github.com/spiko-tech/effect-blockchain/pull/78) [`fb43cf7`](https://github.com/spiko-tech/effect-blockchain/commit/fb43cf7464a2204f805708e816579f30269445e7) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Sign Starknet transactions, and the RPC methods sending them needs.
  
  - `StarknetSigner`: a signer value for V3 `INVOKE` and `DEPLOY_ACCOUNT` transactions, built with `fromPrivateKey({ address, key })` (a local Stark curve key) or `fromHashSigner({ address, signHash })` (a custody API that signs a hash). It returns the signature felts of the account contract, `[r, s]` for OpenZeppelin and Argent accounts. Failures are a `StarknetSignerError`.
  - `StarknetTransaction`: the `StarknetInvokeTransaction`, `StarknetDeployAccountTransaction` and `StarknetResourceBounds` models.
  - `StarknetRpc` gains `getNonce`, `estimateFee` (with `skipValidate` for unsigned transactions), `addInvokeTransaction` and `addDeployAccountTransaction`, with the `StarknetBlockTag` and `StarknetFeeEstimate` models.
  
  The `StarknetRpc` service gains members, so a hand-written fake (`StarknetRpc.of(...)`) needs the four new entries.

### Patch Changes

- [#70](https://github.com/spiko-tech/effect-blockchain/pull/70) [`9614244`](https://github.com/spiko-tech/effect-blockchain/commit/961424422c9873a1c55e2c227947d5f3668a38d3) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Keep `StarknetRpc` to standard JSON-RPC methods.
  
  - Remove `StarknetRpc.getBalance`: `StarknetIndexer.fetchNativeBalance` and `streamNativeBalance` read STRK `balanceOf` over `StarknetRpc.call` and decode the u256 themselves.
  - A `balanceOf` reply that is not two felts fails with a `StarknetRpcError` (`InvalidResponse`, endpoint `StarknetIndexer`) and is not retried on the next endpoint.

## 0.1.0

### Minor Changes

- [#58](https://github.com/spiko-tech/effect-blockchain/pull/58) [`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Initial release.
  
  - `StarknetRpc`: typed, read-only Starknet JSON-RPC methods over an ordered list of endpoints with fallback.
  - `StarknetIndexer`: the last confirmed block, the events of a contract over a block range, and a stream of them following the confirmed head.
  - `StarknetNetwork`: named Starknet networks and their chain IDs.
  - Schemas for `StarknetAddress`, `StarknetBlock`, `StarknetEvent` and `StarknetTransactionHash`, built on starknet.js.

### Patch Changes

- Updated dependencies [[`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0)]:
  - @effect-blockchain/core@0.1.0
