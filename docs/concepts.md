---
title: Concepts
permalink: /concepts
nav_order: 7
---

# Concepts

The four chain packages (`evm`, `starknet`, `solana`, `stellar`) share the rules on this page. Each module documents
what is specific to its chain.

## Networks

A `<Chain>Rpc` layer takes a `network`: the name of a preset the library lists, or a custom network for any other
chain, such as a new L2, a local node started with its own chain ID, or a private cluster. The layer resolves it with
`<Chain>Network.make`, and every service built over the RPC reads the resolved network from `rpc.network`.

| chain    | identity the network check compares  | presets                                          |
| -------- | ------------------------------------ | ------------------------------------------------ |
| EVM      | `chainId`, from `eth_chainId`        | `EvmNetwork.networks`                            |
| Starknet | `chainId`, from `starknet_chainId`   | `Starknet`, `StarknetSepolia`                    |
| Solana   | `genesisHash`, from `getGenesisHash` | `Solana`, `SolanaDevnet`, `SolanaTestnet`        |
| Stellar  | `passphrase`, from `getNetwork`      | `Stellar`, `StellarTestnet`, `StellarStandalone` |

A network holds its identity, a `name` and its default `confirmations`. The `name` is the `network` attribute of the
metrics and spans, and appears in the errors. A Starknet network also holds `feeTokenAddress`, the token the Indexer
reads as the native coin. A custom network gives every field, as in the example of `EvmNetwork.make`.

`layerConfig` reads a preset name or a custom network with the `<Chain>NetworkInput` schema, e.g.
`Config.schema(EvmNetwork.EvmNetworkInput, ["EVM", "NETWORK"])` reads `EVM_NETWORK=Base`, or `EVM_NETWORK_name`,
`EVM_NETWORK_chainId` and `EVM_NETWORK_confirmations` from the environment. The path is an array because the
environment provider of Effect splits variable names on `_`, so the single key `"EVM_NETWORK"` finds no nested field.

## Endpoint fallback

A `<Chain>Rpc` layer takes an ordered list of endpoints. A call starts at the first endpoint and moves to the next one
when it fails. Each endpoint is checked once to serve the configured network, and an endpoint serving another network
fails the call with `WrongNetwork` without falling back.

