# `@effect-blockchain/solana`

Solana blockchain toolkit for Effect: RPC methods with endpoint fallback, an indexer, a relayer, signers and a `Submission` adapter.

## Installation

```bash
pnpm add @effect-blockchain/solana effect @solana/kit
```

`@solana/kit` is a required peer dependency: every module uses it, including `SolanaRpc` and `SolanaIndexer`.

## Reading the chain

`SolanaRpc` exposes the RPC methods over an ordered list of endpoints, and `SolanaIndexer` reads confirmed blocks on top of it.

```ts
import * as SolanaIndexer from "@effect-blockchain/solana/SolanaIndexer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"

declare const filter: Omit<SolanaIndexer.SolanaIndexerFilter, "fromBlock" | "toBlock">
declare const cursor: bigint
declare const save: (slot: bigint) => Effect.Effect<void>

const program = Effect.gen(function*() {
  const rpc = yield* SolanaRpc.SolanaRpc
  const indexer = yield* SolanaIndexer.SolanaIndexer
  yield* Effect.log(`head: ${yield* rpc.getSlot({ commitment: "finalized" })}`)
  yield* indexer.streamTransactions({ filter, fromBlock: cursor + BigInt(1) }).pipe(
    Stream.runForEach((batch) => save(batch.toBlock))
  )
})

const RpcLive = SolanaRpc.layerConfig({
  network: Config.succeed("Solana"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("SOLANA_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(SolanaIndexer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

## Sending a transaction

`SolanaRelayer` signs a transaction, broadcasts it and follows it until it is final. `estimateFees` simulates the instructions from the fee payer's address, without a signature, and returns the compute unit limit and price that `sign` then takes instead of estimating them. `SolanaSigner.fromPrivateKey({ key })` builds a signer from a `Redacted` base58 secret key, and `SolanaSigner.fromMessageSigner` adapts a custody API that signs the message bytes.
`SolanaSigner.layerConfig(service, options)` provides a signer to the application, under a `Context.Service` it declares per account, with its key read from `Config`.

```ts
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import type { SolanaSigner } from "@effect-blockchain/solana/SolanaSigner"
import type { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import type * as Arr from "effect/Array"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"

declare const signer: SolanaSigner
declare const instructions: Arr.NonEmptyReadonlyArray<SolanaRelayer.SolanaInstruction>
declare const store: (hash: SolanaTransactionHash, lastValidBlockHeight: bigint) => Effect.Effect<void>

const program = Effect.gen(function*() {
  const relayer = yield* SolanaRelayer.SolanaRelayer
  const { hash, lastValidBlockHeight, signed } = yield* relayer.sign({ signer, instructions })
  yield* store(hash, lastValidBlockHeight)
  yield* relayer.broadcast({ signed })
  // `Expired` ends the wait when the transaction can no longer land, the timeout bounds the rest
  return yield* relayer.awaitConfirmation({ hash, lastValidBlockHeight }).pipe(Effect.timeout("5 minutes"))
})

const RpcLive = SolanaRpc.layerConfig({
  network: Config.succeed("Solana"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("SOLANA_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(SolanaRelayer.layer().pipe(Layer.provide(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

## Submitting a transaction in stored steps

`SolanaSubmission.make({ signer })` builds the `Submission` of one signing account over `SolanaRelayer`, for a caller that stores each step before the next. `TransactionWorkflow.make({ name, submission, policy, isFinal: SolanaSubmission.isFinal })` of `@effect-blockchain/workflow` runs it as a durable execution. A transaction has no sequence number, so an attempt is signed after another one only once every earlier attempt is proven `Expired`, on an endpoint whose ledger still holds their slots. `Policy.feeCap` is a compute unit price, in micro-lamports per compute unit.

```ts
import * as Submission from "@effect-blockchain/core/Submission"
import { SYSTEM_PROGRAM_ADDRESS } from "@effect-blockchain/solana/SolanaAddress"
import type { SolanaSigner } from "@effect-blockchain/solana/SolanaSigner"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import * as Effect from "effect/Effect"

declare const signer: SolanaSigner
declare const transfer: Uint8Array

const submission = SolanaSubmission.make({ signer })

// plain data: the application stores it, and a workflow journals it
const intent: SolanaSubmission.SolanaIntent = {
  instructions: [{
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [{ address: signer.address, signer: true, writable: true }],
    data: transfer
  }]
}

// needs a `SolanaRelayer`
const program = Effect.gen(function*() {
  // instructions that would fail stop here, before anything is signed
  const prepared = yield* submission.prepare(intent)
  const attempt = yield* submission.sign({ intent, prepared, sequence: undefined, previous: [] })
  // store `attempt` here, before the broadcast
  yield* submission.broadcast(attempt)
  const observation = yield* submission.observe({ intent, attempts: [attempt], sequence: undefined })
  return Submission.isFinal(observation)
})
```

Endpoint fallback, the error reasons, the transaction statuses and confirmations are described in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md).

## License

MIT
