# `@effect-blockchain/stellar`

Stellar blockchain toolkit for Effect: RPC methods with endpoint fallback, an indexer, a relayer and signers.

## Installation

```bash
pnpm add @effect-blockchain/stellar effect @stellar/stellar-sdk
```

`@stellar/stellar-sdk` is a required peer dependency: every module uses it, including `StellarRpc` and `StellarIndexer`.

## Reading the chain

`StellarRpc` exposes the RPC methods over an ordered list of endpoints, and `StellarIndexer` reads confirmed blocks on top of it.

```ts
import * as StellarIndexer from "@effect-blockchain/stellar/StellarIndexer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"

declare const filter: Omit<StellarIndexer.StellarIndexerFilter, "fromBlock" | "toBlock">
declare const cursor: bigint
declare const save: (ledger: bigint) => Effect.Effect<void>

const program = Effect.gen(function*() {
  const rpc = yield* StellarRpc.StellarRpc
  const indexer = yield* StellarIndexer.StellarIndexer
  yield* Effect.log(`head: ${(yield* rpc.getLatestLedger).sequence}`)
  yield* indexer.streamEvents({ filter, fromBlock: cursor + BigInt(1) }).pipe(
    Stream.runForEach((batch) => save(batch.toBlock))
  )
})

const RpcLive = StellarRpc.layerConfig({
  network: Config.succeed("Stellar"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STELLAR_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(StellarIndexer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

## Sending a transaction

`StellarRelayer` signs a transaction, broadcasts it and follows it until it is final. `StellarSigner.fromPrivateKey({ key })` builds a signer from a `Redacted` secret seed, and `StellarSigner.fromHashSigner` adapts a custody API that signs a hash.
`StellarSigner.layerConfig(service, options)` provides a signer to the application, under a `Context.Service` it declares per account, with its key read from `Config`.

```ts
import type { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import type { StellarSigner } from "@effect-blockchain/stellar/StellarSigner"
import type { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import { Asset, Operation } from "@stellar/stellar-sdk"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"

declare const signer: StellarSigner
declare const destination: StellarAccountAddress
declare const store: (hash: StellarTransactionHash, sequence: bigint, maxLedger: bigint) => Effect.Effect<void>

const program = Effect.gen(function*() {
  const relayer = yield* StellarRelayer.StellarRelayer
  const payment = StellarXdr.fromOperation(Operation.payment({ destination, asset: Asset.native(), amount: "1" }))
  const { hash, maxLedger, sequence, signed } = yield* relayer.sign({ signer, operations: [payment] })
  yield* store(hash, sequence, maxLedger)
  yield* relayer.broadcast({ signed })
  // `maxLedger` ends the wait with `Expired` when no ledger took the transaction, the timeout bounds the rest
  return yield* relayer.awaitConfirmation({ hash, maxLedger }).pipe(Effect.timeout("10 minutes"))
})

const RpcLive = StellarRpc.layerConfig({
  network: Config.succeed("Stellar"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STELLAR_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(StellarRelayer.layer().pipe(Layer.provide(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

## Submitting through a workflow

`StellarSubmission.make({ network, signer })` adapts one signing account to the `Submission` of `@effect-blockchain/core`, which the `TransactionWorkflow` of `@effect-blockchain/workflow` runs as one durable execution: it signs, stores each hash before its broadcast, replaces an attempt that stays out of the ledgers with a fee bump, and signs again at the same sequence number once an attempt expired. The submissions of one account run one at a time, on the `Lease` lane of the account whose sequence number is used: give each submission a `channel` account to send several at once. With `StellarSubmission.make({ network, signer, feePayer })`, the `feePayer` account signs and pays a fee bump around every attempt, the first one included: the account whose sequence number is used needs no XLM above its minimum balance, and one fee payer serves several submissions at once.

```ts
import * as Submission from "@effect-blockchain/core/Submission"
import type { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
import type * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import type * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import type { StellarSigner } from "@effect-blockchain/stellar/StellarSigner"
import * as StellarSubmission from "@effect-blockchain/stellar/StellarSubmission"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { Asset, Operation } from "@stellar/stellar-sdk"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"

declare const signer: StellarSigner
declare const destination: StellarAccountAddress
// `StellarRelayer.layer()` provided with `Layer.provideMerge` over `StellarRpc.layer(...)`
declare const ChainLive: Layer.Layer<StellarRelayer.StellarRelayer | StellarRpc.StellarRpc>

const program = Effect.gen(function*() {
  // a replacement pays at most 0.1 XLM in total
  const policy = yield* Submission.makePolicy({ feeCap: BigInt(1_000_000) })
  const payments = TransactionWorkflow.make({
    name: "StellarPayments",
    submission: StellarSubmission.make({ network: "Stellar", signer }),
    policy,
    isFinal: StellarSubmission.isFinal
  })
  const payment = StellarXdr.fromOperation(Operation.payment({ destination, asset: Asset.native(), amount: "1" }))
  // production replaces the engine with `ClusterWorkflowEngine.layer` over SQL storage
  const PaymentsLive = payments.layer.pipe(
    Layer.provideMerge(WorkflowEngine.layerMemory),
    Layer.provide([Sequencer.layerMemory, TransactionHooks.layerNoop, ChainLive])
  )
  // succeeds with the outcome once the transaction is final
  return yield* payments.workflow.execute({ key: "payment-42", payload: { operations: [payment] } }).pipe(
    Effect.provide(PaymentsLive)
  )
})
```

Endpoint fallback, the error reasons, the transaction statuses and confirmations are described in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md).

## License

MIT