Every failure is a `<Chain>RpcError` with a `reason`, matched with `Effect.catchReason`. The reasons are the
[`JsonRpc.Reason`](https://github.com/spiko-tech/effect-blockchain/blob/main/packages/core/src/JsonRpc.ts) union:

| reason            | meaning                                                                   | retried on the same endpoint |
| ----------------- | ------------------------------------------------------------------------- | ---------------------------- |
| `Unavailable`     | transport error, timeout, HTTP error status or a code the chain maps here | yes, except a timeout        |
| `InvalidResponse` | the reply is not JSON or fails its schema                                 | no                           |
| `Lagging`         | the endpoint is behind the requested block                                | no                           |
| `Pruned`          | the endpoint lacks the requested history                                  | no                           |
| `Rejected`        | any other JSON-RPC error, or params that do not encode                    | no                           |
| `WrongNetwork`    | the endpoint does not serve the configured network                        | no                           |

After the last endpoint, the error takes its `reason`, `method`, `endpoint` and `code` from the last error with a
transient reason, else from the last error, so that a call retried while its reason is transient still runs when a
later endpoint failed for good. Its `cause` is an `AggregateError` holding the error of each endpoint in order. `code` is the JSON-RPC error code or the HTTP status. The `name` of an endpoint
appears in errors, spans and metrics. Its `url` is `Redacted` and never does.

`JsonRpc.isTransient(reason)` is `true` for `Unavailable`, `InvalidResponse` and `Lagging`: a later attempt can
succeed. The other reasons answer the same at the same block.

A paging cursor (`getEvents` on Starknet and Stellar, `getLedgers` and `getTransactions` on Stellar) records the name
of the endpoint that issued it, and the next page is only sent to that endpoint, with no fallback. The first endpoint
with that name receives it, so give each endpoint its own name.

## Methods the library does not wrap

A JSON-RPC method that a `<Chain>Rpc` does not wrap, such as a provider method (`alchemy_getAssetTransfers`, the
Helius DAS methods) or a client namespace (`trace_filter`), is described with
[`JsonRpc.method`](https://github.com/spiko-tech/effect-blockchain/blob/main/packages/core/src/JsonRpc.ts): its
`name`, a `params` codec to the JSON-RPC `params` (none is sent when it encodes to `undefined`) and a `result` codec
from the JSON of the reply's `result`.

`<Chain>Rpc.request(method, params)` sends it like a wrapped method: endpoint fallback, retries, the network check,
spans, metrics, and a `<Chain>RpcError` whose `reason` follows the error codes of the chain. Params that do not encode
fail with `Rejected` before any request, and a result that does not decode fails with `InvalidResponse`.

`<Chain>Rpc.requestAt(method, params, toBlock)` is only answered by an endpoint whose head has reached `toBlock`: the
block number on EVM and Starknet, the ledger sequence on Stellar. An endpoint below it fails with `Lagging` and the
call moves to the next one. Solana has no `requestAt`, as its head depends on the commitment: pass `minContextSlot` in
the params of a method that takes it. On Solana, an integer of the reply is a `number`, or its decimal string beyond
`Number.MAX_SAFE_INTEGER`, so that it is never rounded.

## Archive endpoints on Stellar

A Stellar RPC node retains about 7 days of ledgers by default, and less on some providers. An endpoint configured with
`archive: true` serves the whole history. It takes every call like the other endpoints, and it is the only kind that
takes a `getLedgers` call asking for `archive`. Without an archive endpoint, a read below the retention window fails
with `Pruned`.

A past native balance is read from the account entry at the head, then back through the ledger of each change since.
An account missing at the head reads `0` at every past ledger, so a merged account reads `0` before its merge, and a
merged then recreated account reads `0` before its re-creation. With `archive: true`, `fetchNativeBalance` reads those
ledgers from the archive endpoints only, which saves a request per regular endpoint for each ledger past their retention.

## Indexer streams

A stream reads confirmed blocks from `fromBlock` on and follows the confirmed head.

- `toBlock` ends the stream after the batch or sample that reaches it. The stream is empty when `fromBlock > toBlock`.
- `poll` decides when to read the head again once the stream has caught up. It defaults to
  `Schedule.spaced(DEFAULT_POLL_INTERVAL)` (10 seconds), restarts after each batch, and its end ends the stream:
  `Schedule.recurs(0)` drains to the head and stops.
- `retry` retries a step that failed with a transient reason at the same position. It is off by default.

Delivery is at-least-once: save `batch.toBlock` once the batch is handled and resume from `toBlock + 1`.

`Confirmations.followConfirmed` (block ranges) and `Confirmations.sampleConfirmed` (one sample every `step` blocks) in
`@effect-blockchain/core` implement these rules for every chain, except Solana `streamTransactions`, which pages
signatures.

## Invalid options

Each layer checks its options when it is built. An option out of its range fails the layer with a `Config.ConfigError`
whose cause is a `Schema.SchemaError` naming the option, so `layer` and `layerConfig` fail with the same error. The
`step` of `streamNativeBalance` is checked when the stream starts, and a wrong one ends the stream with that
`Schema.SchemaError`, matched with `Stream.catchTag("SchemaError", ...)`. An omitted option takes its default.

| option                                                                             | accepted values               |
| ---------------------------------------------------------------------------------- | ----------------------------- |
| `confirmations`, `retries`                                                         | an integer of at least 0      |
| `maxBlockRange`, `maxBatchSize`, `chunkSize`, `validity`, `step`                   | an integer of at least 1      |
| `limit` of `StellarIndexer.layer`                                                  | an integer from 1 to 10000    |
| `gasMultiplier`, `feeMultiplier`, `computeUnitMultiplier`, `resourceFeeMultiplier` | a finite number of at least 1 |
| `timeout`                                                                          | a positive duration           |
| `retryDelay`                                                                       | a duration of 0 or more       |

## History reads

A history read costs requests in proportion to the changes of its subject or to its results, and never to the number of
blocks between the requested block and the head. Each history method states its request cost. `fetchNativeBalances`
reads the balances at many blocks for the cost of one read at the lowest of them.

Every indexer reads the native balance of an address at many blocks with `fetchNativeBalances`, in the order of the
blocks, and `fetchNativeBalance` reads one block through it.

Every indexer returns one record per transaction that moved the native coin of an address over `[fromBlock, toBlock]`
with `fetchNativeMovements`, ordered by block, then by position in the block. A record holds `valueIn`, `valueOut`,
the `fee` the address paid, `failed`, and the `transfers` from or to the address in execution order: `valueIn` and
`valueOut` are the sums of `transfers`, the fee is never one of them, and a failed transaction only has its fee. A
record also holds `blockTimestamp`, the time of its block in seconds since the Unix epoch, read from a response the
call already fetches on EVM, Solana and Stellar, and from the header of each block holding a record on Starknet. On
Solana a record also holds `change`, equal to `valueIn - valueOut`, and lamports moved by a program the library does
not decode come last as one transfer with a `null` counterparty. The sum of the records is checked against the balance at `toBlock` minus the balance at
`fromBlock - 1`, for each range of `maxBlockRange` blocks on EVM, Starknet and Stellar. A difference fails with
`<Chain>NativeMovementsMismatch`, which holds `expected` and `actual`: save no record of that range. On EVM,
`codeScan: "bisect"` finds the changed blocks of an address with code by bisection on its balance instead of reading
every block, and misses transfers in and out that cancel between two blocks read with the same balance. There is no
stream: the caller reads one range after the other.

Every indexer read (`fetch*` and `stream*`) takes `retry`, which retries each request that failed with a transient
reason. A retry sends that request again and keeps the pages already read. It is off by default.

## Stateless relayer

A `<Chain>Relayer` sends an account's own transactions and manages their nonces and fees, in the sense of
[OpenZeppelin Relayer](https://docs.openzeppelin.com/relayer). It does not pay for another account's transaction
(meta-transactions, paymasters). It keeps no state: the application stores hashes and nonces, decides when to resend
and holds the keys.

`sign` reads the next nonce or sequence number from the node when none is given. Two concurrent `sign` calls for one
account read the same value, so senders sharing an account pass their own.

## Store the hash, then broadcast

`sign` returns the transaction hash without sending anything. Store the hash, with the nonce or expiry returned next
to it, before calling `broadcast`: after a crash between the two, the application has a hash to look up.

`broadcast` is idempotent. Sending the same signed transaction again returns the same hash, including when the node
answers that it already holds the transaction or has it in a block.

## Transaction status

`fetchTransactionStatus` answers with one status, as the answering endpoint sees the transaction. Every chain status
satisfies [`Confirmations.TransactionStatus`][confirmations], with the chain's failure `reason` as its type parameter,
and [`Confirmations.isFinal`][confirmations] is `true` for the final ones:

| status      | meaning                                                             | final |
| ----------- | ------------------------------------------------------------------- | ----- |
| `Pending`   | known to the node, not in a block                                   | no    |
| `Included`  | in `block`, above the last confirmed block                          | no    |
| `Confirmed` | succeeded in `block`, at or below the last confirmed block          | yes   |
| `Failed`    | failed in `block`, at or below the last confirmed block             | yes   |
| `Expired`   | unknown to the node, and past the last block that could hold it     | yes   |
| `NotFound`  | unknown to the node: not propagated yet, dropped, pruned, never sent | no    |

`Expired` exists on Solana and Stellar, where a transaction carries an expiry (`lastValidBlockHeight`, `maxLedger`).
Solana and Stellar nodes do not expose unprocessed transactions, so their relayers never return `Pending`. On Solana,
`fetchTransactionStatus` takes the `blockhashSlot` returned by `sign`: with it, `Expired` is answered only by an
endpoint whose finalized slot reached the block closing the window of the transaction and whose own ledger holds every
slot from `blockhashSlot` on. On Stellar, `maxLedger` is an exclusive bound, and `Expired` is answered once the latest
ledger is above it.

`awaitConfirmation` reads the status on `poll` (every 10 seconds by default) until it is final, and reads again after
a transient error. `NotFound` keeps polling, so bound the wait with `Effect.timeout`.

[confirmations]: https://github.com/spiko-tech/effect-blockchain/blob/main/packages/core/src/Confirmations.ts

## Confirmations and finality

The last confirmed block is the head minus `confirmations`. The Relayer and the Indexer of a chain take the same
`confirmations` option and default, so they agree on it.

| chain    | head                         | default `confirmations`                                        |
| -------- | ---------------------------- | -------------------------------------------------------------- |
| EVM      | latest block                 | per network, see `EvmNetwork.make`                             |
| Starknet | latest block accepted on L2  | 0                                                              |
| Solana   | latest `finalized` slot      | 0                                                              |
| Stellar  | latest closed ledger         | 0, a closed ledger is never reverted                           |

These are the defaults of the presets: a custom network sets its own `confirmations`.

On Solana, the `Confirmed` status means finalized. A block at the `confirmed` commitment is `Included`.

## Submission

[`Submission`][submission] is the shape of the submission of one transaction, in steps that a caller stores one by one:
stopped after any step, the caller resumes from what it stored and never sends a second transaction. A chain adapter
builds it over its `<Chain>Relayer`, and a [transaction workflow](#transaction-workflow) runs it. Every chain package
ships its adapter, `<Chain>Submission.make`, which serves one signing account: see [Chain adapters](#chain-adapters).

| step        | what it does                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------- |
| `prepare`   | simulates the payload and estimates its gas and fees: a payload that reverts fails here              |
| `lane`      | names what a sequencer allocates before the first `sign`                                            |
| `sign`      | signs an attempt at the allocated sequence without sending it, to store before `broadcast`          |
| `broadcast` | sends an attempt, and is idempotent                                                                 |
| `observe`   | reads where all the attempts of the submission stand, as one observation                            |
| `replace`   | signs an attempt with a higher fee, which can only land when none of the earlier ones does          |
| `fill`      | signs a transaction that only uses an allocated sequence, when its submission is abandoned          |

A lane is what the submissions of one account share. `prepare` runs before the allocation, so a payload that reverts
takes no sequence.

| lane      | chains        | what a sequencer allocates                                                          |
| --------- | ------------- | ----------------------------------------------------------------------------------- |
| `Counter` | EVM, Starknet | the next nonce of the account, so that several submissions are in flight at once    |
| `Lease`   | Stellar       | the account itself, for one submission at a time, at its next sequence number       |
| `None`    | Solana        | nothing: a transaction carries a recent blockhash                                   |

`key` names the account on its network, and `floor` reads the next sequence the chain accepts for it. A `Counter`
allocation is the highest of `floor` and the last sequence allocated plus 1. A `Lease` allocation is `floor`: the
account has no other submission in flight, and a submission abandoned before it landed used no sequence. `fill` exists
on a `Counter` lane only: a nonce that no transaction uses blocks every later nonce of the account.

`observe` answers one observation for all the attempts, built from the status of each with
[`Submission.observationOf`][submission], and [`Submission.isFinal`][submission] is `true` for the final ones:

| observation     | meaning                                                                                  | final |
| --------------- | ---------------------------------------------------------------------------------------- | ----- |
| `Pending`       | the node knows an attempt, and none is in a block                                        | no    |
| `NotFound`      | the node knows no attempt: not propagated yet, dropped, or never sent                    | no    |
| `Included`      | the attempt `hash` is in `block`, above the last confirmed block                         | no    |
| `Confirmed`     | the attempt `hash` succeeded in `block`, at or below the last confirmed block            | yes   |
| `Failed`        | the attempt `hash` failed in `block`, at or below the last confirmed block, for `reason` | yes   |
| `Expired`       | every attempt is unknown to the node, and past the last block that could hold it         | no    |
| `SequenceTaken` | at the confirmed `block`, a transaction that is none of the attempts used the sequence   | yes   |

`SequenceTaken` holds `usedBy`, the hash of the transaction that used the sequence, on the chains whose adapter finds
that transaction: EVM and Starknet.

The attempt in a block can be any of them, an older one mined after its replacement included:
[`Submission.landed`][submission] picks it from `hash`. After `Expired`, no attempt can land any more, so `sign` signs
a new one at the same sequence, with the expired attempts as `previous`. `Expired` exists on Solana and Stellar, and
`SequenceTaken` on the `Counter` and `Lease` lanes.

`replace` signs the same nonce with higher fees on a `Counter` lane and wraps the transaction in a fee bump on Stellar.
On Solana nothing ties two attempts together, so it only signs once every attempt is `Expired`. It fails with an
`Unreplaceable`, whose `reason` is `FeeCapReached` or `NotReplaceableYet`, and the attempts already signed stay valid.
The fee of a replacement is the fee of the last attempt times the higher of `feeMultiplier` and the minimum the nodes
of the chain take, so a `feeMultiplier` below that minimum still gives a replacement they accept.

`fill` receives the `prepared` values and the `policy` of the abandoned submission. With attempts to replace, its fee
is the one `replace` would offer from the last attempt, and it fails with `FeeCapReached` as `replace` does. Without
one, `feeCap` does not apply, as for the first `sign`.

A `Policy` holds what is the same on every chain. `Submission.makePolicy` checks its options as in
[Invalid options](#invalid-options) and fails with a `Schema.SchemaError`.

| option             | default    | meaning                                                                          |
| ------------------ | ---------- | -------------------------------------------------------------------------------- |
| `rebroadcastAfter` | 30 seconds | how long the attempts may stay `NotFound` before the last one is broadcast again |
| `replaceAfter`     | 2 minutes  | how long the attempts may stay out of a block before `replace`                   |
| `feeMultiplier`    | 1.25       | what `replace` multiplies the fee of the last attempt by, at least 1             |
| `feeCap`           | none       | the highest fee a replacement may offer, in the unit of the chain's attempt fee  |
| `maxAttempts`      | 5          | the most attempts one submission may sign, an integer of at least 1              |

### Chain adapters

| chain    | adapter              | lane key                                | `floor`                                      |
| -------- | -------------------- | --------------------------------------- | -------------------------------------------- |
| EVM      | `EvmSubmission`      | `evm:<chain ID>:<address>`              | the transaction count at the `pending` block |
| Starknet | `StarknetSubmission` | `starknet:<chain ID>:<address>`         | the nonce at the pre-confirmed block         |
| Solana   | `SolanaSubmission`   | none                                    | none                                         |
| Stellar  | `StellarSubmission`  | `stellar:<network name>:<address>`      | the sequence number of the account plus 1    |

On Starknet the pre-confirmed block does not count the transactions waiting in the mempool. On Stellar the account
of the lane is the one whose sequence number the transactions use: the `channel` when given, the `signer` otherwise.
A `feePayer` is part of the submission and of no lane: it signs and pays a fee bump around every attempt, the first
one included, and a validator reads no sequence number of it. One fee payer therefore serves the submissions of
several accounts at once.

On Starknet, `StarknetSubmission.makeDeployAccount` builds the adapter of the `DEPLOY_ACCOUNT` of an account, on the
lane of that account: the deployment takes the nonce 0, and the `INVOKE`s of the account, sent through
`StarknetSubmission.make`, take the next ones.

`prepare` fails for a payload that can never be sent:

- On EVM, `prepare` fails when the node refuses to estimate the call, as for one that reverts. A creation has more
  ways to fail: see [Contract creation on EVM](#contract-creation-on-evm).
- On Starknet, `prepare` fails when the calls revert in the fee estimation. The `prepare` of a deployment fails when
  the payload does not deploy at the address of the signer, when the account is already deployed, and when the node
  cannot estimate the deployment, as for a class that is not declared.
- On Solana, `prepare` fails when the instructions fail their simulation, or mark as signer an account that is neither
  the signer nor a cosigner.
- On Stellar, `prepare` fails when a Soroban invocation fails its simulation, or for more than 100 operations. Classic
  operations are not simulated: one that fails does so in a ledger, as a `Failed` observation.

`observe` answers the observations that depend on the chain as follows:

| chain    | `Pending` | `Expired`                                           | `SequenceTaken`                                      |
| -------- | --------- | --------------------------------------------------- | ---------------------------------------------------- |
| EVM      | yes       | never: a transaction is valid until its nonce is used | the nonce at the last confirmed block is above the nonce of the attempts |
| Starknet | yes       | never: a transaction carries no expiry              | the nonce at the last confirmed block is above the nonce of the attempts |
| Solana   | never     | the blockhash of every attempt has expired          | never: a transaction has no sequence                 |
| Stellar  | never     | the latest ledger is above the `maxLedger` of every attempt | the account shows the sequence number of the attempts as used |

Each of these is answered only once an endpoint proves that no attempt landed, and the observation stays as the
statuses of the attempts give it until then:

- On EVM and Starknet, `SequenceTaken` needs the block that holds the transaction of the account at the nonce of the
  attempts, and that transaction to be none of them. An attempt found in that block is the observation. See
  [Load-balanced providers](#load-balanced-providers).
- On Solana, `Expired` needs an endpoint whose finalized slot reached the block closing the window of every attempt,
  and whose own ledger holds every slot since the blockhash of each attempt was read.
- On Stellar, `Expired` and `SequenceTaken` need a node at that ledger or later to which every attempt is unknown, and
  `Expired` also needs the sequence number of the account to be below the one of the attempts.

On Starknet a reverted attempt is `Failed` and has used its nonce. A `DEPLOY_ACCOUNT` is never reverted: when another
transaction deployed the account, the observation is `SequenceTaken` with that transaction as `usedBy`. On Stellar a `maxLedger` is an exclusive bound: an
attempt signed with `validity` N, an integer of at least 2, can enter the N - 1 ledgers after the latest one.

After `Expired`, `sign` signs a new attempt that can land only when none of the `previous` ones does:

- On Solana, `sign` reads every `previous` attempt again and fails with a `SolanaAttemptNotExpired` unless each one is
  `Expired`, and with a `SolanaStaleBlockhash` when the blockhash it read expires no later than one of them.
- On Stellar, `sign` signs the same operations at the same sequence number with a later `maxLedger`, and fails with a
  `StellarSignerError` when the ledger it read gives a `maxLedger` that is not above the one of every `previous`
  attempt.

`replace` raises a fee by the higher of `feeMultiplier` and the minimum of the chain, and compares it with `feeCap`:

| chain    | what a replacement raises                             | minimum of the chain | `feeCap` bounds                           |
| -------- | ----------------------------------------------------- | -------------------- | ----------------------------------------- |
| EVM      | `maxFeePerGas` and `maxPriorityFeePerGas`             | 10% above each fee   | `maxFeePerGas`, in wei per gas            |
| Starknet | the `tip` and the `maxPricePerUnit` of L2 gas         | 10% above each, and 1 FRI | their sum, in FRI per unit of L2 gas |
| Solana   | the compute unit price                                | none                 | that price, in micro-lamports per compute unit |
| Stellar  | the inclusion fee per operation, in a fee bump        | 10 times the fee a validator queues | the total fee of the fee bump, in stroops |

- On EVM, a replacement keeps the nonce and the gas, and each fee is at least the one of a new estimate, lowered to
  `feeCap`. The minimum is geth's `txpool.pricebump`, which Bor, reth, Erigon and Nethermind share: see
  [EVM clients](#evm-clients).
- On Starknet, a replacement keeps the nonce and the other bounds. The minimum is the `fee_escalation_percentage` of
  the sequencer's mempool. A node refuses a replacement it does not take with `InvalidNonce`, as it does a used nonce,
  so that error never ends a submission. A `DEPLOY_ACCOUNT` is replaced under the same rule.
- On Solana, there is no replacement by fee: `replace` signs with a new blockhash once every attempt is `Expired`, and
  fails with `NotReplaceableYet` before.
- On Stellar, a replacement is a fee bump around the transaction of the last attempt, so every attempt shares one
  sequence number. The `feePayer` of the submission signs and pays it, and its `signer` without one. With a
  `feePayer` the first attempt is a fee bump as well, around a transaction that offers no inclusion fee: `hash` is
  then the hash of the fee bump and `inner` the one of the transaction. `feeCap` bounds the replacements, and the
  first attempt offers the fee of the estimate whatever the cap. The minimum is `canReplaceByFee` of stellar-core, and
  the total fee includes the Soroban resource fee. `replace` multiplies the last attempt that no node refused, and
  offers the `feeCharged` of a
  `txInsufficientFee` refusal when it is higher: the fee that replaces what the validator queues. The answers of the
  node are kept in memory by the `StellarSubmission` value, so a process that did not send the broadcasts multiplies
  the last attempt. `replace` fails with `NotReplaceableYet` once the last attempt can no longer enter the next
  ledger, and when the fee bump to offer is the one a node refused last, which the workflow sends again.

`fill` exists on the `Counter` lanes:

- On EVM, `fill` signs a transfer of 0 to the zero address, which runs no code.
- On Starknet, `fill` signs an `INVOKE` with an empty call list, which OpenZeppelin and Argent accounts run. A
  Braavos account refuses it at its validation: the broadcast fails with `ValidationFailure`, and the sequence of a
  submission that ends without a transaction is a `Gap`. A deployment has no `fill`: only the `DEPLOY_ACCOUNT` of an
  address uses its nonce 0.

#### Contract creation on EVM

An `EvmPayload` without `to` creates a contract: `data` is its init code, and `value` is sent to the new contract.
The transaction is the EIP-1559 one of a call with an empty `to` ([EIP-1559][eip-1559]), and every signer of
`EvmSigner` signs it.

- **Address.** The contract is created at the last 20 bytes of `keccak256(rlp([sender, nonce]))`, which
  `EvmAddress.createdAddress` computes. Each attempt of a creation holds it as `contractAddress`, and it is the
  `contractAddress` of the receipt. A replacement keeps the nonce, so it keeps the address. A filler is a transfer
  of 0 wei to the account itself: when it lands, nothing is created.
- **`prepare`.** The node estimates the init code, and `prepare` fails with an `EvmSimulationError` of reason
  `SimulationFailed` when it refuses: the constructor reverts, the init code is larger than the chain allows
  (49152 bytes, [EIP-3860][eip-3860]) or the code it returns is (24576 bytes, [EIP-170][eip-170]). The limits are
  those of the chain, which the node knows: the adapter holds no copy of them. The estimate covers the intrinsic gas
  of a creation, 32000 gas and 2 gas per 32 bytes of init code above the one of a call. `prepare` then asks the node,
  with `eth_call` at the `latest` block, for the code the creation deploys, and fails with the reason
  `NoCodeDeployed` when there is none: such a transaction succeeds and creates an account without code. A payload
  with neither `to` nor `data` fails with the reason `MissingInitCode` before any request, and so do `sign` and
  `estimateFees` of the relayer and every signer. The three reasons are final for `EvmSubmission.isFinal`, and no
  nonce is taken.
- **`broadcast`.** Init code above the limit that reaches a node is refused with `InvalidTransaction`. Code above
  the limit of EIP-170 is accepted by every client, and the transaction fails in its block.
- **`Confirmed`.** The creation succeeded in its block. The observation does not read the code at the address: a
  constructor that destroys its contract through a delegate call and returns code passes `prepare`, succeeds, and
  leaves no code ([EIP-6780][eip-6780]). Read `eth_getCode` at the block of the outcome where that matters.
- **Order.** `prepare` simulates on the state of the answering node. A payload that calls a contract created by
  another submission is prepared once that submission is `Confirmed`: before, the estimate runs against an address
  without code.
- **`SequenceTaken`.** A creation in a block has `to: null`. It is read as any transaction of the account, as the
  attempt or as the transaction named by `usedBy`.

On ZKsync Era and the chains built on it, a contract is created by a call of a system contract with an EIP-712
transaction, at another address. This is out of scope: `EvmSubmission` creates no contract there.

The clients were measured with init code of 49153 bytes, with code of 24577 bytes, and with a gas limit 1 under the
intrinsic gas:

| client                | init code over 49152 bytes                         | code over 24576 bytes, at the estimate    | gas under the intrinsic gas       |
| --------------------- | -------------------------------------------------- | ----------------------------------------- | --------------------------------- |
| Anvil 1.9.0           | refused, `max initcode size exceeded`              | `EVM error CreateContractSizeLimit`       | accepted, dropped at the next block |
| reth 2.12.1           | refused, `max initcode size exceeded`              | `EVM error: CreateContractSizeLimit`      | refused, `intrinsic gas too low`  |
| go-ethereum 1.17.12   | accepted up to 131072 bytes on a dev chain         | `contract creation code storage out of gas` | mined, failed, on a dev chain   |
| Bor 2.13.2            | accepted on a dev chain, which has no limit        | `max code size exceeded`                  | mined, failed, on a dev chain     |
| Nitro 3.13.0          | refused, `max initcode size exceeded`              | `max code size exceeded`                  | refused, `intrinsic gas too low`  |
| octez-evm-node 0.69   | refused, `initcode exceeded the allowed size`      | `transaction failed: Halt`                | refused, gas limit too low        |

The dev chains of go-ethereum and Bor run a fork or a configuration with other limits, which is why the adapter
leaves them to the node. Every client answers a reverting constructor at the estimate, has `to: null` in the block,
in the transaction and in the receipt of a creation, and creates the contract at the computed address.

[eip-1559]: https://eips.ethereum.org/EIPS/eip-1559

[eip-3860]: https://eips.ethereum.org/EIPS/eip-3860

[eip-170]: https://eips.ethereum.org/EIPS/eip-170

[eip-6780]: https://eips.ethereum.org/EIPS/eip-6780

#### EVM clients

A node answers a refused `eth_sendRawTransaction` with a message of its own client. `EvmRelayer.broadcast` reads it
as one of the answers below, and `EvmSubmission.isFinal` ends a first broadcast on `InvalidTransaction` only.

| answer of the node                                                    | read as                       | what the workflow does                                    |
| --------------------------------------------------------------------- | ----------------------------- | --------------------------------------------------------- |
| it already has the transaction                                        | a success                     | observes the attempt                                      |
| the nonce is used, and the node knows the hash                        | a success                     | observes the attempt                                      |
| the nonce is used, and the node does not know the hash                | `InvalidNonce`                | observes the attempt, until `Confirmed` or `SequenceTaken` |
| the pool holds a transaction at the nonce whose fees are too close    | `ReplacementUnderpriced`      | `replace` raises the fees again                           |
| the fee is under the base fee, or under the minimum of the node       | `FeeTooLow`                   | `replace` offers the fees of a new estimate               |
| the balance does not cover the gas and the value                      | `InsufficientFunds`           | sends the attempt again every `rebroadcastAfter`          |
| the nonce is too far above the next nonce of the account              | `NonceTooHigh`                | sends the attempt again every `rebroadcastAfter`          |
| the pool is full, or holds the most it keeps for one sender           | `PoolFull`                    | sends the attempt again every `rebroadcastAfter`          |
| `gas` times `maxFeePerGas` is above the cap of the node               | `FeeTooHigh`                  | sends the attempt again every `rebroadcastAfter`          |
| the bytes break a rule of the chain                                   | `InvalidTransaction`          | ends with `Abandoned`, and gives the nonce back or fills it |
| anything else, a wrong chain ID included                              | the `EvmRpcError` of the node | sends the attempt again every `rebroadcastAfter`          |

A final error makes the workflow give the nonce back or fill it, so it must prove that no node holds the attempt.

- `InvalidTransaction` proves it: a gas limit under the intrinsic gas or above the limit of a transaction or of a
  block, a priority fee above `maxFeePerGas`, a transaction type the chain does not have, init code above the size
  the chain allows, and bytes that do not decode are refused by every node of the chain. On Arbitrum and Etherlink the gas limit must also cover the fee of the data
  posted to the parent chain, which moves: the sequencer that refuses the attempt does not hold it either.
- `InvalidNonce` is also the answer of a node behind another one for an attempt that is in a block.
- `NonceTooHigh` and `PoolFull` end when earlier transactions land, and `InsufficientFunds` when the account is funded.
- `FeeTooHigh` is a setting of the answering node, 1 ether by default on go-ethereum (`rpc.txfeecap`). Another
  endpoint may take the attempt, or may already hold it when the answer of an earlier broadcast was lost. The
  attempt stays refused until an operator cancels the submission or sends through a node with a higher cap.
- A wrong chain ID tells that the endpoint serves another chain, where the bytes may be valid.

The messages of go-ethereum 1.17.12, Bor 2.13.2, reth 2.12.1, Nitro 3.13.0, octez-evm-node 0.69 and Anvil 1.9.0 were
measured on a node. Those of Erigon 3.8.3 and Besu 26.12.1 were read in their binaries, and those of Nethermind 2.3.0
were reported. [`EvmRefusals.test.ts`][evm-refusals] lists each message with its reason.

The clients also differ in what their pool does, and the adapter and the workflow account for it:

- **Replacement.** go-ethereum, Bor, reth, Erigon and Nethermind take a replacement whose `maxFeePerGas` and
  `maxPriorityFeePerGas` are each at least 110% of the fee they replace, rounded down, and above it. `replace` and
  the filler of `fill` multiply each fee by at least 1.1, round up and add at least 1 wei, so a priority fee of 0 or
  1 wei is replaced too.
- **Minimum priority fee.** Bor refuses a priority fee under 25 gwei with `FeeTooLow` (`txpool.pricelimit`), and a
  block without a transaction reports a reward of 0. On `Polygon` and `PolygonAmoy` the relayer gives 25 gwei to the
  fee strategy as `minimumPriorityFeePerGas`, and `defaultFees` offers at least that. A custom network passes its
  own `fees` to `EvmRelayer.layer`. An attempt signed under the minimum is replaced by one at the fee of a new
  estimate.
- **Transactions behind a nonce gap.** go-ethereum and Bor queue 64 transactions of an account behind a nonce it
  has not used (`txpool.accountqueue`). They answer a hash for the next ones and drop them. Erigon refuses a nonce
  more than 64 above the one of the account with `NonceTooHigh`. reth kept the 70 that were sent to it. A dropped
  attempt is `NotFound`, and the workflow sends it again every `rebroadcastAfter` until the gap is filled.
- **Pending transaction count.** With nonce n unused and nonce n + 1 in the pool, `eth_getTransactionCount` at the
  `pending` block answers n on go-ethereum, Bor, reth, Nethermind and Anvil, and n + 2 on Erigon. The `floor` of the
  lane is that count, and the sequencer allocates the highest of `floor` and of its last allocation plus 1, so no
  nonce is given twice on either. A gap is known to the sequencer alone: on Erigon, a new sequencer that reads
  `floor` while a gap is open allocates above the gap and leaves it.
- **Arbitrum (Nitro).** The sequencer puts a transaction in a block before it answers the broadcast: the receipt
  exists at once, and an attempt is never `Pending`. A transaction it took cannot be replaced, so `replace` and
  `fill` only serve an attempt it refused: the replacement lands when it is accepted, and the filler of an attempt
  that is in a block is refused with `InvalidNonce` while the execution ends `Confirmed`. A nonce above the next
  one is held for about 1 second, during which the same bytes answer `already known`, then refused with
  `NonceTooHigh` and dropped: the workflow sends it again every `rebroadcastAfter`, and it lands once a filler or the
  earlier submission has used the nonce below. A dev node has neither a `safe` nor a `finalized` block.
- **Etherlink (octez-evm-node).** The node answers a hash to every transaction of a nonce and puts in a block the
  first one it received, whatever the others pay. A replacement and a filler are therefore accepted and never mined
  while the attempt they follow is in the pool: `Replaced` is emitted, and the execution ends `Confirmed` with the
  first attempt, also after a `cancel`. The node keeps 16 transactions per sender (`--tx-pool-tx-per-addr-limit`)
  and refuses the next one with `PoolFull`. It takes a transaction behind a nonce gap, shows it by hash, and drops
  it at the next block. In both cases the workflow sends the attempt again every `rebroadcastAfter`. The sandbox
  also takes a transaction of an account without funds, or under the base fee, and drops it at the next block. The
  node refuses the `safe` block tag. It refuses an estimate with the code -32005, which `EvmRpc` reads as
  `Unavailable`: the relayer reads `execution reverted`, `transaction validation error` and
  `transaction failed: Halt` in its message as a failed simulation, after the retries of the endpoint.

The relayer and the adapter count `confirmations` under the head and read no `safe` or `finalized` block, so a node
without these tags is served as the others.

[submission]: https://github.com/spiko-tech/effect-blockchain/blob/main/packages/core/src/Submission.ts

[evm-refusals]: https://github.com/spiko-tech/effect-blockchain/blob/main/packages/evm/test/EvmRefusals.test.ts

## Load-balanced providers

One URL of a provider can stand in front of several nodes, each at its own head, and answer each request from another
one. A node behind the others does not know a transaction they have in a block, and answers as a node that never
received it. This section says what `observe` concludes through such a URL.

A conclusion that ends a submission, or that lets it sign again, rests on a read that no node behind the others can
answer:

| conclusion                             | read it rests on                                                              | answer of a node that lags          |
| -------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------- |
| `Included`, `Confirmed`, `Failed`      | the receipt or the status of an attempt, which names its block                | none, so nothing is concluded       |
| `SequenceTaken` on EVM and Starknet    | the block that holds the transaction that used the nonce                      | no block, so nothing is concluded   |
| `SequenceTaken`, `Expired` on Stellar  | a `getTransaction` answer, which carries the latest ledger of its node        | a ledger below the one asked for    |
| `Expired` on Solana                    | a `getSignatureStatuses` answer, which carries the slot of its node           | a slot below the one asked for      |
| an attempt left its block              | the block at that height, or an answer that carries the head of its node      | no block, or a head below the block |

**`SequenceTaken` on EVM and Starknet.** The nonce of the account at the last confirmed block is above the nonce of
the attempts, and no attempt is read in a block. `observe` then looks for the transaction that used the nonce:

1. [`Submission.sequenceBlock`][submission] finds the block where the nonce of the account passed the one of the
   attempts, with `eth_getTransactionCount` or `starknet_getNonce` at block numbers below the confirmed block.
2. That block is read with its transactions (`eth_getBlockByNumber`, `starknet_getBlockWithReceipts`).
3. The transaction of the account at that nonce is looked up in it. An attempt is the observation: `Confirmed` or
   `Failed`. Any other transaction is `SequenceTaken`, with its hash as `usedBy`.

The block is the evidence, whichever node answered it: no read of the search is trusted for more than the block to
read. A read that no endpoint answers, a block without such a transaction and a search that spent its reads conclude
nothing, and `observe` answers what the statuses give until its next read.

| read of `observe`                                         | requests on EVM              | requests on Starknet        |
| --------------------------------------------------------- | ---------------------------- | --------------------------- |
| the nonce is unused, or an attempt is read in a block     | 2, and 2 for each attempt    | 1 to 3 for each attempt, and 2 while none is in a block |
| the nonce is used, and no attempt is read in a block      | at most 66 more              | at most 65 more             |
| after `Included`, when no attempt is read in a block      | 1 more                       | 1 more                      |

The 66 are 64 reads of the nonce, the block, and the receipt of an attempt found in it. The search takes 1 read of the
nonce when the confirmed block itself used it, and about 2 for each power of two of the distance to the block that did.

Two cases conclude nothing for as long as they last:

- The nonce was used before the state history of every endpoint: 128 blocks on a go-ethereum full node, which answers
  `missing trie node` below them. The submission stays observed until an endpoint that has that history is configured.
- On EVM, the nonce was used without a transaction of the account: by an EIP-7702 authorization the account signed,
  or by a contract its delegated code creates. No block holds a transaction to name, and the execution is ended with
  `Workflow.interrupt`.

**`Reorganized`.** After an `Included` observation, `observe` answers that the attempt left its block only when a node
that reached that block shows it, and answers `Included` again otherwise. The workflow gives `observe` its last
observation for this, as `last`.

| chain    | evidence that the attempt left its block                                                          |
| -------- | ------------------------------------------------------------------------------------------------- |
| EVM      | `eth_getBlockByNumber` answers a block at that height that does not hold the attempt              |
| Starknet | `starknet_getBlockWithTxHashes` answers a block at that height that does not hold the attempt     |
| Solana   | `getSignatureStatuses` answers no status from a node whose slot reached the slot of the attempt   |
| Stellar  | `getTransaction` answers `NOT_FOUND` from a node that holds the ledger of the attempt             |

A chain that became shorter than the block of the attempt answers no block at that height. `Reorganized` is then told
once the chain has a block at that height again.

**What an endpoint must give.** Every node behind one URL serves the same network, and answers a block or a state it
does not have with an error or with `null`, never with the block or the state of another height. The
[finality](#confirmations-and-finality) of the network holds for each of them: a block at or below the last confirmed
one is the same on every node. A URL whose nodes break one of these rules is outside what the library tolerates.

**Known limit.** On Solana, `Expired` also needs the ledger of the answering node to hold the window of the
transaction, which is read in a request of its own. A URL that answers the status from a node whose ledger starts
after the transaction, and the start of the ledger from another node, gives `Expired` for a transaction that landed:
see the header of
[`SolanaRelayer`](https://github.com/spiko-tech/effect-blockchain/blob/main/packages/solana/src/SolanaRelayer.ts).
Give `SolanaRpc` endpoints whose nodes keep the same ledger history.

## Transaction workflow

[`TransactionWorkflow.make`][transaction-workflow] of `@effect-blockchain/workflow` runs a [Submission](#submission) as
one durable execution of `effect/workflow`: each step is an activity whose result the engine stores, so an execution
stopped at any point resumes from its journal and signs nothing twice. One execution exists per business `key`, which
is the idempotency key of the workflow. The design and what was measured on the engine are in
[ADR 0001](./adr/0001-transaction-workflow.md).

| activity                        | what it does                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------- |
| `prepare`                       | calls `prepare`, before any sequence is taken                                       |
| `sequence`                      | allocates the sequence of the lane with the `Sequencer`                             |
| `sign/n`                        | signs attempt `n`, records it, and stores its signed bytes and its hash             |
| `cancel-check/c`                | reads the `cancel` signal before an attempt is sent while none is in flight         |
| `broadcast/n`                   | sends attempt `n` for the first time                                                |
| `observe/t`                     | polls `observe` over every attempt until the observation changes or a timer is due  |
| `rebroadcast/r`                 | sends the last attempt again after `rebroadcastAfter` of `NotFound`                 |
| `replace/r`                     | calls `replace` after `replaceAfter` without inclusion, or on a `bump` signal, and records what it signed |
| `fill/f`, `broadcast-fill`      | signs, records and sends the `fill` transaction of a cancelled submission           |
| `abandon`, `release`            | gives the sequence back unused, or ends its allocation                              |
| `hook:<Event>/i`                | delivers the `i`-th event of that tag to the `TransactionHooks`                     |
| `completed`                     | records the completion time for `Retention`, when its layer is provided             |

A name is used for one step only, since the engine reads a result back by name. `observe/t` is raced against the
signals, and the winner is stored, so a replay does not race again. The first winner stored is the one that stays,
and the execution reads it back and continues with it, whatever its own race gave. The body reads the time only from
the results of its activities.

`sign/n`, `replace/r` and `fill/f` record the transaction they signed with `Sequencer.record` before they answer,
under the execution id and the position of the transaction among those signed for the execution, from 1. The first
transaction recorded for a position is the only one: a step that runs a second time, in the runner that takes over
from a killed one or in two runners alive at once, answers the recorded transaction, whatever its signer gives. The
step passes the attempts it holds for the earlier positions, and signs nothing more for the execution when one of
them is not the recorded one (`AttemptsDiverged`, a defect of the activity). [Stale runners](#stale-runners) tells
what this guarantees.

After each observation the execution decides. A final observation ends it. `Expired` signs again with the expired
attempts as `previous`, or ends with `Abandoned` at `maxAttempts`. `FeeCapReached` and `maxAttempts` emit `Stuck`: the
attempts are no longer replaced and stay observed, because one of them can still land. An attempt that leaves its
block emits `Reorganized` and is observed again: `observe` receives the last observation, and answers that an attempt
left its block only on the evidence [Load-balanced providers](#load-balanced-providers) lists.

The `Sequencer` allocates what the lane asks for, once per `key`: calling `allocate` again answers the same sequence.
The workflow passes its execution id as the `key`, so two workflows that share a business key share no allocation.
`release` ends an allocation, and `abandon` gives back a sequence no transaction can use any more, answering `false`
when later sequences of a `Counter` lane are allocated, so that the caller fills the gap.

`Sequencer.layerMemory` is for tests and for one process. `Sequencer.layerSql` keeps one row per allocation in
`<prefix>_allocations` and one row per signed transaction in `<prefix>_attempts` on PostgreSQL, through the
`SqlClient` of the application, and creates its tables when it is built (`Migrations` runs them from a deploy step
instead). Its rules hold across processes:

| lane      | how one allocation at a time is enforced                                                              |
| --------- | ----------------------------------------------------------------------------------------------------- |
| `Counter` | a transaction takes `pg_advisory_xact_lock` on the lane, reads the highest sequence and inserts the row |
| `Lease`   | a partial unique index allows one `Held` row per lane, and the holder inserts its row to take the lane  |

`record` takes no lock and opens no transaction. It reads the rows of the key, and when the earlier attempts of the
caller are the stored ones it inserts each missing row with `ON CONFLICT DO NOTHING` and reads again. The primary key
of `<prefix>_attempts` is the key and the position, so a position holds the row inserted first whatever the callers
do, and a process that stops running inside `record` blocks no other one. A signed attempt costs two statements, three
when another runner records the same position at the same time, and a poll of `observe` costs none.

`floor` is read outside any transaction, so a node that stalls holds no lock and no connection. A `Counter` allocation
reads it before taking the lock: the sequence is the highest of `floor` and of the last row plus 1, so a stale `floor`
cannot give a sequence twice. A `Lease` holder reads it after taking the lane, since its `floor` is the sequence the
previous holder consumed. A process that waits for a `Lease` lane reads the table every `pollInterval`, 1 second by
default, and at once when the same process frees the lane. A unique index on the sequences of a `Counter` lane backs
the lock. `Sequencer.prune` deletes the ended allocations older than a time, except the released one with the highest
sequence of each `Counter` lane, so the next sequence of a lane never decreases. That row is kept under a key of the
lane: every key that ended before that time can allocate again.

Two signals reach an execution from outside, with a token derived from the business `key`. They are stored, so they
can be sent before the execution reads them.

| signal    | sent by                       | effect                                                                    |
| --------- | ----------------------------- | ------------------------------------------------------------------------- |
| `cancel`  | `TransactionWorkflow.cancel`  | stops the submission: see below                                           |
| `bump/n`  | `TransactionWorkflow.bump`    | replaces attempt `n` now, when it is the current one                      |

Before any broadcast, `cancel` ends the execution with `Cancelled` after `abandon`, or after a `fill` transaction when
`abandon` answers `false`. A `prepare`, a `sequence` or a `sign` that keeps failing reads the signal before each retry,
so the cancel is honoured at most one delay of the `retry` schedule later, 30 seconds by default, and a wait for a
`Lease` lane ends at once. After a broadcast an attempt can still land: the execution stops replacing and sending its
attempts, sends the `fill` transaction on a `Counter` lane whose chain has `fill`, keeps observing, and ends with the
outcome of what landed first, which can be the original attempt. On a `Counter` lane where no `fill` transaction can be
signed (the chain has no `fill`, the fee cap is reached, or `fill` failed for good), only an attempt can use the
sequence, which holds the later ones of the account back: the last attempt is then still sent again after
`rebroadcastAfter` of `NotFound`, so that a node that dropped it does not leave the execution observing for ever.
`Workflow.interrupt` is an operator kill switch: it runs none of this and leaves the sequence allocated, as
`Sequencer.allocations` then shows.

The execution succeeds with an outcome. A failure of the execution is a defect or a bad deploy: the workflow carries
`Workflow.SuspendOnFailure`, and `workflow.resume` runs the failed activity again. On `ClusterWorkflowEngine` this
holds for an activity that fails outside a retry, as `observe` does. A hook whose `hookRetry` schedule ends has its
last failure in the journal, and `workflow.resume` reads it back: keep the default schedule, which never ends.

| outcome         | meaning                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------- |
| `Confirmed`     | the attempt `hash` succeeded in `block`                                                     |
| `Failed`        | the attempt `hash` failed in `block` for `reason`                                           |
| `SequenceTaken` | a transaction that is none of the attempts used the sequence                                |
| `Rejected`      | `prepare` failed with `error`: nothing was signed and no sequence was taken                 |
| `Cancelled`     | `cancel` or a hook's refusal stopped the submission, and no attempt landed                  |
| `Abandoned`     | every attempt expired at `maxAttempts`, or a step failed with a final error                 |

`Cancelled` and `Abandoned` hold what became of the sequence: `None`, `Released`, `Filled`, `Taken` or `Gap`. A `Gap`
is a sequence of a `Counter` lane that stays unused while later ones are allocated: the chain has no `fill`, or `fill`
or the broadcast of its transaction kept failing once no attempt could land. The caller fills it.

A chain step retries its error on the `retry` schedule inside its activity, until `isFinal` accepts the error or the
schedule ends. `prepare`, `sequence` and `sign` wait through an outage of any length, unless a `cancel` is sent. By
default every error of `prepare` is final, and no other is. `broadcast`, `replace` and `fill` are
retried twice only, so that a node that keeps failing holds neither the observation nor a `cancel`. The attempt of a
failed `broadcast` is then observed, and sent again every `rebroadcastAfter` until a broadcast succeeds, which is when
`Broadcast` or `Replaced` is emitted.

| step                 | when its last error is reached                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `prepare`            | the execution ends with `Rejected`                                                             |
| `sequence`, `sign`   | the execution ends with `Abandoned`, after `abandon`                                           |
| `broadcast`          | `Abandoned` when `isFinal` accepts it and no attempt is in flight, else the attempt is observed |
| `replace`            | nothing is signed, the attempts stay observed, and `replace` is called again `replaceAfter` later |
| `fill`               | nothing is signed: see below                                                                   |
| `observe`            | the activity fails and the execution suspends until `workflow.resume`                          |

While an attempt can still land, a `fill` that failed is called again every `rebroadcastAfter`, unless `isFinal`
accepts its error or it failed with `FeeCapReached`, and the attempts stay observed: the execution ends with what
lands first. Once no attempt can land, a `fill` that fails, or a `fill` transaction whose broadcast failed 3 times in
a row and that the node still does not know afterwards, ends the execution with the sequence as a `Gap`.

Each chain adapter exports the `isFinal` of its errors for the `isFinal` option, typed with `Submission.Step`:

| chain    | `isFinal`                    | final errors                                                                         |
| -------- | ---------------------------- | ------------------------------------------------------------------------------------ |
| EVM      | `EvmSubmission.isFinal`      | `prepare`: `EvmSimulationError`, whatever its reason. `broadcast`: `InvalidTransaction` |
| Starknet | `StarknetSubmission.isFinal` | `prepare`: `StarknetSimulationError`. `broadcast`: `ValidationFailure`, `CLASS_HASH_NOT_FOUND` (code 28). Any step: `StarknetDeployAccountError` |
| Solana   | `SolanaSubmission.isFinal`   | `prepare`: `SolanaSimulationError`, `SolanaSignerError`. `sign`: `SolanaAttemptNotExpired` of a finalized attempt |
| Stellar  | `StellarSubmission.isFinal`  | `prepare`: `StellarSimulationError`, `StellarSignerError`. `sequence`: `StellarSignerError`. `sign`: `StellarSimulationError`. `broadcast`: `Refused` with `txMalformed` or `txMissingOperation`, or with `txFailed` and the code of an operation the envelope alone decides |

No other error is final: any other refused broadcast does not prove that no node holds the transaction, so its
attempt stays observed. [EVM clients](#evm-clients) lists what each refusal of an EVM node means.

On Stellar, a validator checks each operation when it receives a transaction and answers `txFailed` with the code of
the first operation it refuses. A code is final when every check that gives it reads the envelope alone, as
`createAccountMalformed` or `paymentMalformed`: every validator then refuses the same bytes at every ledger. A code
that reads the ledger, the protocol version or the Soroban settings of the network is not final, as `opBadAuth`,
`opNoAccount`, `opNotSupported`, `setOptionsUnknownFlag` or `invokeHostFunctionMalformed`: a later ledger or an
upgrade lets a validator take the same envelope. `StellarSubmission.isFinal` lists each code with the lines of
[stellar-core v30.0.0](https://github.com/stellar/stellar-core/tree/v30.0.0/src/transactions) that give it.

A validator refuses a fee bump for its fee source with a code of the envelope: `txInsufficientBalance`, read as
`InsufficientFunds`, `txNoAccount` or `txBadAuth`. None is final, as a ledger funds the fee source, creates it or
changes its signers, and the workflow sends the attempt again every `rebroadcastAfter`. The refusal of the
transaction a fee bump wraps comes as `txFeeBumpInnerFailed`: `Refused` then carries the code of that transaction
with `inner: true`, and is final as that code is.

`TransactionHooks` receives one event per step, each as an activity delivered at least once with a stable
`idempotencyKey`. A hook that fails or dies is delivered again on the `hookRetry` schedule and the step it guards waits: the
`Signed` event of an attempt is awaited before its broadcast. A handler answers `"Refuse"` to report a business
refusal, which cancels the submission on `Prepared` and on `Signed`. `TransactionHooks.layerTransactional` sets
`ClusterSchema.WithTransaction`, which makes a hook exactly-once in its effect on the database only on
`ClusterWorkflowEngine` with `SqlMessageStorage`, when the hook writes through the same `SqlClient`. The final event
(`TransactionHooks.isFinal`) is where an application records the outcome: the engine deduplicates a business `key`
only as long as it keeps the journal of the execution.

The events of one execution arrive in order. On a `Lease` lane the lease is released before the final event is
emitted, so the `Signed` event of the next execution of the account can arrive before the final event of the previous
one.

The engine keeps the journal of an execution for ever, and its `MessageRetention` also deletes the journal of
suspended executions, which then sign again. [`Retention.layer`][retention] deletes the journal of the executions that
completed longer ago than `after`. The `completed` activity writes one row per execution in `<prefix>_executions`,
and a cluster `Singleton` reads the rows older than `after` every `interval`. It first calls `Sequencer.prune` for
that time. Then, when the engine answers that an execution is complete, it deletes the row, the recorded
transactions (`Sequencer.forget`) and the journal with `MessageStorage.clearAddress` in one transaction. A suspended,
running or interrupted execution keeps its journal.

- A runner that stopped running inside a signing step for longer than the life of its execution plus `after`, and
  runs again, records its transaction after the rows are deleted: a new execution of the same `key` would then
  continue with that transaction. `after` is therefore longer than any time a process can stay stopped.
- After `after`, a second `execute` with the same business `key` starts a new execution, which signs a new
  transaction. It has the execution id of the deleted one, and its events carry the same `idempotencyKey` values.
- A runner keeps an execution in memory for 10 to 20 seconds after the answer to its last message (effect 4.2.0,
  `entityMaxIdleTime` in `cluster/ClusterWorkflowEngine.ts`), and an execution started again from that memory would
  read results of the deleted one. The job therefore deletes a journal only once the last message of its execution
  was answered more than 1 minute ago. A signal sent to a completed execution is such a message and postpones the
  deletion. An `execute` or a `poll` of a completed execution is answered from the storage and postpones nothing.
  The time of an answer is the clock of the runner that wrote it: the clocks of the runners must agree within 40
  seconds.

The production wiring (the engine and its storage, `Sequencer.layerSql`, `Retention.layer` and a transactional hook
on one `SqlClient`) is the example of the [`Retention`][retention] module. It was run on PostgreSQL 17 and 15 with one
runner (`SingleRunner`) stopped as SIGTERM stops it, and with two runner processes (`NodeClusterSocket` of
`@effect/platform-node` 4.2.0, SQL runner storage) of which one is stopped by `kill -9`: while it signs, around the
`Signed` hook, during `broadcast` and `replace`, while it observes, while it waits for a `Lease` lane or for a durable
clock, and between the claim of a `Lease` lane and its `floor`. In each case the other runner, or a runner started
afterwards, ends the execution, and these hold:

- an attempt reaches the node only after its `Signed` hook is committed;
- a business key signs one transaction, and a second one only as a replacement or after an observed expiry. When a
  runner is killed between `sign` and the end of its activity, the next runner signs the same payload again and
  continues with the transaction recorded first: a signature that was not recorded never left its process;
- no sequence is given to two submissions;
- a transactional hook writes its row once per event.

### Several runners

The runners of an application are the members of one cluster: each process builds `ClusterWorkflowEngine` over
`NodeClusterSocket.layer({ storage: "sql" })` on the same PostgreSQL database, with its own `runnerAddress` in
`shardingConfig`, the host and the port the other runners reach it at. In Kubernetes that is the IP of the pod. A
process that only calls `execute`, `cancel` and `bump` passes `clientOnly: true`: it is assigned no shard, runs no
execution, and what it sends is stored in PostgreSQL whether a runner is alive or not. The example is the one of
[`TransactionWorkflow.cancel`][transaction-workflow].

An execution belongs to a shard, and each shard to one runner, which holds its PostgreSQL advisory lock. The shards
are assigned again each time a runner joins or leaves, and an execution in flight then continues on its new runner
from its journal. This was run with 2 to 5 runner processes on one host, on a `Counter` lane (Anvil 1.9.0,
go-ethereum) and on a `Lease` lane (Stellar quickstart), with executions on one account and on two that wait for a
block, are bumped, are cancelled and are submitted during each move: a rolling deployment where each runner leaves on
SIGTERM, the same with `kill -9`, a runner that joins and leaves between two others, every runner killed at once and
as many started together, a runner that dies 4 times next to healthy ones, and random sequences of these moves. Each
time every execution ends and the four points above hold.

The time an execution spends without a runner depends on how its runner left. It was measured with the defaults of
`ShardingConfig` (effect 4.2.0) and with 3 and 4 runners:

| its runner                       | time without a runner                                     | set by                                 |
| -------------------------------- | --------------------------------------------------------- | -------------------------------------- |
| receives SIGTERM                 | 15 to 18 seconds while it observes a transaction, else 1 to 5 | `entityTerminationTimeout`, 15 seconds |
| stays alive while a runner joins | about 1 second, 2 at most                                 | `refreshAssignmentsInterval`, 3 seconds |
| is killed                        | 4 seconds as a median, up to 38                           | `shardLockExpiration`, 35 seconds      |

The executions of a killed runner neither observe nor replace during that time, and a `cancel` or a `bump` waits.
Most of them resume within 5 seconds, because the PostgreSQL session of the dead process closes with it and releases
its shard locks, and the others wait for `shardLockExpiration`. A runner that gives a shard to one that joins runs
its executions until `entityTerminationTimeout` at most, and the time above starts when it stops.

A runner ends on SIGTERM when its layer is interrupted, which `NodeRuntime.runMain(Layer.launch(layer))` does. It
waits up to `entityTerminationTimeout` for the executions it runs, interrupts the ones that are left, releases its
shards and exits. An execution that observes a transaction until it lands does not end by itself, so the stop lasts
the whole time, 15 to 16 seconds with the defaults. A rolling deployment therefore sets the termination grace period
of a pod above `entityTerminationTimeout` plus the time of the other finalizers of the application: a pod killed at
the end of its grace period is a killed runner. An activity interrupted by the stop runs again on the next runner, as
after a kill.

More than 5 runners, runners on several hosts, a network partition between a live runner and PostgreSQL, and other
SQL dialects were not run.

### Stale runners

A runner that stops running for longer than `shardLockExpiration` without dying, as a process that receives SIGSTOP
or a virtual machine that is paused, loses its executions to another runner, and then runs again next to it with the
state it held in memory. Whatever that runner does:

- an execution signs at most one transaction per attempt number;
- every runner that continues the execution continues from the same attempts;
- nothing that can move money happens on the decision of a runner that no longer holds the execution, except a
  broadcast of bytes that are already recorded, which a node takes once.

Three mechanisms give this, the first one in effect 4.2.0 and the two others in the workflow:

| what two runners can both do            | what keeps one result                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| run one activity                        | the engine stores one reply per activity, and stores it only for a runner that still holds the shard lock (`cluster/internal/entityManager.ts`, `isShardOwned`). The other runner reads the stored reply |
| decide one race of `observe` and signals | the engine stores the first winner and gives each runner its own (`recordHeld` in `workflow/DurableDeferred.ts`). The workflow reads the stored winner back and continues with it |
| sign one attempt                        | `Sequencer.record` stores the first transaction of a position, whatever the engine stored |

In 0.2.0 the second line was missing: a runner that ran again continued with its own winner, and stored the next
races under the names of a history no other runner had. A later replay then read one `bump` at two races, and signed
two replacements on an EVM chain, the second with its own `Signed` and `Replaced` events.

These stay open:

- The engine checks the shard lock, then stores the reply: a runner that stops between the two still stores the
  reply of its activity when it runs again. That reply is the result of one activity run from the recorded attempts,
  so the three properties hold. The stored reply of a hook is then the one of the stale runner.
- A hook is delivered at least once: both runners can run the handler of one event, with the same `idempotencyKey`
  and the same content. `TransactionHooks.layerTransactional` commits one of the two.
- An execution can wait for 10 minutes after the paused runner runs again. That runner reads the message storage
  with the shards it held before the pause until its next lock refresh, at most `shardLockRefreshInterval` later
  (`cluster/Sharding.ts` of effect 4.2.0, lines 885 to 897). It claims a request that the runner holding the
  execution just stored, skips it once it knows that the shard is no longer its own, and keeps the claim.
  `SqlMessageStorage` delivers a claimed message again 10 minutes later (`cluster/SqlMessageStorage.ts`, line 443),
  and a `cancel` or a `bump` sent meanwhile waits with the execution. Nothing is signed twice. It was seen in 2 of 180 stories on a busy
  machine, and 0.2.0 has it too. The statement below ends the wait at once: every runner then reads the messages of
  the execution again, and the one that holds its shard runs them.

  ```sql
  UPDATE cluster_messages SET last_read = NULL WHERE entity_id = '<execution id>' AND processed = FALSE
  ```
- A runner of 0.2.0 next to runners of 0.3.0 still continues with its own winner: the properties hold once every
  runner runs 0.3.0.

`shardLockExpiration` is how long the executions of a paused or killed runner wait for another runner. It no longer
has to stay above the longest pause of a runner.

The sessions of a runner on PostgreSQL need `idle_in_transaction_session_timeout`, set below `shardLockExpiration`
minus `shardLockRefreshInterval`: 20 seconds fits the defaults of 35 and 10 seconds. A runner that stops running
inside a transaction keeps the row locks of that transaction. The engine stores a reply in a transaction that locks
a row of `cluster_messages` (`saveReply` in `cluster/SqlMessageStorage.ts`, lines 485 and 785). The runner that takes
the shards releases the claims of the paused one with a statement that waits for that row, gives up after
`shardLockRefreshInterval` and ignores the failure (`resetShards`, `cluster/Sharding.ts`, lines 663 to 666). The
executions of the paused runner then wait for the same 10 minutes, for as long as the pause lasts. With the timeout
PostgreSQL ends the session before the shard locks expire, and the other runner takes the executions after
`shardLockExpiration`. The timeout also bounds the lock of a `Counter` lane. PostgreSQL ends the session of a hook of
`TransactionHooks.layerTransactional` that leaves its transaction idle for longer than the timeout between two
statements: keep the work between two statements of a hook below it. `PgClient.layer` of `@effect/sql-pg` takes the
setting as `startupParameters: { idle_in_transaction_session_timeout: "20000" }`, in milliseconds.

[retention]: https://github.com/spiko-tech/effect-blockchain/blob/main/packages/workflow/src/Retention.ts

[transaction-workflow]: https://github.com/spiko-tech/effect-blockchain/blob/main/packages/workflow/src/TransactionWorkflow.ts

## Signers

A `<Chain>Signer` receives the whole transaction and returns its signature. `fromPrivateKey` signs with a key held in
memory. `fromHashSigner` adapts a key held elsewhere (a custody API, an HSM) that only signs a hash: the adapter
computes the hash from the transaction, so the caller never chooses the hash that gets signed, and it checks the
returned signature against the signer's address where the chain allows it. Solana signs the message bytes without
hashing them, so its adapter is `fromMessageSigner`.

An application declares one `Context.Service` per account, with the `<Chain>Signer` shape, and yields the signer from
its context. `layerConfig(service, options)` provides that service with `fromPrivateKey`, reading the options from
`Config`, such as `{ key: Config.Redacted("TREASURY_PRIVATE_KEY") }`. A custody adapter is provided under the same
service with `Layer.succeed(service, signer)`, so moving an account from an in-memory key to a custody API, in tests or
in production, changes only the layer that provides it.

Errors never contain a private key.

## Metrics

Every layer records its metrics with `effect/Metric`, free when nobody reads them. Their attributes hold the `name` of
the network and of the endpoint, never a URL, an address or a hash.

| metric                                       | type    | attributes                                 | recorded by                              |
| -------------------------------------------- | ------- | ------------------------------------------ | ---------------------------------------- |
| `effect_blockchain_rpc_requests_total`       | counter | `network`, `endpoint`, `method`, `outcome` | each request to an endpoint              |
| `effect_blockchain_rpc_request_duration`     | timer   | `network`, `endpoint`, `method`, `outcome` | each request to an endpoint              |
| `effect_blockchain_rpc_fallbacks_total`      | counter | `network`, `endpoint`, `method`, `outcome` | each move to the next endpoint           |
| `effect_blockchain_relayer_signs_total`      | counter | `network`, `outcome`                       | `sign`, `signDeployAccount`, `feeBump`   |
| `effect_blockchain_relayer_broadcasts_total` | counter | `network`, `outcome`                       | `broadcast`                              |
| `effect_blockchain_indexer_confirmed_block`  | gauge   | `network`                                  | `lastConfirmedBlock`, streams included   |

`outcome` is `success` or the tag of the error's `reason`, as `Unavailable`, `InvalidNonce` or `SimulationFailed`, and
the tag of an error without a reason, as `EvmSignerError`. A broadcast the node already holds is a `success`. A call
interrupted or ended by a defect is not counted.

The lag of an indexer is `effect_blockchain_indexer_confirmed_block` minus the block the application has indexed up
to, which only the application knows. The RPC metrics are in
[`JsonRpc`](https://github.com/spiko-tech/effect-blockchain/blob/main/packages/core/src/JsonRpc.ts), the relayer and
indexer ones in
[`Confirmations`](https://github.com/spiko-tech/effect-blockchain/blob/main/packages/core/src/Confirmations.ts).
