# @effect-blockchain/solana

## 0.15.0

### Minor Changes

- [#201](https://github.com/spiko-tech/effect-blockchain/pull/201) [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Rename `intent` to `payload`: what a submission sends is the content of a transaction in the format of its chain, without its sequence, its fees and its signature. This is a breaking change of `@effect-blockchain/core` 0.7.0, `@effect-blockchain/evm` 0.15.0, `@effect-blockchain/solana` 0.15.0, `@effect-blockchain/starknet` 0.13.0, `@effect-blockchain/stellar` 0.16.0 and `@effect-blockchain/workflow` 0.2.0.
  
  - The `intent` field of the options of `prepare`, `lane`, `sign`, `observe`, `replace` and `fill` of `Submission`, of `schemas`, and of the input of `TransactionWorkflow.execute`, is now `payload`: `transfers.workflow.execute({ key, payload })`.
  - `EvmIntent`, `SolanaIntent`, `StarknetSubmissionIntent` and `StellarSubmissionIntent` are now `EvmPayload`, `SolanaPayload`, `StarknetSubmissionPayload` and `StellarSubmissionPayload`.
  - `TransactionWorkflow.Payload`, the input of an execution, is now `TransactionWorkflow.Input`.
  - The journal of an execution started with `@effect-blockchain/workflow` 0.1.0 stores `intent` and is not read by 0.2.0: let these executions end before the upgrade.

- [#200](https://github.com/spiko-tech/effect-blockchain/pull/200) [`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fixed in `@effect-blockchain/solana` 0.15.0: behind a provider that balances its requests between nodes at different slots, a node behind the slot of an included transaction made the workflow tell its hooks `Reorganized`, then `Included` again. `SolanaRelayer.fetchTransactionStatus` takes the new optional field `includedAt`, the slot an earlier read saw the transaction in: a node that does not know the transaction and whose answer carries a lower slot answers `Included` at that slot again. `SolanaSubmission.observe` gives it the slot of the last `Included` observation. No request is added.
  
  Also fixed in 0.15.0: the second status read of the `Expired` proof (`SolanaRpc.getRetainedSignatureStatus`) is now taken only from a node whose slot reached the block closing the window of the transaction. In 0.14.0 a load-balanced URL could answer the finalized slot from a node at that block and the status from a node behind the block of the transaction, and `fetchTransactionStatus` answered `Expired` for a transaction that had landed: `SolanaSubmission` then signed the instructions again with a new blockhash.

### Patch Changes

- Updated dependencies [[`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4), [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2), [`8d400f2`](https://github.com/spiko-tech/effect-blockchain/commit/8d400f22dfe3a380c276bca85ce5471d21f2eb64)]:
  - @effect-blockchain/core@0.7.0

## 0.14.0

### Minor Changes

- [#174](https://github.com/spiko-tech/effect-blockchain/pull/174) [`11b2965`](https://github.com/spiko-tech/effect-blockchain/commit/11b2965736e66e82e5a59ca748261817ee924dde) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `@effect-blockchain/solana` 0.14.0: `SolanaRelayer.estimateFees` returns the compute unit limit and price of a transaction before it is signed.
  
  - `estimateFees({ address, instructions })`, or `{ signer, instructions }`, simulates the instructions paid by that account without a signature and without reading a blockhash, and returns a `SolanaComputeBudget` (`{ fees, computeUnitLimit }`) with the layer's fee strategy and `computeUnitMultiplier`. Instructions that would fail fail with the `SolanaSimulationError` of `sign`.
  - `sign({ signer, instructions, ...budget })` reads only the latest blockhash, and nothing with a `blockhash` too. `sign` without these values estimates them as before, now while it reads the blockhash.
  - `broadcast` returns the hash of a transaction that landed before its blockhash expired, where it failed with `BlockhashNotFound`: the node checks the blockhash before its status cache, so `broadcast` reads the status of the transaction on that answer.
  - The module header states when instructions may be signed again: once every transaction signed before is `Expired`.

- [#180](https://github.com/spiko-tech/effect-blockchain/pull/180) [`579e282`](https://github.com/spiko-tech/effect-blockchain/commit/579e282363552976cdbd80d40d3314a3694753ed) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `@effect-blockchain/solana` 0.14.0: `SolanaSubmission.make({ signer })` is the `Submission` of `@effect-blockchain/core` 0.6.0 for one Solana signing account, over `SolanaRelayer`. A `TransactionWorkflow` of `@effect-blockchain/workflow` 0.1.0 runs it.
  
  - The intent is `{ instructions }` as plain data (`SolanaSubmission.SolanaIntent`, with `data` in base64). `prepare` is `estimateFees`, the lane is `None`, and there is no `fill`. Each attempt holds its `lastValidBlockHeight`, its `blockhashSlot` and its `computeUnitPrice`.
  - `sign` with `previous` attempts, and `replace`, sign only when every earlier attempt is `Expired`: two transactions of the same instructions with different blockhashes can both land. Otherwise `sign` fails with a `SolanaAttemptNotExpired` and `replace` with `NotReplaceableYet`. Both fail with a `SolanaStaleBlockhash` when the blockhash read expires no later than an earlier attempt. `replace` raises the compute unit price with `Submission.bumpFee`, and `Policy.feeCap` is compared with that price, in micro-lamports per compute unit. A price above 2^64 - 1 is `FeeCapReached`.
  - `prepare` fails with a `SolanaSignerError` when an instruction marks as signer an account that is neither the signer nor a cosigner.
  - `SolanaSubmission.isFinal` is the `isFinal` of a `TransactionWorkflow`: a `SolanaSimulationError` or a `SolanaSignerError` at `prepare`, and a `SolanaAttemptNotExpired` of a finalized attempt at `sign`.
  - `SolanaRelayer.fetchTransactionStatus` and `awaitConfirmation` take the `blockhashSlot` of the transaction. With it, `Expired` is answered only when one endpoint has finalized the block closing the window, does not know the transaction and holds its own ledger from that slot on, and `NotFound` otherwise: a node whose ledger starts later has forgotten a transaction that landed. Without it the status is read as in 0.13.0.
  - `SolanaRelayer.sign` returns `blockhashSlot`, the slot its blockhash was read at, and its `blockhash` option takes an optional `slot` (`SolanaRelayer.SolanaBlockhash`).
  - `SolanaRpc.getRetainedSignatureStatus({ signature })` reads the finalized `getSlot`, `getSignatureStatuses` over the transaction history, then `getFirstAvailableBlock` and `minimumLedgerSlot`, on one endpoint. A hand-written `SolanaRpc` service needs this new member.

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

- [#155](https://github.com/spiko-tech/effect-blockchain/pull/155) [`e6e9ede`](https://github.com/spiko-tech/effect-blockchain/commit/e6e9edee4603730f91fe5b32a80d4cd62c253062) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Signers can be provided through layers. `EvmSigner.layerConfig` (evm 0.12.0), `SolanaSigner.layerConfig` (solana 0.12.0), `StarknetSigner.layerConfig` (starknet 0.10.0) and `StellarSigner.layerConfig` (stellar 0.13.0) provide a `Context.Service` that the application declares per account, with a `<Chain>Signer` shape, from a key read from `Config` (`Config.Redacted`). A custody adapter is provided under the same service with `Layer.succeed`. The existing constructors are unchanged.

- [#161](https://github.com/spiko-tech/effect-blockchain/pull/161) [`f4c6e21`](https://github.com/spiko-tech/effect-blockchain/commit/f4c6e21436fd774f25bf2c9e7136fc24a3828d96) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Invalid options fail with a typed error instead of a defect, with one rule on the four chains, described in `docs/concepts.md#invalid-options`. The new `Options` module of `@effect-blockchain/core` 0.4.0 holds the checks (`NonNegativeInt`, `PositiveInt`, `Multiplier`, `PositiveDuration`, `NonNegativeDuration`) and `validate` and `validateLayer`. Valid options behave as before.
  
  Breaking: `EvmRpc.layer`, `StarknetRpc.layer`, `SolanaRpc.layer` and `StellarRpc.layer` fail with a `Config.ConfigError` (their error type was `never`) when `timeout` is not a positive duration, `retries` is not an integer of at least 0 or `retryDelay` is a negative duration. An unparsable duration was a defect.
  
  Breaking: `EvmIndexer.layer`, `StarknetIndexer.layer` and `StellarIndexer.layer` fail with a `Config.ConfigError` naming `maxBlockRange` when it is not a positive integer, and `SolanaIndexer.layer` names `maxBatchSize`. They died with a `RangeError`.
  
  Breaking: the four `<Chain>Indexer.layer` and `<Chain>Relayer.layer` fail with a `Config.ConfigError` when `confirmations` is not an integer of at least 0, `StarknetIndexer.layer` when `chunkSize` is not a positive integer, and `StellarIndexer.layer` when `limit` is not an integer from 1 to 10000. These options were not checked.
  
  Breaking: `EvmRelayer.layer` (`gasMultiplier`), `StarknetRelayer.layer` (`feeMultiplier`) and `SolanaRelayer.layer` (`computeUnitMultiplier`) fail with a `Config.ConfigError` when the multiplier is not a finite number of at least 1. A multiplier below 1 was accepted and lowered the estimate.
  
  Breaking: `StellarRelayer.layer` fails with a `Config.ConfigError` when `validity` is not a positive integer, and when `resourceFeeMultiplier` is not a finite number of at least 1, which failed each `sign` call with a `StellarSignerError`. A `resourceFeeMultiplier` given to `sign` still fails that call with a `StellarSignerError`.
  
  Breaking: `streamNativeBalance` of the four indexers fails with a `Schema.SchemaError` naming `step` when it is not a positive safe integer, and its error type includes `Schema.SchemaError`. It died with a `RangeError`.

- [#158](https://github.com/spiko-tech/effect-blockchain/pull/158) [`deadb01`](https://github.com/spiko-tech/effect-blockchain/commit/deadb0140df770b68618a16c31d031563e47038f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Signed transactions and Stellar operations are branded schemas instead of bare strings, on Solana as on EVM and Starknet.
  
  - Solana 0.12.0: the new `SolanaWireTransaction` module holds the base64 wire transaction that `sendTransaction` and `simulateTransaction` take. Decoding checks the base64 shape.
  - Stellar 0.13.0: the new `StellarXdr` module holds `StellarTransactionEnvelopeXdr` and `StellarOperationXdr`, the base64 `TransactionEnvelope` and `Operation` XDR. Decoding checks that the XDR decodes with `@stellar/stellar-sdk`. `StellarXdr.fromOperation` turns an SDK operation, such as `Operation.payment(...)`, into a `StellarOperationXdr`.
  
  Breaking:
  
  - Solana: `SolanaSignedTransaction.signed` and the `signed` of `SolanaRelayer.broadcast` are a `SolanaWireTransaction`.
  - Solana: the `transaction` of `SolanaRpc.sendTransaction` and `SolanaRpc.simulateTransaction` is a `SolanaWireTransaction`. A value that is not base64 fails `Rejected` without a request.
  - Stellar: `StellarSignedTransaction.signed` and the `signed` of `StellarRelayer.feeBump` and `StellarRelayer.broadcast` are a `StellarTransactionEnvelopeXdr`.
  - Stellar: the `operations` of `StellarRelayer.sign` are `StellarOperationXdr` values: wrap an SDK operation with `StellarXdr.fromOperation` instead of calling `toXdr("base64")`. `createSponsoredAccount` returns `StellarOperationXdr` values.
  - Stellar: the `transaction` of `StellarRpc.sendTransaction` and `StellarRpc.simulateTransaction` is a `StellarTransactionEnvelopeXdr`. An envelope that is not XDR fails `simulateTransaction` with `Rejected` without a request, as it already failed `sendTransaction`.

### Patch Changes

- [#162](https://github.com/spiko-tech/effect-blockchain/pull/162) [`7e727a2`](https://github.com/spiko-tech/effect-blockchain/commit/7e727a2b8f5f688a082811b8b27332dabecc548f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add the shape types every chain satisfies to `Confirmations` in `@effect-blockchain/core` 0.4.0: `TransactionStatus`,
  `SignedTransaction`, `Relayer`, `NativeMovement`, `BlockRange` and `NativeBalance`, with the `isFinal` and `netOf`
  helpers. The relayers of `@effect-blockchain/evm` 0.11.1, `@effect-blockchain/solana` 0.11.1,
  `@effect-blockchain/starknet` 0.9.1 and `@effect-blockchain/stellar` 0.12.1 wait with `Confirmations.isFinal`, and
  their indexers sum native movements with `Confirmations.netOf`. Their public types are unchanged.

- [#163](https://github.com/spiko-tech/effect-blockchain/pull/163) [`16bbfed`](https://github.com/spiko-tech/effect-blockchain/commit/16bbfede52aa392418befd0daf275c30b045b55e) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The indexer stream engine moves into `Confirmations` of `@effect-blockchain/core` 0.4.0: `retryTransient` retries an effect while it fails with a transient reason, `followConfirmed` streams a step over the confirmed block ranges, and `sampleConfirmed` streams a sample every `step` confirmed blocks, both with the rules of `docs/concepts.md#indexer-streams`.
  
  `EvmIndexer`, `StarknetIndexer`, `StellarIndexer` and `SolanaIndexer` (except `streamTransactions`) stream through them, with the same public types. One fix: `StellarIndexer.streamNativeBalance` ends when `poll` ends before the next sample is confirmed, like the other chains, where it read the unconfirmed ledger.

- [#164](https://github.com/spiko-tech/effect-blockchain/pull/164) [`1bc8c15`](https://github.com/spiko-tech/effect-blockchain/commit/1bc8c15aaa6c7aca595cfcc659511b55a76be4d0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `SolanaSimulationError` and `StellarSimulationError` carry a `cause`, as `EvmSimulationError` and `StarknetSimulationError` do, and the Solana native movement mismatch message uses the wording of the other chains.
  
  - Solana 0.11.1: `SolanaSimulationError.cause` is an `Error` holding the `err` of the `simulateTransaction` reply. `SolanaNativeMovementsMismatch.message` reads "add up to" instead of "sum to".
  - Stellar 0.12.1: `StellarSimulationError.cause` is an `Error` holding the `error` or the `restorePreamble` of the `simulateTransaction` reply, or naming the authorization entry no signer covers.
- Updated dependencies [[`7e727a2`](https://github.com/spiko-tech/effect-blockchain/commit/7e727a2b8f5f688a082811b8b27332dabecc548f), [`0371b4f`](https://github.com/spiko-tech/effect-blockchain/commit/0371b4f7ac246e75a0a714b92deeb2d2e785d738), [`16bbfed`](https://github.com/spiko-tech/effect-blockchain/commit/16bbfede52aa392418befd0daf275c30b045b55e), [`f4c6e21`](https://github.com/spiko-tech/effect-blockchain/commit/f4c6e21436fd774f25bf2c9e7136fc24a3828d96)]:
  - @effect-blockchain/core@0.4.0

## 0.11.0

### Minor Changes

- [#153](https://github.com/spiko-tech/effect-blockchain/pull/153) [`434064c`](https://github.com/spiko-tech/effect-blockchain/commit/434064c80de8134a4e6e935922ca81b94618c547) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `SolanaRpc` covers every method of the Solana HTTP RPC (https://solana.com/docs/rpc/http) that is not deprecated. New methods: `getBlock`, `getBlockCommitment`, `getBlockProduction`, `getBlocks`, `getFirstAvailableBlock`, `minimumLedgerSlot`, `getHighestSnapshotSlot`, `getMaxRetransmitSlot`, `getMaxShredInsertSlot`, `getSlotLeader`, `getSlotLeaders`, `getLeaderSchedule`, `getRecentPerformanceSamples`, `getMultipleAccounts`, `getProgramAccounts`, `getLargestAccounts`, `getMinimumBalanceForRentExemption`, `getTokenAccountBalance`, `getTokenAccountsByDelegate`, `getTokenLargestAccounts`, `getTokenSupply`, `getFeeForMessage`, `getTransactionCount`, `isBlockhashValid`, `requestAirdrop`, `getHealth`, `getVersion`, `getIdentity`, `getClusterNodes`, `getEpochSchedule`, `getSupply`, `getVoteAccounts`, `getStakeMinimumDelegation`, `getInflationGovernor`, `getInflationRate` and `getInflationReward`.
  
  A reply read at a context slot is a `SolanaAtSlot`: `{ slot, value }`. `SolanaTokenBalance` types its `uiTokenAmount` as the new `SolanaTokenAmount`, with the same shape. A stub of the `SolanaRpc` service needs the new members.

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

## 0.9.0

### Minor Changes

- [#138](https://github.com/spiko-tech/effect-blockchain/pull/138) [`5a00358`](https://github.com/spiko-tech/effect-blockchain/commit/5a00358a63ff98ead0df0946ffbf4e3571ec5aff) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `SolanaIndexer.fetchNativeMovements` 0.9.0 returns the counterparties of each movement
  
  - `SolanaNativeMovement` gets `valueIn`, `valueOut` and `transfers`, the lamport transfers from or to the address in execution order, decoded from the instructions and inner instructions of the `getTransaction` it already reads: no new request.
  - `SolanaNativeTransfer` holds `from`, `to`, `value`, `instructionIndex` and `innerIndex`. The decoded instructions are System `CreateAccount`, `CreateAccountWithSeed`, `Transfer`, `TransferWithSeed` and `WithdrawNonceAccount`, Stake `Withdraw`, and Token or Token-2022 `CloseAccount`, with accounts resolved through lookup tables.
  - Lamports moved by any other program come last as one transfer with a `null` `from` or `to`, so `valueIn - valueOut` always equals `change`. A failed transaction has no transfers.
  - `change`, `fee` and `failed` are unchanged from 0.8.0. A transaction whose transfers to and from the address cancel out is now returned with them.

## 0.8.0

### Minor Changes

- [#128](https://github.com/spiko-tech/effect-blockchain/pull/128) [`bd38b49`](https://github.com/spiko-tech/effect-blockchain/commit/bd38b4933889f4c4bd24d5be323316f33089da6d) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fetch native movements per transaction
  
  - `SolanaIndexer.fetchNativeMovements({ address, fromBlock, toBlock, retry? })` returns one `SolanaNativeMovement` (`{ transactionHash, block, change, fee, failed }`) per transaction of the slot range that changed the lamports of `address` or that it paid for, ordered by slot. `change` is the signed net change with the fee excluded, and `fee` is 0 when `address` is not the fee payer.
  - The call fails with `SolanaNativeMovementsMismatch` (`{ address, fromBlock, toBlock, expected, actual }`) unless the records add up to the balance at the end of `toBlock` minus the balance at the end of `fromBlock - 1`.
  - `SolanaIndexer.nativeChange(transaction, address)` returns `postBalances - preBalances` of an address in a `json` transaction, none when the address is not one of its accounts.

## 0.7.0

### Minor Changes

- [#123](https://github.com/spiko-tech/effect-blockchain/pull/123) [`952b383`](https://github.com/spiko-tech/effect-blockchain/commit/952b383d6eccdac1e24a2d500bac58c0557a9b75) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read native balances at many blocks in one call
  
  - `SolanaIndexer.fetchNativeBalances({ address, blocks, retry? })` returns the balances in the order of `blocks`. It lists the signatures of the address once, down to the lowest block, and reads each distinct transaction once, so a balance history costs requests in proportion to its changes.
  - `SolanaIndexer.fetchNativeBalance` reads through `fetchNativeBalances` with one block, with the same answers and requests as before.

## 0.6.0

### Minor Changes

- [#116](https://github.com/spiko-tech/effect-blockchain/pull/116) [`82ac02a`](https://github.com/spiko-tech/effect-blockchain/commit/82ac02afa9cc363abf48a6cf530574e2d292c6b9) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Retry transient failures in every `SolanaIndexer` fetch
  
  - `SolanaIndexer.fetchTransactions`, `SolanaIndexer.fetchTransactionBatch` and `SolanaIndexer.fetchNativeBalance` take `retry` in their options. It retries each `getSignaturesForAddress` page, `getTransaction`, `getBalance` or `getSlot` failing with a transient reason (`JsonRpc.isTransient`), so a retry keeps the pages and transactions already read. It is off by default.
  - The JSDoc of the three methods states their request cost.

### Patch Changes

- Updated dependencies [[`95dbf54`](https://github.com/spiko-tech/effect-blockchain/commit/95dbf54e9731e86edb85a675429c586320b8a747)]:
  - @effect-blockchain/core@0.3.0

## 0.5.0

### Minor Changes

- [#113](https://github.com/spiko-tech/effect-blockchain/pull/113) [`622200b`](https://github.com/spiko-tech/effect-blockchain/commit/622200ba6da2e58392d0f29a21111a0962605554) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add `SolanaRpc.getAccountInfo`
  
  - `getAccountInfo({ address, commitment, encoding, minContextSlot })` returns the account at the context `slot`, `null` for an address that holds none. A `minContextSlot` the endpoint has not reached fails `Lagging` and falls back to the next endpoint.
  - New models `SolanaAccountEncoding` (`"base64" | "jsonParsed"`), `SolanaAccountData`, `SolanaAccount` and `SolanaAccountInfo`: the account types `owner`, `lamports`, `executable` and `data` by encoding, and keeps every other field as raw JSON.

## 0.4.0

### Minor Changes

- [#105](https://github.com/spiko-tech/effect-blockchain/pull/105) [`94db245`](https://github.com/spiko-tech/effect-blockchain/commit/94db245363eba9b45d3a5ac818d97babfc1e90e4) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add `getBlockTime`, `getBlocksWithLimit` and `getTokenAccountsByOwner` to `SolanaRpc`.
  
  - `SolanaRpc.getBlockTime({ slot })` returns the estimated production time of a block in Unix seconds, `null` when the node has no time for it. A skipped slot fails `Pruned` and a slot not produced yet fails `Lagging`.
  - `SolanaRpc.getBlocksWithLimit({ startSlot, limit, commitment })` returns the produced slots from `startSlot` on, at most `limit`. A `limit` above 500,000 fails `Rejected` before any request.
  - `SolanaRpc.getTokenAccountsByOwner({ owner, filter, commitment, minContextSlot? })` returns `{ slot, value }`, the token accounts of `owner` by `mint` or `programId` without their data, with the `SolanaTokenAccount` and `SolanaTokenAccounts` models.
  
  The `SolanaRpc` service gains members, so a hand-written fake (`SolanaRpc.of(...)`) needs the three new entries.

- [#109](https://github.com/spiko-tech/effect-blockchain/pull/109) [`d066bbe`](https://github.com/spiko-tech/effect-blockchain/commit/d066bbebbd648d508620eeab84b3ca1fd6bb7337) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Page consecutive ranges from a signature cursor
  
  - `SolanaIndexer.fetchTransactionBatch` returns the transactions of `fetchTransactions` with a `SolanaSignatureCursor`: the last signature of each full `getSignaturesForAddress` page read above the range. Passed to the call over the next range, it starts the listing below its lowest entry above that range instead of at the head, so a backfill in ascending ranges no longer reads every newer page again for each range.
  - A cursor never changes the transactions returned: entries at or below `toBlock` and cursors of another address are ignored, and when the node answers the starting signature with an empty page (unknown or pruned), the range is listed from the head again.

## 0.3.2

### Patch Changes

- [#103](https://github.com/spiko-tech/effect-blockchain/pull/103) [`aed260d`](https://github.com/spiko-tech/effect-blockchain/commit/aed260d584db8819016876edb32a894a794cf458) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read version 1 transactions in `@effect-blockchain/solana` 0.3.2
  
  - `SolanaRpc.getTransaction` sends `maxSupportedTransactionVersion: 1` instead of 0, so the node returns legacy, version 0 and version 1 transactions instead of failing `-32015` (`Rejected`) on version 1, which stopped `SolanaIndexer.fetchTransactions` and `streamTransactions` on any range holding one.
  - The `json` message keeps every field it does not type as raw JSON, integers as decimal strings: `transactionConfig` on version 1.
  - `SolanaCompiledInstruction` is a type alias instead of an interface, with the same fields.

## 0.3.1

### Patch Changes

- [#95](https://github.com/spiko-tech/effect-blockchain/pull/95) [`ae478c2`](https://github.com/spiko-tech/effect-blockchain/commit/ae478c23a260893155d6fdac13d53febfc742fe4) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `SolanaTransactionMeta` restores the status meta fields removed in 0.2.0: `getTransaction`, `fetchTransactions` and `streamTransactions` return every field the node sends again.
  
  - Every field the library does not type (`logMessages`, `computeUnitsConsumed`, `rewards`, `returnData`...) is kept as raw JSON, integers as decimal strings, as in 0.1.0. A field a node adds later is kept the same way.
  - New typed fields: `innerInstructions` (`SolanaInnerInstruction`, with `stackHeight`), `preTokenBalances` and `postTokenBalances` (`SolanaTokenBalance`, with `uiTokenAmount.amount` as an exact `bigint` and `decimals`). Each is absent or `null` when the node did not record it.
  - `SolanaRpcJson` is the type of the untyped fields: JSON in which an integer may be a `bigint`.

## 0.3.0

### Minor Changes

- [#89](https://github.com/spiko-tech/effect-blockchain/pull/89) [`c93f90e`](https://github.com/spiko-tech/effect-blockchain/commit/c93f90ef9fb26ccf5ecf53117f0bfba35eac28e8) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Align `SolanaRelayer` and `SolanaSigner` with the other chains, and fix two status bugs.
  
  - Breaking: `SolanaRelayer.sign` takes `signer` and `cosigners` in place of `feePayer` and `signers`. `signer` pays the fee and signs first.
  - Breaking: `sign` takes `fees: { computeUnitPrice }` (the new `SolanaFees`) in place of `computeUnitPrice`. `computeUnitLimit` stays an option of `sign`.
  - Breaking: `defaultFees` and the layer's `fees` strategy have the signature `(estimate: SolanaFeeEstimate) => SolanaFees`, where `SolanaFeeEstimate` is `{ prioritizationFees }`. They took the prioritization fees and returned a `bigint`.
  - Breaking: `sign` fails with `SolanaSimulationError`, whose `reason` is `SimulationFailed`, in place of the bare `SimulationFailed`. A failed broadcast preflight stays a `SimulationFailed` reason of `SolanaBroadcastError`.
  - Breaking: the `InsufficientFundsForFee` reason of `SolanaBroadcastError` is renamed `InsufficientFunds`.
  - Breaking: `instructions` is an `Arr.NonEmptyReadonlyArray`.
  - Breaking: `SolanaSigner.fromPrivateKey` takes `{ key }` in place of a bare `Redacted`.
  - `sign` fails with a `SolanaSignerError` for a `computeUnitLimit` that is not an integer from 0 to 1,400,000 or a compute unit price that is not a u64. It used to wrap the limit silently and die with a `RangeError` on the price.
  - Fix: `SolanaRpc.getSignatureStatuses` called without `searchTransactionHistory` sent an empty config, which Agave 3.1 refuses. It now sends `searchTransactionHistory: false`.
  - Fix: `fetchTransactionStatus` no longer reports `Expired` when the endpoint that does not know the transaction is behind the finalized block above `lastValidBlockHeight`. It reads that block's slot with `getEpochInfo` and requires the status to be answered at that slot or later, and answers `NotFound` otherwise.
  - New `SolanaRpc.getEpochInfo` and `SolanaEpochInfo`.
  - New `SolanaRelayer.layerConfig`, reading `confirmations` and `computeUnitMultiplier` from `Config`.

- [#85](https://github.com/spiko-tech/effect-blockchain/pull/85) [`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `SolanaRelayer.awaitConfirmation` no longer ends on a transient RPC error.
  
  - A status read failing with a transient reason (`JsonRpc.isTransient`: `Unavailable`, `InvalidResponse`, `Lagging`) is read again on `poll`. It used to fail the wait, leaving the caller unable to tell whether the transaction landed. Any other error still fails the wait, and a `poll` that ends first returns the last read.
  - `SolanaRelayer.DEFAULT_POLL_INTERVAL` is exported, the same value as `SolanaIndexer.DEFAULT_POLL_INTERVAL`.

### Patch Changes

- [#91](https://github.com/spiko-tech/effect-blockchain/pull/91) [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Shorten the module docs and document the shared semantics once
  
  - Module headers are 1 to 3 sentences with one `@example`, and link to `docs/concepts.md` for the rules shared by the chains: endpoint fallback, error reasons, stream options, the stateless relayer, transaction statuses, confirmations and signers.
  - `SolanaRpcError` and the Indexer stream options link to the shared description instead of repeating it.
  - The README has an Rpc and Indexer example and a Relayer example, both type-checked.
  - The `SolanaRelayer` header says that `sign` does not use durable nonces, while `fetchTransactionStatus` can follow a durable-nonce transaction signed elsewhere.

- [#83](https://github.com/spiko-tech/effect-blockchain/pull/83) [`be71305`](https://github.com/spiko-tech/effect-blockchain/commit/be71305609118c749c0e38b46d60bcb4c45520eb) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Pin `@effect-blockchain/core` to the exact version released with this package (`workspace:*`)
  
  - The chain packages use core APIs marked `@internal`, so each release now depends on one exact core version instead of a caret range.
- Updated dependencies [[`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633), [`2c0d672`](https://github.com/spiko-tech/effect-blockchain/commit/2c0d672c3288722af9019ec503bf9519b1df51cd), [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897)]:
  - @effect-blockchain/core@0.2.0

## 0.2.0

### Minor Changes

- [#67](https://github.com/spiko-tech/effect-blockchain/pull/67) [`7fddf4a`](https://github.com/spiko-tech/effect-blockchain/commit/7fddf4a644175d7965018e1f35c8ccd96be156f7) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read the native (lamport) balance of an address.
  
  - `SolanaIndexer.fetchNativeBalance({ address, block })`: the lamports at the end of a slot, from the meta of the address's newest transaction at or before it, or `getBalance` at the confirmed head.
  - `SolanaIndexer.streamNativeBalance({ address, fromBlock, toBlock, step, poll, retry })`: a `SolanaNativeBalance` sample every `step` slots, following the confirmed head.
  - `SolanaRpc.getBalance({ address })` at `finalized` commitment.
  - **Breaking:** `SolanaTransactionInfo.meta` is now a typed `SolanaTransactionMeta | null` (`err`, `fee`, `preBalances`, `postBalances` as `bigint`, `loadedAddresses`) instead of raw JSON with decimal strings; its other fields (logs, token balances, inner instructions...) are dropped. The `SolanaRpc` service gains a required `getBalance` member, so a hand-written implementation needs one.

- [#80](https://github.com/spiko-tech/effect-blockchain/pull/80) [`8312b93`](https://github.com/spiko-tech/effect-blockchain/commit/8312b93ba35bf7cbc787ad37a010c25ab80147ac) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Sign and broadcast Solana transactions.
  
  - `SolanaRelayer.sign({ feePayer, signers?, instructions, blockhash?, computeUnitLimit?, computeUnitPrice? })` signs a v0 transaction and returns `{ hash, signed, lastValidBlockHeight }` before anything is sent: `hash` is the fee payer's signature and `lastValidBlockHeight` is what `fetchTransactionStatus` and `awaitConfirmation` take. A missing blockhash is the latest one at `confirmed`, a missing compute unit limit is what `simulateTransaction` consumed times `computeUnitMultiplier` (1.2 by default), a missing compute unit price comes from the fee strategy. Both are prepended as Compute Budget instructions. A transaction whose simulation fails fails with `SimulationFailed`.
  - `SolanaRelayer.broadcast({ signed })` sends it with a preflight at `confirmed` and returns its hash. A node that has already processed the transaction is a success. A preflight failure fails with a `SolanaBroadcastError` whose `reason` is `BlockhashNotFound`, `InsufficientFundsForFee` or `SimulationFailed`, which carries the transaction error and the logs.
  - `SolanaRelayer.layer` takes `fees`, a strategy from the `getRecentPrioritizationFees` entries of the accounts the transaction writes to, to a compute unit price in micro-lamports, and `computeUnitMultiplier`. `SolanaRelayer.defaultFees` is the default: the 75th percentile, at least 1 micro-lamport.
  - `SolanaInstruction` and `SolanaAccountMeta` describe the instructions to sign.
  - `SolanaRpc.layer` takes `genesisHash`, which replaces the genesis hash of `network` for a local validator or a private cluster.
  
  The `SolanaRelayer` service gains `sign` and `broadcast`, so a hand-written fake (`SolanaRelayer.of(...)`) needs the two new entries.

- [#75](https://github.com/spiko-tech/effect-blockchain/pull/75) [`7bc8ae6`](https://github.com/spiko-tech/effect-blockchain/commit/7bc8ae68a27b4d0aa339d57e87d3ae4fc142685e) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Follow a Solana transaction until it is final.
  
  - `SolanaRelayer.fetchTransactionStatus({ hash, lastValidBlockHeight? })` returns `Included { block }`, `Confirmed { block }`, `Failed { block, reason }`, `Expired` or `NotFound`, `block` being the slot. `Confirmed` and `Failed` are only reported for a finalized transaction at or below the last confirmed slot, with the same `confirmations` rule as `SolanaIndexer`. `Pending` is part of the type for parity with the other chains and never reported.
  - `Expired` is reported for an unknown transaction once the finalized block height is above its `lastValidBlockHeight`: it can no longer land.
  - `SolanaRelayer.awaitConfirmation({ hash, lastValidBlockHeight?, poll? })` polls it until `Confirmed`, `Failed` or `Expired`.
  - `SolanaRpc` gains `getSignatureStatuses` and `getBlockHeight`, with the `SolanaSignatureStatus`, `SolanaSignatureStatuses`, `SolanaTransactionError` and `SolanaInstructionError` models.
  
  The `SolanaRpc` service gains members, so a hand-written fake (`SolanaRpc.of(...)`) needs the two new entries.

- [#76](https://github.com/spiko-tech/effect-blockchain/pull/76) [`315df25`](https://github.com/spiko-tech/effect-blockchain/commit/315df257e1d82161c6c30e5c615d8eb2dbbab194) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Sign Solana transaction messages and add the RPC methods sending needs.
  
  - `SolanaSigner` is an `address` and `signTransactionMessage`, which receives the serialized transaction message and returns its 64-byte ed25519 signature. `SolanaSigner.fromPrivateKey` holds a base58 64-byte secret key in memory. `SolanaSigner.fromMessageSigner({ address, signMessage })` wraps a custody API that signs raw bytes and checks that the signature it returns was made by `address`. Failures are a `SolanaSignerError`.
  - `SolanaRpc.getLatestBlockhash({ commitment })` returns `{ slot, blockhash, lastValidBlockHeight }`.
  - `SolanaRpc.simulateTransaction({ transaction, commitment, sigVerify?, replaceRecentBlockhash? })` returns `{ slot, err, logs, unitsConsumed }` for a base64 wire transaction.
  - `SolanaRpc.getRecentPrioritizationFees({ addresses })` returns the `{ slot, prioritizationFee }` entries of the node's recent slots, in micro-lamports per compute unit.
  - `SolanaRpc.sendTransaction({ transaction, skipPreflight?, preflightCommitment?, maxRetries? })` submits a signed base64 wire transaction and returns its first signature.
  
  The `SolanaRpc` service gains `getLatestBlockhash`, `simulateTransaction`, `getRecentPrioritizationFees` and `sendTransaction`, so a hand-written fake (`SolanaRpc.of(...)`) needs the four new entries.

## 0.1.0

### Minor Changes

- [#58](https://github.com/spiko-tech/effect-blockchain/pull/58) [`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Initial release.
  
  - `SolanaRpc`: typed, read-only Solana JSON-RPC methods over an ordered list of endpoints with fallback.
  - `SolanaIndexer`: the last confirmed slot, the transactions touching an address over a slot range, and a stream of them following the confirmed head.
  - `SolanaNetwork`: named Solana clusters and their genesis hashes.
  - Schemas for `SolanaAddress` and `SolanaTransactionHash`, built on `@solana/kit`.

### Patch Changes

- Updated dependencies [[`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0)]:
  - @effect-blockchain/core@0.1.0
