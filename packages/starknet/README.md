# `@effect-blockchain/starknet`

Starknet blockchain toolkit for Effect: RPC methods with endpoint fallback, an indexer, a relayer, signers and the `Submission` of a transaction workflow.

## Installation

```bash
pnpm add @effect-blockchain/starknet effect starknet
```

`starknet` is an optional peer dependency: only `StarknetRelayer`, `StarknetSigner` and `StarknetSubmission` need it. Without it, install `@effect-blockchain/starknet effect` and import the other modules by subpath (`@effect-blockchain/starknet/StarknetRpc`, `@effect-blockchain/starknet/StarknetIndexer`), since the package root re-exports the Relayer, the Signer and the Submission.

## Reading the chain

`StarknetRpc` exposes the RPC methods over an ordered list of endpoints, and `StarknetIndexer` reads confirmed blocks on top of it.

```ts
import * as StarknetIndexer from "@effect-blockchain/starknet/StarknetIndexer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"

declare const filter: Omit<StarknetIndexer.StarknetIndexerFilter, "fromBlock" | "toBlock">
declare const cursor: bigint
declare const save: (block: bigint) => Effect.Effect<void>

const program = Effect.gen(function*() {
  const rpc = yield* StarknetRpc.StarknetRpc
  const indexer = yield* StarknetIndexer.StarknetIndexer
  yield* Effect.log(`head: ${yield* rpc.blockNumber}`)
  yield* indexer.streamEvents({ filter, fromBlock: cursor + BigInt(1) }).pipe(
    Stream.runForEach((batch) => save(batch.toBlock))
  )
})

const RpcLive = StarknetRpc.layerConfig({
  network: Config.succeed("Starknet"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STARKNET_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(StarknetIndexer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

## Sending a transaction

`StarknetRelayer` signs a transaction, broadcasts it and follows it until it is final. `StarknetSigner.fromPrivateKey({ key, address })` builds a signer from a `Redacted` private key and the address of its account contract, and `StarknetSigner.fromHashSigner` adapts a custody API that signs a hash.
`StarknetSigner.layerConfig(service, options)` provides a signer to the application, under a `Context.Service` it declares per account, with its key read from `Config`.

```ts
import type { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import type { StarknetSigner } from "@effect-blockchain/starknet/StarknetSigner"
import type { StarknetTransactionHash } from "@effect-blockchain/starknet/StarknetTransactionHash"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"

declare const signer: StarknetSigner
declare const token: StarknetAddress
declare const to: StarknetAddress
declare const store: (hash: StarknetTransactionHash, nonce: bigint) => Effect.Effect<void>

const program = Effect.gen(function*() {
  const relayer = yield* StarknetRelayer.StarknetRelayer
  // an ERC-20 `transfer(recipient, amount)`, the amount being a u256 as two felts
  const calls = [{ contractAddress: token, entrypoint: "transfer", calldata: [to, "0x1", "0x0"] }] as const
  const { hash, nonce, signed } = yield* relayer.sign({ signer, calls })
  yield* store(hash, nonce)
  yield* relayer.broadcast({ signed })
  // `NotFound` keeps polling: the timeout bounds the wait
  return yield* relayer.awaitConfirmation({ hash }).pipe(Effect.timeout("10 minutes"))
})

const RpcLive = StarknetRpc.layerConfig({
  network: Config.succeed("Starknet"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STARKNET_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(StarknetRelayer.layer().pipe(Layer.provide(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

## Submitting through a workflow

`StarknetSubmission.make({ network, signer })` builds the [`Submission`](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission) of one account over `StarknetRelayer`, for the `TransactionWorkflow` of `@effect-blockchain/workflow`: it takes a nonce per submission, replaces an attempt that does not land with a higher `tip` and L2 gas price, and fills the nonce of a cancelled submission with an `INVOKE` that runs no call.
`StarknetSubmission.isFinal` tells the workflow which errors end a step, and `policy.feeCap` bounds the L2 gas `maxPricePerUnit` plus the `tip` of a replacement, in FRI.

```ts
import * as Submission from "@effect-blockchain/core/Submission"
import type { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import type { StarknetSigner } from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"

declare const signer: StarknetSigner
declare const token: StarknetAddress
declare const to: StarknetAddress

const program = Effect.gen(function*() {
  // a replacement offers at most 50 gwei (FRI) per unit of L2 gas, tip included
  const policy = yield* Submission.makePolicy({ feeCap: BigInt(50_000_000_000) })
  const transfers = TransactionWorkflow.make({
    name: "StarknetTransfers",
    submission: StarknetSubmission.make({ network: "Starknet", signer }),
    policy,
    isFinal: StarknetSubmission.isFinal
  })
  // an ERC-20 `transfer(recipient, amount)`, the amount being a u256 as two felts
  const intent = { calls: [{ contractAddress: token, entrypoint: "transfer", calldata: [to, "0x1", "0x0"] }] } as const
  // These layers keep their state in one process and recover nothing after a restart. Production replaces the
  // engine with `ClusterWorkflowEngine.layer` over SQL storage, and the sequencer with a durable one that every
  // runner shares: a nonce allocated twice sends two competing transactions.
  const TransfersLive = transfers.layer.pipe(
    Layer.provideMerge(WorkflowEngine.layerMemory),
    Layer.provide([Sequencer.layerMemory, TransactionHooks.layerNoop])
  )
  // succeeds with the outcome once the transaction is final
  return yield* transfers.workflow.execute({ key: "payment-42", intent }).pipe(Effect.provide(TransfersLive))
})

const RpcLive = StarknetRpc.layerConfig({
  network: Config.succeed("Starknet"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STARKNET_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(StarknetRelayer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

Endpoint fallback, the error reasons, the transaction statuses and confirmations are described in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md).

## Testnet suite

`test/StarknetSubmission.sepolia.test.ts` runs `StarknetSubmission` on Starknet Sepolia, where the sequencer has a mempool and the accounts are the contracts of the wallets. It is run by hand from the root of the repository, is skipped without its variables and is no CI job.

| variable                           | value                                                                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `STARKNET_SEPOLIA_RPC_URL`         | A Sepolia endpoint of the JSON-RPC spec v0.10. The suite is skipped without it.                                                                        |
| `STARKNET_SEPOLIA_ACCOUNT_ADDRESS` | A deployed account. Alone, it runs the scenarios that send nothing.                                                                                    |
| `STARKNET_SEPOLIA_PRIVATE_KEY`     | The Stark private key of that account, which must hold STRK for six transactions. It is read from the environment only and never printed.              |
| `STARKNET_SEPOLIA_ACCOUNT_TYPE`    | `openzeppelin`, `argent` or `braavos`: the account contract, for the expectations that depend on it. A Braavos account is expected to refuse a filler. |

```sh
STARKNET_SEPOLIA_RPC_URL=<url> STARKNET_SEPOLIA_ACCOUNT_ADDRESS=<address> STARKNET_SEPOLIA_PRIVATE_KEY=<key> \
  STARKNET_SEPOLIA_ACCOUNT_TYPE=argent \
  pnpm vitest run packages/starknet/test/StarknetSubmission.sepolia.test.ts --reporter=verbose
```

`--reporter=verbose` prints the report of each scenario, and the reason of a skipped one. Run it once per account type.

| scenario                                                                                     | needs   | what it proves                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| reads the nonce of an account at each block the adapter reads it at                          | the URL | The endpoint answers the nonce at `l1_accepted`, the confirmed block, `latest` and `pre_confirmed`, and an unknown hash is `NotFound`.                                                                |
| reports whether the account contract validates and runs an empty call list in a fee estimate | address | `__execute__` runs the empty call list of a filler, and whether `__validate__` takes it in a fee estimate. An OpenZeppelin account refuses the signature of an estimate, so only a sent filler tells. |
| confirms an invocation through the workflow                                                  | key     | `TransactionWorkflow` lands an `INVOKE` and reads `Confirmed`.                                                                                                                                        |
| replaces an attempt waiting in the mempool, and only the replacement lands                   | key     | The sequencer takes a replacement that raises the tip and the L2 gas price by exactly its minimum of 10%, and only the replacement lands.                                                             |
| is refused a replacement one FRI below the 10% rule, and the attempt in the mempool lands    | key     | A replacement one FRI short on either fee is refused with `InvalidNonce` or `ReplacementUnderpriced`, and the attempt it did not replace lands.                                                       |
| fills a nonce with an INVOKE that runs no call, when the account contract takes one          | key     | The account validates the empty `INVOKE` of `fill`, which uses its nonce. With `braavos`, the node refuses it with `ValidationFailure` and the nonce stays free.                                      |

The two replacement scenarios park an attempt one nonce ahead of the account, which the sequencer holds in its mempool. A node that holds no transaction ahead of the nonce, as starknet-devnet, skips them as not exercised.

## License

MIT
