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
const payload: SolanaSubmission.SolanaPayload = {
  instructions: [{
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [{ address: signer.address, signer: true, writable: true }],
    data: transfer
  }]
}

// needs a `SolanaRelayer`
const program = Effect.gen(function*() {
  // instructions that would fail stop here, before anything is signed
  const prepared = yield* submission.prepare(payload)
  const attempt = yield* submission.sign({ payload, prepared, sequence: undefined, previous: [] })
  // store `attempt` here, before the broadcast
  yield* submission.broadcast(attempt)
  const observation = yield* submission.observe({ payload, attempts: [attempt], sequence: undefined })
  return Submission.isFinal(observation)
})
```

Endpoint fallback, the error reasons, the transaction statuses and confirmations are described in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md).

## Testnet suite

`test/SolanaSubmission.devnet.test.ts` runs `SolanaSubmission` on Solana devnet, behind the endpoint of a provider. It is run by hand from the root of the repository, is skipped without its variables and is no CI job.

The CI runs the behaviour stories of the workflow on a local validator (`test/SolanaSubmission.*.stories.test.ts`): the real expiry of an attempt, a second node whose ledger starts after a transaction landed, and a second node behind the chain. The devnet suite adds what no local node tells: what the endpoint of a provider answers to the requests of the `Expired` proof, whether its ledger is deep enough for it, and how long the proof takes there.

| variable                   | value                                                                                                                                                                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SOLANA_DEVNET_RPC_URL`    | A devnet endpoint, such as `https://api.devnet.solana.com`. The suite is skipped without it.                                                                                                                                                 |
| `SOLANA_DEVNET_SECRET_KEY` | The base58 secret key (64 bytes) of an account holding at least 0.005 SOL on devnet, from <https://faucet.solana.com>. Without it the suite asks the endpoint for an airdrop, which the public endpoint refuses since its RPC faucet closed. |

```sh
SOLANA_DEVNET_RPC_URL=https://api.devnet.solana.com SOLANA_DEVNET_SECRET_KEY=<base58 secret key> \
  pnpm vitest run packages/solana/test/SolanaSubmission.devnet.test.ts --reporter=verbose
```

`--reporter=verbose` prints the report of each scenario, and the reason of a skipped one.

| scenario                                                                                   | funds | what it proves                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------ | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| confirms a transfer through the workflow                                                   | yes   | `TransactionWorkflow` lands a transfer and reads `Confirmed` from the endpoint.                                                                                                                       |
| signs again once the endpoint proves that an attempt never sent expired, and confirms      | yes   | An attempt that is signed and never sent is `Expired` once its window of 150 blocks closes, then the workflow signs again and exactly one transfer lands.                                             |
| proves the expiry of an attempt never sent through the steps of the adapter, without funds | no    | The same proof through `sign`, `observe` and `replace`: nothing is signed while the window is open, and the report gives how long the endpoint took to answer `Expired` after the window closed.      |
| reports what the endpoint answers to the requests of the Expired proof                     | no    | The answers to `getSlot`, `getSignatureStatuses`, `getFirstAvailableBlock` and `minimumLedgerSlot`, and whether the ledger is deep enough. Without that proof a submission stays `NotFound` for ever. |

## License

MIT
