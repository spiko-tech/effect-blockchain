# @effect-blockchain/evm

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
