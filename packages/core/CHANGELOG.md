# @effect-blockchain/core

## 0.7.0

### Minor Changes

- [#200](https://github.com/spiko-tech/effect-blockchain/pull/200) [`35bb396`](https://github.com/spiko-tech/effect-blockchain/commit/35bb3966eb6e6b6ea45e4f4c5060f197052bf9f4) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `@effect-blockchain/core` 0.7.0 lets a `Submission` conclude through a load-balanced provider, where one URL answers each request from another node.
  
  - `Submission.observe` takes the new optional field `last`, the observation the caller holds. After an `Included` one, an implementation answers that the attempt left its block only on the evidence of a node that reached that block, and answers `last` again otherwise. An implementation written for 0.6.0 compiles unchanged and behaves as before.
  - The `SequenceTaken` observation has the new optional field `usedBy`, the hash of the transaction that used the sequence, on the chains whose adapter finds it. A stored observation of 0.6.0 decodes unchanged.
  - `Submission.keepIncluded` applies the rule of `last` for an adapter, from a check that the block no longer holds the attempt.
  - `Submission.sequenceBlock` finds the block in which the sequence counter of an account passed a sequence, by reading the counter at block numbers, in at most 64 reads by default.
  - `docs/concepts.md` has a new section, "Load-balanced providers", with what each conclusion of `observe` rests on.

- [#201](https://github.com/spiko-tech/effect-blockchain/pull/201) [`0a0bb32`](https://github.com/spiko-tech/effect-blockchain/commit/0a0bb328ba9f8f8c0ea7c0e04c9338b6787affe2) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Rename `intent` to `payload`: what a submission sends is the content of a transaction in the format of its chain, without its sequence, its fees and its signature. This is a breaking change of `@effect-blockchain/core` 0.7.0, `@effect-blockchain/evm` 0.15.0, `@effect-blockchain/solana` 0.15.0, `@effect-blockchain/starknet` 0.13.0, `@effect-blockchain/stellar` 0.16.0 and `@effect-blockchain/workflow` 0.2.0.
  
  - The `intent` field of the options of `prepare`, `lane`, `sign`, `observe`, `replace` and `fill` of `Submission`, of `schemas`, and of the input of `TransactionWorkflow.execute`, is now `payload`: `transfers.workflow.execute({ key, payload })`.
  - `EvmIntent`, `SolanaIntent`, `StarknetSubmissionIntent` and `StellarSubmissionIntent` are now `EvmPayload`, `SolanaPayload`, `StarknetSubmissionPayload` and `StellarSubmissionPayload`.
  - `TransactionWorkflow.Payload`, the input of an execution, is now `TransactionWorkflow.Input`.
  - The journal of an execution started with `@effect-blockchain/workflow` 0.1.0 stores `intent` and is not read by 0.2.0: let these executions end before the upgrade.

### Patch Changes

- [#195](https://github.com/spiko-tech/effect-blockchain/pull/195) [`8d400f2`](https://github.com/spiko-tech/effect-blockchain/commit/8d400f22dfe3a380c276bca85ce5471d21f2eb64) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - `@effect-blockchain/starknet` 0.13.0 reads the refusals a node answers under the code of another one, and lets `StarknetSubmission` fill a nonce on an account contract that refuses an `INVOKE` without a call.
  
  - `StarknetSubmission.make` takes `fillerCalls`, the calls of the `INVOKE` that `fill` signs. It defaults to no call, as in 0.12.0. A Braavos account (v1.2.0) refuses that `INVOKE`: with `fillerCalls` of one transfer of 0 STRK to the account itself, its nonce is filled (checked on Madara 0.11.0-alpha.9 and starknet-devnet 0.12.0).
  - `StarknetRelayer.broadcast` fails with `ReplacementUnderpriced` when a node answers the code 52 of a used nonce and says in the `data` of its error that its mempool holds the nonce: `MempoolError(DuplicateNonce { .. })` of the Starknet sequencer through Juno, and the wording of Madara 0.11.0-alpha.9. In 0.12.0 it failed with `InvalidNonce`.
  - `StarknetRelayer.broadcast` fails with `InsufficientResources` when the L2 gas price of the transaction is under the price of the block, which the sequencer answers through Juno as the code 63, "An unexpected error occurred", and Madara as the code 55. In 0.12.0 it failed with the `StarknetRpcError` of the node, or with `ValidationFailure`, which `StarknetSubmission.isFinal` reads as final.
  - `SimulationFailed.error` of a `StarknetSimulationError` is the reason of the revert, read in the `data` of the node's error, as `ERC20: insufficient balance`. In 0.12.0 it was the message of the node, "Transaction execution error".
  - `StarknetRpc.getTransactionStatus` reads the `"execution_status": null` that Madara 0.11.0-alpha.9 answers for a transaction it has only received. In 0.12.0 it failed with `InvalidResponse`.
  
  `@effect-blockchain/core` 0.6.1 keeps the `data` member of a JSON-RPC error object, which 0.6.0 dropped, for the adapters that read it.

## 0.6.0

### Minor Changes

- [#170](https://github.com/spiko-tech/effect-blockchain/pull/170) [`41dc470`](https://github.com/spiko-tech/effect-blockchain/commit/41dc47060f9bd2a06b388b4e9ae934db55d31a48) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add the `Submission` module to `@effect-blockchain/core` 0.6.0: the shape of the submission of one transaction in steps a caller stores one by one (`prepare`, `lane`, `sign`, `broadcast`, `observe`, `replace` and the optional `fill`), with a schema for each value stored between two steps. `fill` takes the `prepared` values and the `policy` of the abandoned submission, and fails with `FeeCapReached` when the fee that replaces its attempts is above `feeCap`. It exports the `Attempt`, `Lane`, `Observation`, `AttemptStatus`, `Policy` and `Step` types, the `Observation` schema, the `Unreplaceable` error with its `FeeCapReached` and `NotReplaceableYet` reasons, and the helpers `observationOf`, `isFinal`, `landed`, `makePolicy` and `bumpFee`. `Step` names the steps an adapter's `isFinal` is asked about. `@effect-blockchain/evm` 0.14.0, `@effect-blockchain/starknet` 0.12.0, `@effect-blockchain/solana` 0.14.0 and `@effect-blockchain/stellar` 0.15.0 each build a `Submission`. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission.

### Patch Changes

- [#177](https://github.com/spiko-tech/effect-blockchain/pull/177) [`851e30c`](https://github.com/spiko-tech/effect-blockchain/commit/851e30ceea9742eea6ed0440f933b5072255a51f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add the `hash` and `reason` schemas to `Submission.schemas` in `@effect-blockchain/core` 0.6.0, next to the `observation` schema built from them, so that a caller can store the outcome of a submission: `@effect-blockchain/workflow` 0.1.0 builds the success schema of its workflow from them.

## 0.5.0

### Minor Changes

- [#168](https://github.com/spiko-tech/effect-blockchain/pull/168) [`aad6549`](https://github.com/spiko-tech/effect-blockchain/commit/aad6549af823f6a2ce687110a80c482825e419ef) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add relayer and indexer metrics, recorded with `effect/Metric` next to the RPC metrics. `Confirmations` in `@effect-blockchain/core` 0.5.0 exports `signsMetric` (`effect_blockchain_relayer_signs_total`), `broadcastsMetric` (`effect_blockchain_relayer_broadcasts_total`) and `confirmedBlockMetric` (`effect_blockchain_indexer_confirmed_block`), with `recordOutcome` and `recordConfirmedBlock`. The relayers of `@effect-blockchain/evm` 0.13.0, `@effect-blockchain/solana` 0.13.0, `@effect-blockchain/starknet` 0.11.0 and `@effect-blockchain/stellar` 0.14.0 count each `sign` (with `signDeployAccount` on Starknet and `feeBump` on Stellar) and each `broadcast` by `network` and `outcome`, `success` or the tag of the error's reason, and their indexers set the confirmed block gauge on every `lastConfirmedBlock`. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#metrics.

## 0.4.0

### Minor Changes

- [#162](https://github.com/spiko-tech/effect-blockchain/pull/162) [`7e727a2`](https://github.com/spiko-tech/effect-blockchain/commit/7e727a2b8f5f688a082811b8b27332dabecc548f) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Add the shape types every chain satisfies to `Confirmations` in `@effect-blockchain/core` 0.4.0: `TransactionStatus`,
  `SignedTransaction`, `Relayer`, `NativeMovement`, `BlockRange` and `NativeBalance`, with the `isFinal` and `netOf`
  helpers. The relayers of `@effect-blockchain/evm` 0.11.1, `@effect-blockchain/solana` 0.11.1,
  `@effect-blockchain/starknet` 0.9.1 and `@effect-blockchain/stellar` 0.12.1 wait with `Confirmations.isFinal`, and
  their indexers sum native movements with `Confirmations.netOf`. Their public types are unchanged.

- [#157](https://github.com/spiko-tech/effect-blockchain/pull/157) [`0371b4f`](https://github.com/spiko-tech/effect-blockchain/commit/0371b4f7ac246e75a0a714b92deeb2d2e785d738) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Call a JSON-RPC method the library does not wrap, with the endpoint fallback, retries, network check, spans, metrics and `<Chain>RpcError` reasons of the wrapped methods. `JsonRpc.Method` and `JsonRpc.method` are public in `@effect-blockchain/core` 0.4.0: a method is a `name`, a `params` codec and a `result` codec over `Schema.Json`. `EvmRpc` (0.12.0), `StarknetRpc` (0.10.0) and `StellarRpc` (0.13.0) gain `request(method, params)` and `requestAt(method, params, toBlock)`, only answered by an endpoint whose head has reached `toBlock`. `SolanaRpc` (0.12.0) gains `request`, which reads an integer of the reply as a `number`, or its decimal string beyond `Number.MAX_SAFE_INTEGER`. The rule is in `docs/concepts.md`.
  
  Breaking: `JsonRpc.Method` takes two type parameters (`Params`, `A`) instead of three: the body type `J` is gone, and its `result` codec decodes from `Schema.Json`.
  
  Breaking: a stub of the `EvmRpc`, `StarknetRpc` or `StellarRpc` service needs the new `request` and `requestAt` members, and a stub of `SolanaRpc` the new `request` member.

- [#163](https://github.com/spiko-tech/effect-blockchain/pull/163) [`16bbfed`](https://github.com/spiko-tech/effect-blockchain/commit/16bbfede52aa392418befd0daf275c30b045b55e) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The indexer stream engine moves into `Confirmations` of `@effect-blockchain/core` 0.4.0: `retryTransient` retries an effect while it fails with a transient reason, `followConfirmed` streams a step over the confirmed block ranges, and `sampleConfirmed` streams a sample every `step` confirmed blocks, both with the rules of `docs/concepts.md#indexer-streams`.
  
  `EvmIndexer`, `StarknetIndexer`, `StellarIndexer` and `SolanaIndexer` (except `streamTransactions`) stream through them, with the same public types. One fix: `StellarIndexer.streamNativeBalance` ends when `poll` ends before the next sample is confirmed, like the other chains, where it read the unconfirmed ledger.

- [#161](https://github.com/spiko-tech/effect-blockchain/pull/161) [`f4c6e21`](https://github.com/spiko-tech/effect-blockchain/commit/f4c6e21436fd774f25bf2c9e7136fc24a3828d96) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Invalid options fail with a typed error instead of a defect, with one rule on the four chains, described in `docs/concepts.md#invalid-options`. The new `Options` module of `@effect-blockchain/core` 0.4.0 holds the checks (`NonNegativeInt`, `PositiveInt`, `Multiplier`, `PositiveDuration`, `NonNegativeDuration`) and `validate` and `validateLayer`. Valid options behave as before.
  
  Breaking: `EvmRpc.layer`, `StarknetRpc.layer`, `SolanaRpc.layer` and `StellarRpc.layer` fail with a `Config.ConfigError` (their error type was `never`) when `timeout` is not a positive duration, `retries` is not an integer of at least 0 or `retryDelay` is a negative duration. An unparsable duration was a defect.
  
  Breaking: `EvmIndexer.layer`, `StarknetIndexer.layer` and `StellarIndexer.layer` fail with a `Config.ConfigError` naming `maxBlockRange` when it is not a positive integer, and `SolanaIndexer.layer` names `maxBatchSize`. They died with a `RangeError`.
  
  Breaking: the four `<Chain>Indexer.layer` and `<Chain>Relayer.layer` fail with a `Config.ConfigError` when `confirmations` is not an integer of at least 0, `StarknetIndexer.layer` when `chunkSize` is not a positive integer, and `StellarIndexer.layer` when `limit` is not an integer from 1 to 10000. These options were not checked.
  
  Breaking: `EvmRelayer.layer` (`gasMultiplier`), `StarknetRelayer.layer` (`feeMultiplier`) and `SolanaRelayer.layer` (`computeUnitMultiplier`) fail with a `Config.ConfigError` when the multiplier is not a finite number of at least 1. A multiplier below 1 was accepted and lowered the estimate.
  
  Breaking: `StellarRelayer.layer` fails with a `Config.ConfigError` when `validity` is not a positive integer, and when `resourceFeeMultiplier` is not a finite number of at least 1, which failed each `sign` call with a `StellarSignerError`. A `resourceFeeMultiplier` given to `sign` still fails that call with a `StellarSignerError`.
  
  Breaking: `streamNativeBalance` of the four indexers fails with a `Schema.SchemaError` naming `step` when it is not a positive safe integer, and its error type includes `Schema.SchemaError`. It died with a `RangeError`.

## 0.3.1

### Patch Changes

- [#148](https://github.com/spiko-tech/effect-blockchain/pull/148) [`d0597ce`](https://github.com/spiko-tech/effect-blockchain/commit/d0597ce2e350e72f22b4ad74fcf3cbe8dd5b579a) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The JSON-RPC engine holds the call policies every chain repeated: a call with fallback, a call only answered by an endpoint whose head reached a block, a call pinned to the endpoint of its cursor, and the head of an endpoint. The four chain RPC layers use them. No public API or behavior changes.

## 0.3.0

### Minor Changes

- [#119](https://github.com/spiko-tech/effect-blockchain/pull/119) [`95dbf54`](https://github.com/spiko-tech/effect-blockchain/commit/95dbf54e9731e86edb85a675429c586320b8a747) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Keep the transient reason when endpoints fail in sequence
  
  - When several endpoints fail, the `<Chain>RpcError` takes its `reason`, `method`, `endpoint` and `code` from the last error with a transient reason (`JsonRpc.isTransient`), else from the last error. A call that failed `Pruned` after an earlier transient failure now fails with the transient reason, so a `retry` that runs only while the reason is transient retries it.
  - `cause` still holds every endpoint's error in order, `WrongNetwork` still stops the fallback at once, and a single endpoint's error is unchanged.

## 0.2.0

### Minor Changes

- [#85](https://github.com/spiko-tech/effect-blockchain/pull/85) [`5d75cb8`](https://github.com/spiko-tech/effect-blockchain/commit/5d75cb8761d7ed6b8443e74434ee4f9e123a0633) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Share the confirmation rules of the chain packages, and parse each reply once.
  
  - New `Confirmations` module: `lastConfirmedBlock(head, confirmations)`, `DEFAULT_POLL_INTERVAL` (10 seconds) and `awaitConfirmation({ fetch, isFinal, poll? })`, which reads a status on `poll` until it is final. A read failing with a transient reason (`JsonRpc.isTransient`) is read again on `poll`, any other error fails the wait.
  - `JsonRpc.method` types a method literal, and `JsonRpc.errorsOf` lists the errors under a fallback error, both for the chain packages.
  - The engine parses a reply body once, inside the retried and timed attempt, instead of twice.

- [#90](https://github.com/spiko-tech/effect-blockchain/pull/90) [`2c0d672`](https://github.com/spiko-tech/effect-blockchain/commit/2c0d672c3288722af9019ec503bf9519b1df51cd) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - The `JsonRpc` engine can restrict a call to some of its endpoints.
  
  - The engine exposes its `endpoints`, and `withFallback(f, only)` takes an optional non-empty subset of them, tried in the order given. Both are for the chain packages.

### Patch Changes

- [#91](https://github.com/spiko-tech/effect-blockchain/pull/91) [`90ca1fa`](https://github.com/spiko-tech/effect-blockchain/commit/90ca1fa28406bffe7b4d2abc921608f44de8f897) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Use the type-checked `JsonRpc` example in the README
  
  - The README sample is the `@example` of the `JsonRpc` module, which the docs build compiles.

## 0.1.0

### Minor Changes

- [#58](https://github.com/spiko-tech/effect-blockchain/pull/58) [`b21f4e0`](https://github.com/spiko-tech/effect-blockchain/commit/b21f4e0c73c66efdcd796b98f21dd378357665b0) Thanks [@nicolas-assouad-spiko](https://github.com/nicolas-assouad-spiko)! - Initial release.
  
  - `JsonRpc`: the shared JSON-RPC engine behind the chain packages, with ordered endpoints and fallback.
  - Typed error reasons shared by every chain: `Unavailable`, `InvalidResponse`, `Lagging`, `Pruned`, `Rejected`, `WrongNetwork`.
  - `isTransient` to retry only the failures a later attempt can fix.
  - RPC metrics for every call.
