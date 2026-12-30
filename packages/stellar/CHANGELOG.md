# @effect-blockchain/stellar

## 0.17.0

### Minor Changes

- [#206](https://github.com/spiko-tech/effect-blockchain/pull/206) [`3b6d0a1`](https://github.com/spiko-tech/effect-blockchain/commit/3b6d0a1656f8933aa492c292e31a8bc2884a6918) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StellarSubmission.make` takes a `feePayer`: an account other than the source of the transaction, which signs and
  pays a fee bump (CAP-0015) around every attempt, the first one included, and the fee bumps of `replace`. The
  transaction itself offers no inclusion fee, so its source account, the `signer` or the `channel`, needs no XLM above
  its minimum balance. The `hash` of an attempt is then the hash of its fee bump and `inner` the hash of the
  transaction. The lane and the sequence number stay those of the source account, and one fee payer serves several
  submissions at once. `StellarRelayer.Refused` gains an optional `inner`, `true` when a node refused the transaction a
  fee bump wraps (`txFeeBumpInnerFailed`), and `StellarSubmission.isFinal` reads the refusals of a fee bump for its fee
  source (`txInsufficientBalance`, `txNoAccount`, `txBadAuth`) as retryable.
  
  Without `feePayer` nothing changes. The new fields are optional: the journal of an execution started on
  `@effect-blockchain/stellar` 0.16.0 with `@effect-blockchain/workflow` 0.2.0 and `@effect-blockchain/core` 0.7.0
  decodes on `@effect-blockchain/stellar` 0.17.0, and goes on with the options of the process that runs it.

## 0.16.0

### Minor Changes

- [#201](https://github.com/spiko-tech/effect-blockchain/pull/201) [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Rename `intent` to `payload`: what a submission sends is the content of a transaction in the format of its chain, without its sequence, its fees and its signature. This is a breaking change of `@effect-blockchain/core` 0.7.0, `@effect-blockchain/evm` 0.15.0, `@effect-blockchain/solana` 0.15.0, `@effect-blockchain/starknet` 0.13.0, `@effect-blockchain/stellar` 0.16.0 and `@effect-blockchain/workflow` 0.2.0.
  
  - The `intent` field of the options of `prepare`, `lane`, `sign`, `observe`, `replace` and `fill` of `Submission`, of `schemas`, and of the input of `TransactionWorkflow.execute`, is now `payload`: `transfers.workflow.execute({ key, payload })`.
  - `EvmIntent`, `SolanaIntent`, `StarknetSubmissionIntent` and `StellarSubmissionIntent` are now `EvmPayload`, `SolanaPayload`, `StarknetSubmissionPayload` and `StellarSubmissionPayload`.
  - `TransactionWorkflow.Payload`, the input of an execution, is now `TransactionWorkflow.Input`.
  - The journal of an execution started with `@effect-blockchain/workflow` 0.1.0 stores `intent` and is not read by 0.2.0: let these executions end before the upgrade.

- [#196](https://github.com/spiko-tech/effect-blockchain/pull/196) [`f99f1a4`](https://github.com/spiko-tech/effect-blockchain/commit/f99f1a46c61e5bab83b3b4a5cea8d11e78df0528) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `@effect-blockchain/stellar` 0.16.0 abandons at once a transaction a node refuses for an operation that can never pass, and stops `StellarSubmission.replace` from multiplying a fee bump the node refused.
  
  - `StellarSubmission.isFinal` answers true for a broadcast refused with `txFailed` when the result of an operation is a code the envelope alone decides: the `Malformed` codes of `createAccount`, `payment`, both path payments, `changeTrust`, `allowTrust`, `accountMerge`, `createClaimableBalance`, `beginSponsoringFutureReserves`, `revokeSponsorship`, `clawback`, both liquidity pool operations and `restoreFootprint`, and `setOptionsBadFlags`, `setOptionsThresholdOutOfRange`, `setOptionsBadSigner`, `setOptionsInvalidHomeDomain`, `manageDataInvalidName` and `bumpSequenceBadSeq`. The codes were read in `doCheckValid` of stellar-core v30.0.0 and `createAccountMalformed`, `accountMergeMalformed` and `setOptionsBadSigner` were measured on it. In 0.15.0 the workflow sent such a transaction again until it expired, then signed it again. A code that reads the ledger, the protocol version or the Soroban settings stays retryable, as `opBadAuth`, `opNoAccount`, `opNotSupported`, `manageSellOfferMalformed`, `setOptionsUnknownFlag`, `setTrustLineFlagsMalformed`, `extendFootprintTtlMalformed` and `invokeHostFunctionMalformed`.
  - The `Refused` reason of a `StellarBroadcastError` has the new optional field `feeCharged`: with `txInsufficientFee`, the lowest fee of the envelope the node would have taken, in stroops.
  - `StellarSubmission.replace` in 0.16.0 multiplies by 10 the last attempt that no node refused, and offers the `feeCharged` of the refusal of the last attempt when it is higher. In 0.15.0 it multiplied the last signed attempt by 10, even one the node had refused. Against a queued fee bump of 3 000 stroops per operation, a transaction of 11 payments at 100 stroops had its first fee bump of 12 000 stroops refused, then offered 120 000, below the 360 000 the node asks for, then 1 200 000. It now offers 360 000, the `feeCharged` of the first refusal, which the node takes. When a node refused every attempt, as for a transaction a validator dropped and bans, the first fee bump offers `policy.feeMultiplier` times the fee of the transaction, 1 500 stroops in place of 12 000. When the fee bump to offer is the one the node refused last, `replace` fails with `NotReplaceableYet` and the workflow sends that attempt again.
  - The answers of the node are kept in memory by the value `StellarSubmission.make` returns. A process that did not send the broadcasts, as after a restart, multiplies the last attempt by 10 as 0.15.0 did.
  - `StellarRelayer` documents what was measured on stellar-rpc v30.0.0: after the ban of a dropped envelope, the captive core of Stellar RPC answers `PENDING` to it again and the validator receives nothing, so no ledger includes it.

### Patch Changes

- [#200](https://github.com/spiko-tech/effect-blockchain/pull/200) [`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StellarSubmission.observe` in `@effect-blockchain/stellar` 0.16.0 answers that an attempt left its ledger, after an `Included` observation, only when a node that holds that ledger answers `NOT_FOUND` to `getTransaction`: its `latestLedger` is at or above the ledger and its `oldestLedger` at or below it. In 0.15.0 a node behind that ledger made the workflow tell its hooks `Reorganized`, then `Included` again, with a `confirmations` above 0. The check adds 1 request to such a read.
- Updated dependencies [[`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4), [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2), [`8d400f2`](https://github.com/spiko-tech/effect-blockchain/commit/8d400f22dfe3a380c276bca85ce5471d21f2eb64)]:
  - @effect-blockchain/core@0.7.0

## 0.15.0

### Minor Changes

- [#176](https://github.com/spiko-tech/effect-blockchain/pull/176) [`0fb1b00`](https://github.com/spiko-tech/effect-blockchain/commit/0fb1b00cb2d8f5f5467d70afe4800dcaa8b448b9) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StellarRelayer` in `@effect-blockchain/stellar` 0.15.0 estimates before it signs. `estimateFees` returns the `fees` that `sign` takes, from an address or a signer: the inclusion fee of the layer's fee strategy and, for a Soroban invocation, `fees.soroban`, the `transactionData`, resource fee (with `resourceFeeMultiplier`) and unsigned authorization entries of one simulation. `sign` with those `fees` simulates nothing and signs the entries up to `maxLedger`, and with `sequence` and `maxLedger` too it sends no request: it no longer reads the account when both are given. `fetchSequence` reads the sequence number of an account with the ledger it was read at. `feeBump` takes `replaces`, the envelope a validator may still hold in its queue, and then offers at least `REPLACEMENT_FEE_MULTIPLIER` (10) times its inclusion fee per operation, the lowest fee stellar-core v30.0.0 accepts for a replacement. `StellarFees` gains the optional `soroban` field, of the new type `StellarSorobanFees`.

- [#182](https://github.com/spiko-tech/effect-blockchain/pull/182) [`2ec9f2e`](https://github.com/spiko-tech/effect-blockchain/commit/2ec9f2e81fec8b13b2cfe6f90d5e3dd0586f7cb0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add `StellarSubmission` in `@effect-blockchain/stellar` 0.15.0: the `Submission` of `@effect-blockchain/core` 0.6.0 over `StellarRelayer`, for the `TransactionWorkflow` of `@effect-blockchain/workflow` 0.1.0. `StellarSubmission.make({ network, signer, channel, cosigners, validity })` serves one signing account: its intent is the operations as XDR, its lane a `Lease` on the account whose sequence number is used, `prepare` calls `estimateFees`, `sign` reuses the prepared fees and reads only the latest ledger, and an expired attempt is signed again at the same sequence number. `validity` is at least 2, as `maxLedger` is an exclusive bound, which the documentation of `StellarRelayer` now states: a transaction signed with `validity` N can enter the N - 1 ledgers after the latest one. `StellarRelayer` behaves as in 0.14.0. `prepare` refuses more than 100 operations. `replace` wraps the transaction in a fee bump of at least 10 times its inclusion fee per operation (`REPLACEMENT_FEE_MULTIPLIER`) and compares its total fee in stroops with `policy.feeCap`. `observe` answers `SequenceTaken` once the sequence number is used and every attempt is unknown at that ledger or later. `StellarSubmission.isFinal` is the `isFinal` of `TransactionWorkflow.make`, and `StellarSubmission.laneKey` names the lane of an account.

### Patch Changes

- Updated dependencies [[`851e30c`](https://github.com/spiko-tech/effect-blockchain/commit/851e30ceea9742eea6ed0440f933b5072255a51f), [`41dc470`](https://github.com/spiko-tech/effect-blockchain/commit/41dc47060f9bd2a06b388b4e9ae934db55d31a48)]:
  - @effect-blockchain/core@0.6.0

## 0.14.0

### Minor Changes

- [#168](https://github.com/spiko-tech/effect-blockchain/pull/168) [`aad6549`](https://github.com/spiko-tech/effect-blockchain/commit/aad6549af823f6a2ce687110a80c482825e419ef) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add relayer and indexer metrics, recorded with `effect/Metric` next to the RPC metrics. `Confirmations` in `@effect-blockchain/core` 0.5.0 exports `signsMetric` (`effect_blockchain_relayer_signs_total`), `broadcastsMetric` (`effect_blockchain_relayer_broadcasts_total`) and `confirmedBlockMetric` (`effect_blockchain_indexer_confirmed_block`), with `recordOutcome` and `recordConfirmedBlock`. The relayers of `@effect-blockchain/evm` 0.13.0, `@effect-blockchain/solana` 0.13.0, `@effect-blockchain/starknet` 0.11.0 and `@effect-blockchain/stellar` 0.14.0 count each `sign` (with `signDeployAccount` on Starknet and `feeBump` on Stellar) and each `broadcast` by `network` and `outcome`, `success` or the tag of the error's reason, and their indexers set the confirmed block gauge on every `lastConfirmedBlock`. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#metrics.

### Patch Changes

- Updated dependencies [[`aad6549`](https://github.com/spiko-tech/effect-blockchain/commit/aad6549af823f6a2ce687110a80c482825e419ef)]:
  - @effect-blockchain/core@0.5.0

## 0.13.0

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

- [#166](https://github.com/spiko-tech/effect-blockchain/pull/166) [`8631552`](https://github.com/spiko-tech/effect-blockchain/commit/8631552d103bbebdf9d2b0ce1ec5d9d30c12e07e) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StellarSigner` takes and returns `StellarXdr.StellarTransactionEnvelopeXdr` in `@effect-blockchain/stellar` 0.13.0, the type `StellarRelayer.sign` already returns and `StellarRelayer.broadcast` takes.
  
  Breaking: `StellarUnsignedTransaction.envelope` and the result of `StellarSigner.signTransaction` are `StellarXdr.StellarTransactionEnvelopeXdr` instead of `string`. Decode a base64 envelope with `Schema.decodeUnknownEffect(StellarXdr.StellarTransactionEnvelopeXdr)`, and have a custom signer return one.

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

## 0.12.0

### Minor Changes

- [#150](https://github.com/spiko-tech/effect-blockchain/pull/150) [`83e4b1f`](https://github.com/spiko-tech/effect-blockchain/commit/83e4b1fcdb318832e56c6765906391b8452dfaed) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StellarRpc` covers every Stellar RPC method with `getTransactions` and `getVersionInfo`. `getTransactions` reads one page of the transactions applied from `startLedger` on, or after a cursor pinned to the endpoint that issued it, like `getLedgers`. `getVersionInfo` reads the version of the answering endpoint. A stub of the `StellarRpc` service needs both members.

### Patch Changes

- [#148](https://github.com/spiko-tech/effect-blockchain/pull/148) [`d0597ce`](https://github.com/spiko-tech/effect-blockchain/commit/d0597ce2e350e72f22b4ad74fcf3cbe8dd5b579a) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The JSON-RPC engine holds the call policies every chain repeated: a call with fallback, a call only answered by an endpoint whose head reached a block, a call pinned to the endpoint of its cursor, and the head of an endpoint. The four chain RPC layers use them. No public API or behavior changes.
- Updated dependencies [[`d0597ce`](https://github.com/spiko-tech/effect-blockchain/commit/d0597ce2e350e72f22b4ad74fcf3cbe8dd5b579a)]:
  - @effect-blockchain/core@0.3.1

## 0.11.0

### Minor Changes

- [#146](https://github.com/spiko-tech/effect-blockchain/pull/146) [`151bbd7`](https://github.com/spiko-tech/effect-blockchain/commit/151bbd7a69b17aa903786f008f41cf8a4edd2154) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `fetchNativeMovements` returns the time of the block of each movement as `blockTimestamp`, a `bigint` in seconds since the Unix epoch, under the same name on the three packages. It is read from a response the call already fetches: no new request.
  
  - EVM 0.9.1: `EvmNativeMovement.blockTimestamp` is the `timestamp` of the `eth_getBlockByNumber` block.
  - Stellar 0.10.0: `StellarNativeMovement.blockTimestamp` is the ledger close time, the `createdAt` of the `getTransaction` reply.
  - Solana 0.9.0: `SolanaNativeMovement.blockTimestamp` is the `blockTime` of `getTransaction`, else the one of the `getSignaturesForAddress` entry. When neither has one, the call fails with an `InvalidResponse` `SolanaRpcError` naming the slot.
  
  Every other field is unchanged.

## 0.10.0

### Minor Changes

- [#129](https://github.com/spiko-tech/effect-blockchain/pull/129) [`5e07e9a`](https://github.com/spiko-tech/effect-blockchain/commit/5e07e9a66ca4b3f038503a7517a967e7561f53ff) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Group topic filters, keep event indexes and read the events of failed transactions
  
  - `StellarIndexer.fetchEvents` and `streamEvents` take any number of `topics` patterns: they are split into groups of 25, the most one `getEvents` request takes (5 filters of 5 patterns), next to the groups of 5 `contractIds`. An event matching patterns of several groups is returned once, and the result stays in chain order.
  - `StellarRpc.getEvents` takes up to 25 `topics` patterns, sent as up to 5 filters of 5 in one request.
  - `StellarContractEvent` keeps `transactionIndex` and `operationIndex`, which stellar-rpc sends since v23.0.0. They are required: an event built by hand needs them. `fetchArchivedEvents` fills them with the values `getEvents` returns.
  - The events filter of `fetchEvents`, `streamEvents` and `fetchArchivedEvents` takes `includeFailed` (default `false`) to keep the events of failed transactions: since protocol 23, their `fee` events on the native asset contract. `fetchArchivedEvents` flags them `inSuccessfulContractCall: false`.
  - stellar-rpc v30.0.0 no longer sends `inSuccessfulContractCall`: `getEvents` on such a node returns the `fee` events of failed transactions as successful ones, whatever `includeFailed`.

- [#135](https://github.com/spiko-tech/effect-blockchain/pull/135) [`2eadc59`](https://github.com/spiko-tech/effect-blockchain/commit/2eadc5996d5da45daf5d32828ed145ee4d8e3128) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Fetch the native movements of an account per transaction.
  
  - `StellarIndexer.fetchNativeMovements({ address, fromBlock, toBlock, retry? })` returns one `StellarNativeMovement` per transaction that moved XLM from or to the account or made it pay a fee: `{ transactionHash, block, transactionIndex, valueIn, valueOut, fee, failed, transfers }`, in stroops, ordered by ledger then by application order.
  - It reads the `transfer`, `mint`, `burn`, `clawback` and `fee` events of the native asset contract (CAP-67), those of failed transactions included, and each transaction with `getTransaction` for its status and its application order. A Soroban fee refund is deducted from `fee`.
  - A `StellarNativeTransfer` is `{ kind, from?, to?, value, operationIndex }`: an end is the strkey of an account, a contract, a claimable balance or a liquidity pool.
  - Each range of at most `maxBlockRange` ledgers is checked against the change of the account balance and fails with `StellarNativeMovementsMismatch` when they differ.
  - `StellarRpc.getTransaction` names the `endpoint` that answered in its reply (`StellarTransactionInfo.endpoint`), so an error raised from a `NOT_FOUND` reply names it. A reply built by hand needs the field.

## 0.9.1

### Patch Changes

- [#125](https://github.com/spiko-tech/effect-blockchain/pull/125) [`cb0b3e7`](https://github.com/spiko-tech/effect-blockchain/commit/cb0b3e7695a8638a47041535e163ad9cee06b249) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read the account entry at the highest requested block in `StellarIndexer.fetchNativeBalances`
  
  - The `getLedgerEntries` call sends `minLedger` at the highest of `blocks` instead of the lowest, so an endpoint that has not reached the highest block no longer answers, and the balances at the higher blocks include every change up to them.

## 0.9.0

### Minor Changes

- [#122](https://github.com/spiko-tech/effect-blockchain/pull/122) [`c6b36cf`](https://github.com/spiko-tech/effect-blockchain/commit/c6b36cfa2fa81d0a6b592abe7edeb0ddf511454a) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read native balances at many ledgers in one walk
  
  - `StellarIndexer.fetchNativeBalances` returns the native balance of an account at the end of each of `blocks`, in the order of `blocks`. It costs the requests of a single `fetchNativeBalance` at the lowest block, whatever the number of blocks, and none for an empty `blocks`. It takes `archive` and `retry` like `fetchNativeBalance`.
  - `StellarIndexer.fetchNativeBalance` reads through the same walk with one block.

## 0.8.0

### Minor Changes

- [#120](https://github.com/spiko-tech/effect-blockchain/pull/120) [`fa97507`](https://github.com/spiko-tech/effect-blockchain/commit/fa975077bf446fbecb461a43716b159b496450cb) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read the ledgers of a past native balance from the archive endpoints directly
  
  - `StellarIndexer.fetchNativeBalance` takes `archive`: each ledger that changed the account is read from the endpoints flagged `archive` only, and the read fails `Rejected` when no endpoint is flagged `archive`. The account entry stays on the regular endpoints. Off by default.
  - `StellarIndexerNativeBalanceOptions` takes the same `archive`, for the first sample of `StellarIndexer.streamNativeBalance`.

## 0.7.0

### Minor Changes

- [#119](https://github.com/spiko-tech/effect-blockchain/pull/119) [`95dbf54`](https://github.com/spiko-tech/effect-blockchain/commit/95dbf54e9731e86edb85a675429c586320b8a747) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Hop to the archive endpoints when any regular endpoint failed `Pruned`
  
  - `StellarIndexer` reads a ledger from the endpoints flagged `archive` when one of the regular endpoints failed `Pruned`, even when an earlier one failed with a transient reason and the call reports that reason (`@effect-blockchain/core` fallback rule).

- [#117](https://github.com/spiko-tech/effect-blockchain/pull/117) [`ab46dbe`](https://github.com/spiko-tech/effect-blockchain/commit/ab46dbee14cd0c4e8231dedad8bed52feef888ae) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read past native balances by hopping back through the ledgers that changed the account
  
  - `StellarIndexer.fetchNativeBalance` reads the account entry at the head, then the `getLedgers` meta of each ledger that changed the account after `block`, one ledger per request, instead of every ledger since `block`. The first sample of `streamNativeBalance` reads the same way.
  - `fetchNativeBalance` fails `InvalidResponse` when a ledger does not change the account its entry names, or names a later previous change.
  - `fetchNativeBalance` and `fetchEvents` take `retry`, which retries each request that failed with a transient reason. It is off by default.

### Patch Changes

- Updated dependencies [[`95dbf54`](https://github.com/spiko-tech/effect-blockchain/commit/95dbf54e9731e86edb85a675429c586320b8a747)]:
  - @effect-blockchain/core@0.3.0

## 0.6.0

### Minor Changes

- [#114](https://github.com/spiko-tech/effect-blockchain/pull/114) [`3b21f9c`](https://github.com/spiko-tech/effect-blockchain/commit/3b21f9c528528e5cf0692284dbac69e8a7a4c1fd) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Sign address authorization entries in `@effect-blockchain/stellar` 0.6.0
  
  - `StellarSigner` gains an optional `signAuthEntry({ network, hash })`, which signs the SHA-256 of a Soroban authorization entry's preimage (CAP-46-11) and returns the 64-byte ed25519 signature. `fromHashSigner` and `fromPrivateKey` provide it through `signHash` and the secret seed.
  - `StellarRelayer.sign` signs the `sorobanCredentialsAddress` entries of the simulation whose address is the signer's or a cosigner's, in the format of the SDK's `authorizeEntry`, valid up to the transaction's `maxLedger`, then simulates the signed invocation again for its resources. It used to fail with `UnsupportedAuth`.
  - A cosigner that only signs an authorization entry, and is the source of no operation, does not sign the transaction, which the network would refuse with `txBadAuthExtra`.
  - `UnsupportedAuth` remains for a contract address, an account no signer with `signAuthEntry` covers, and other credentials.

- [#111](https://github.com/spiko-tech/effect-blockchain/pull/111) [`86885ee`](https://github.com/spiko-tech/effect-blockchain/commit/86885ee7b14a423a8333f7713d1577ae1b54913c) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Margin on the simulated resource fee
  
  - `StellarRelayer.layer` and `StellarRelayer.layerConfig` take `resourceFeeMultiplier` (default 1, so nothing changes without it), and `StellarRelayer.sign` takes the same option per call, which wins over the layer's. The simulation's `minResourceFee` of a Soroban invocation is multiplied, to the hundredth and rounded up, in the transaction's `sorobanData.resourceFee` and in its total fee. The margin lands in the refundable part of the resource fee, which guards against `invokeHostFunctionInsufficientRefundableFee`, and the node refunds what the transaction does not use.
  - A `resourceFeeMultiplier` below 1, or not finite, fails `sign` with a `StellarSignerError` before any request.

## 0.5.0

### Minor Changes

- [#101](https://github.com/spiko-tech/effect-blockchain/pull/101) [`ef657a2`](https://github.com/spiko-tech/effect-blockchain/commit/ef657a26875477b808ee676422536358de4c4e6b) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Require `@stellar/stellar-sdk` 17
  
  - Breaking: the `@stellar/stellar-sdk` peer dependency is `^17.0.0` instead of `^16.4.1`. Upgrade the SDK to 17 (tested with 17.0.0 and 17.4.0), which needs Node 22.12 or later. Version 16 is no longer supported: SDK 17 rebuilds the `xdr` namespace on `@stellar/js-xdr` 5, so the library decodes ledgers, transactions and results with its new API.
  - The public API of the package is unchanged, and so are the values it decodes: base64 XDR strings in and out, `0x` hashes, result codes and balances.

## 0.4.0

### Minor Changes

- [#93](https://github.com/spiko-tech/effect-blockchain/pull/93) [`36166d6`](https://github.com/spiko-tech/effect-blockchain/commit/36166d6e89c51bcca14cedf01d6d8bea5e3e5cb5) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Read old native balances from the endpoints flagged `archive`
  
  - `StellarIndexer.fetchNativeBalance` and `streamNativeBalance` read a `getLedgers` page again from the endpoints flagged `archive` when the regular endpoints fail it `Pruned`, so a `block` older than their retention no longer fails. With no endpoint flagged `archive`, the `Pruned` error stands.

## 0.3.0

### Minor Changes

- [#92](https://github.com/spiko-tech/effect-blockchain/pull/92) [`8b4d3ac`](https://github.com/spiko-tech/effect-blockchain/commit/8b4d3acd78b16244e9a5172d0886ec9b5ded5cba) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StellarIndexer.fetchArchivedEvents` reads contract events older than a regular endpoint's retention from the archive endpoints.
  
  - `fetchArchivedEvents({ filter, fromBlock, toBlock, concurrency?, retry? })` returns a `StellarIndexerBatch`. It pages `getLedgers` on the endpoints flagged `archive` and decodes each `LedgerCloseMeta` (`TransactionMeta` v3 and v4) into the contract events `getEvents` returns, ids included, with the same contract and topic filter. Events of failed transactions are left out.
  - `LEDGERS_PAGE_SIZE` (10) is the `getLedgers` page size of the Indexer, and `StellarIndexerArchivedEventsOptions` the options type.

- [#88](https://github.com/spiko-tech/effect-blockchain/pull/88) [`2f4d949`](https://github.com/spiko-tech/effect-blockchain/commit/2f4d949a8669e43d6b96a7a008fc984591dc94cb) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Align `StellarRelayer` and `StellarSigner` with the other chains, and stop two ways a transaction could fail late.
  
  - `sign` fails with a `StellarSimulationError` of reason `RestoreRequired` (`transactionData`, `minResourceFee`) when the simulation returns a `restorePreamble`. It used to sign the invocation, which then failed in a ledger and paid its fee. `StellarRpc.simulateTransaction` now returns `restorePreamble`.
  - A result code this version does not list no longer throws inside `broadcast` and `fetchTransactionStatus`: it reads `undefined`.
  - New `StellarRelayer.layerConfig` (`confirmations`, `validity`), `StellarFees`, `StellarFeeEstimate` and `StellarTransactionStatusOptions`.
  - `StellarBroadcastError` has a `cause` holding the node's reply.
  - Breaking: `feeBump` returns a full `StellarSignedTransaction` (`hash`, `signed`, `sequence`, `maxLedger` of the inner transaction) instead of `{ hash, signed }`, so `awaitConfirmation(bumped)` can end in `Expired`.
  - Breaking: `sign({ fee })` and `feeBump({ fee })` are replaced by `fees: { fee }` (`StellarFees`, stroops per operation).
  - Breaking: `defaultFees` and the `fees` option of `layer` are `(estimate: StellarFeeEstimate) => StellarFees` instead of `(inclusionFee: StellarFeeDistribution) => bigint`.
  - Breaking: a `txBadSeq` refusal is the reason `InvalidNonce` and a `txInsufficientBalance` refusal is `InsufficientFunds`, instead of `Refused` with that `code`. `Refused` keeps the other codes.
  - Breaking: `StellarTransactionFailure.code` and each entry of `operations` (also on `Refused`) can be `undefined`.
  - Breaking: `StellarSigner.fromPrivateKey({ key })` replaces `fromPrivateKey(key)`.

- [#90](https://github.com/spiko-tech/effect-blockchain/pull/90) [`2c0d672`](https://github.com/spiko-tech/effect-blockchain/commit/2c0d672c3288722af9019ec503bf9519b1df51cd) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StellarRpc.getLedgers` returns one page with its cursor, and endpoints can be flagged `archive`.
  
  - Breaking: `getLedgers` returns a `StellarLedgersPage` (`{ ledgers, cursor, latestLedger, oldestLedger }`) instead of `ReadonlyArray<StellarLedger>`. Read `page.ledgers` where the array was used.
  - `getLedgers` takes `{ startLedger, limit? }` or `{ cursor, limit? }` (`StellarLedgersOptions`). A `StellarLedgersCursor` is only sent to the endpoint that issued it, with no fallback, like a `getEvents` cursor.
  - A page that does not start at the requested ledger or that skips a ledger fails `InvalidResponse`. A cursor the endpoint no longer retains fails `Pruned`.
  - `StellarRpcEndpoint` gains `archive?: boolean`, also read by `layerConfig`. `getLedgers({ startLedger, archive: true })` only asks the endpoints flagged `archive`, in their configured order, and fails `Rejected` without a request when none is flagged. Every other call still goes through all the endpoints.

- [#85](https://github.com/spiko-tech/effect-blockchain/pull/85) [`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `StellarRelayer.awaitConfirmation` no longer ends on a transient RPC error.
  
  - A status read failing with a transient reason (`JsonRpc.isTransient`: `Unavailable`, `InvalidResponse`, `Lagging`) is read again on `poll`. It used to fail the wait, leaving the caller unable to tell whether the transaction landed. Any other error still fails the wait, and a `poll` that ends first returns the last read.
  - `StellarRelayer.DEFAULT_POLL_INTERVAL` is exported, the same value as `StellarIndexer.DEFAULT_POLL_INTERVAL`.

### Patch Changes

- [#91](https://github.com/spiko-tech/effect-blockchain/pull/91) [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Shorten the module docs and document the shared semantics once
  
  - Module headers are 1 to 3 sentences with one `@example`, and link to `docs/concepts.md` for the rules shared by the chains: endpoint fallback, error reasons, stream options, the stateless relayer, transaction statuses, confirmations and signers.
  - `StellarRpcError` and the Indexer stream options link to the shared description instead of repeating it.
  - The README has an Rpc and Indexer example and a Relayer example, both type-checked.
  - `StellarRelayer.sign` documents `UnsupportedAuth` and the authorization entries passed by the caller, which are kept.
  - `StellarRpc` documents what a node answers to a second copy of a transaction: `DUPLICATE`, then `TRY_AGAIN_LATER`, then `txBadSeq`.
  - `StellarRpcEndpoint` no longer says that endpoint names must be unique: a cursor goes to the first endpoint with the name of the one that issued it.
  - The channel account and fee bump sample moved from the module header to the `@example` of `feeBump`.

- [#83](https://github.com/spiko-tech/effect-blockchain/pull/83) [`be71305`](https://github.com/spiko-tech/effect-blockchain/commit/be71305609118c749c0e38b46d60bcb4c45520eb) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Pin `@effect-blockchain/core` to the exact version released with this package (`workspace:*`)
  
  - The chain packages use core APIs marked `@internal`, so each release now depends on one exact core version instead of a caret range.
- Updated dependencies [[`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633), [`2c0d672`](https://github.com/spiko-tech/effect-blockchain/commit/2c0d672c3288722af9019ec503bf9519b1df51cd), [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897)]:
  - @effect-blockchain/core@0.2.0

## 0.2.0

### Minor Changes

- [#68](https://github.com/spiko-tech/effect-blockchain/pull/68) [`8597f19`](https://github.com/spiko-tech/effect-blockchain/commit/8597f1979e24aee0420a3e9c470f33ecf7f197b6) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Index the native (XLM) balance of an account.
  
  - `StellarIndexer.fetchNativeBalance({ address, block })`: the balance in stroops at the end of a ledger.
  - `StellarIndexer.streamNativeBalance({ address, fromBlock, toBlock?, step, poll?, retry? })`: a `StellarNativeBalance` sample every `step` ledgers, following the confirmed head.
  - `StellarRpc.getLedgers` (ledger metas, raw base64 XDR, falling back from `Pruned` to an archive endpoint) and `StellarRpc.getLedgerEntries` (raw base64 entries at the head, failing `Lagging` below `minLedger`).
  - History is read from the ledger metas of `getLedgers`, 1 to 3 MB per mainnet ledger: `step` does not reduce these reads.
  - An account missing at the head reads `0` at every ledger, even if it was merged later.
  - The `StellarRpc` service gains `getLedgers` and `getLedgerEntries`: a hand-written `StellarRpc` implementation (a test fake, for example) needs both.

- [#82](https://github.com/spiko-tech/effect-blockchain/pull/82) [`06c09d3`](https://github.com/spiko-tech/effect-blockchain/commit/06c09d3d3b6191f045d71991677dd1ec536f9bf0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Channel accounts and sponsored account creation on Stellar.
  
  - `StellarRelayer.sign` takes a `channel`: the transaction uses the channel's sequence number and balance, its operations without a source account act for `signer`, and both sign. Several transactions of one account can then be in flight at once, one per channel. Wrapping the result with `feeBump` makes one funded account pay for every channel.
  - `StellarRelayer.sign` takes `cosigners`, the signers of the operations whose source is another account.
  - `StellarRelayer.createSponsoredAccount({ sponsor, account })` returns the three operations creating an account whose reserve is paid by its sponsor, for `sign` with the new account as a cosigner.
  - `StellarLedgerEntry` gains `extXdr`, the `LedgerEntryExt` XDR that `getLedgerEntries` returns on recent nodes: it holds the sponsor of the entry.

- [#77](https://github.com/spiko-tech/effect-blockchain/pull/77) [`e097ada`](https://github.com/spiko-tech/effect-blockchain/commit/e097ada7f4d12da2dd10cf869e44a51df540c089) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Sign and broadcast Stellar transactions.
  
  - `StellarSigner`: a signer is `{ address, signTransaction }` and signs a whole transaction or fee bump envelope. `fromPrivateKey(seed)` holds an `S...` secret seed, `fromHashSigner({ address, signHash })` wraps a custody API that only signs the transaction hash. Failures are a `StellarSignerError`.
  - `StellarRelayer.sign({ signer, operations, sequence?, fee?, maxLedger? })` signs a transaction of classic operations (base64 `Operation` XDR) and returns `{ hash, signed, sequence, maxLedger }` before anything is sent. A missing sequence is the account's sequence number plus 1, a missing fee per operation comes from the fee strategy, a missing `maxLedger` is the latest ledger plus `validity`.
  - `StellarRelayer.broadcast({ signed })` sends the envelope and returns its hash. A node that already holds the transaction, or has it in a ledger, is a success. `TRY_AGAIN_LATER` and a refusal fail with a `StellarBroadcastError` whose `reason` is `TryAgainLater` or `Refused`, with the result code (`txBadSeq`, `txInsufficientFee`...).
  - `StellarRelayer.layer` takes `fees`, a strategy from the classic inclusion fees of `getFeeStats` to a fee per operation, and `validity` (60 ledgers by default). `StellarRelayer.defaultFees` is the default: the 90th percentile, at least 100 stroops.
  - `StellarRpc` gains `getFeeStats` and `sendTransaction`.
  - `StellarNetwork` gains `StellarStandalone`, the local network of `stellar/quickstart --local`.
  
  The `StellarRpc` service gains `getFeeStats` and `sendTransaction`, and the `StellarRelayer` service `sign` and `broadcast`: a hand-written fake (`StellarRpc.of(...)`, `StellarRelayer.of(...)`) needs the new entries. Code matching every `StellarNetwork` needs a `StellarStandalone` case.

- [#81](https://github.com/spiko-tech/effect-blockchain/pull/81) [`7013f22`](https://github.com/spiko-tech/effect-blockchain/commit/7013f2244a28c9673cc8cfdee3df0ecf7f38be2f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Sign Soroban invocations and fee bumps on Stellar.
  
  - `StellarRelayer.sign` simulates a transaction of one `invokeHostFunction` operation and gives it its footprint, its resource fee and its authorization entries. Its fee per operation comes from the Soroban inclusion fees of `getFeeStats`. A failed simulation, or an entry another address must sign, fails with a `StellarSimulationError` whose `reason` is `SimulationFailed` or `UnsupportedAuth`.
  - `StellarRelayer.feeBump({ signer, signed, fee? })` wraps a signed transaction in a fee bump paid by `signer` and returns `{ hash, signed }`, with the hash of the fee bump. A missing fee comes from the fee strategy, and is at least the fee of the inner transaction.
  - `StellarRpc` gains `simulateTransaction`.
  - `StellarRpc.sendTransaction` fails `InvalidResponse` when the node answers for another hash than the envelope's, and `Rejected` without a request when the envelope is not XDR.
  
  The `StellarRpc` service gains `simulateTransaction` and the `StellarRelayer` service `feeBump`: a hand-written fake (`StellarRpc.of(...)`, `StellarRelayer.of(...)`) needs the new entries. `StellarRelayer.sign` can now fail with a `StellarSimulationError`.

- [#74](https://github.com/spiko-tech/effect-blockchain/pull/74) [`ea6c8a7`](https://github.com/spiko-tech/effect-blockchain/commit/ea6c8a73948570dc6cadb05f5941347ea3a12745) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Follow a Stellar transaction until it is final.
  
  - `StellarRelayer.fetchTransactionStatus({ hash, maxLedger? })` returns `Included { block }`, `Confirmed { block }`, `Failed { block, reason }`, `Expired` or `NotFound` (`Pending` is kept for parity with the other chains and never reported: Stellar RPC only knows closed ledgers). `block` is the ledger sequence. `Confirmed` and `Failed` are only reported at or below the last confirmed ledger, with the same `confirmations` rule as `StellarIndexer`.
  - `Failed.reason` is a `StellarTransactionFailure`: the transaction result code (`txFailed`, `txBadSeq`, `txInsufficientFee`...) and, for `txFailed`, the result code of each operation (`paymentUnderfunded`, `opNoAccount`...), typed by the `StellarTransactionResultCode` and `StellarOperationResultCode` schemas.
  - `Expired` is final: the transaction is unknown and the node's latest ledger is above `maxLedger`, the upper bound of the transaction's `ledgerBounds`.
  - `StellarRelayer.awaitConfirmation({ hash, maxLedger?, poll? })` polls it until `Confirmed`, `Failed` or `Expired`.
  - `StellarRpc.getTransaction({ hash })` over `getTransaction`, with the `StellarTransactionInfo` model. A node only holds the transactions of the ledgers it retains: an older one is `NOT_FOUND`.
  
  The `StellarRpc` service gains a member, so a hand-written fake (`StellarRpc.of(...)`) needs a `getTransaction` entry.

## 0.1.0

### Minor Changes

- [#58](https://github.com/spiko-tech/effect-blockchain/pull/58) [`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Initial release.
  
  - `StellarRpc`: typed, read-only Stellar RPC methods over an ordered list of endpoints with fallback.
  - `StellarIndexer`: the last confirmed ledger, the Soroban contract events of a set of contracts over a ledger range, and a stream of them following the confirmed head.
  - `StellarNetwork`: named Stellar networks and their passphrases.
  - Schemas for `StellarAddress` (account and contract strkeys), `StellarContractEvent` and `StellarTransactionHash`, built on `@stellar/stellar-sdk`.

### Patch Changes

- Updated dependencies [[`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0)]:
  - @effect-blockchain/core@0.1.0
