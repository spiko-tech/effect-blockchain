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
  const payload = { calls: [{ contractAddress: token, entrypoint: "transfer", calldata: [to, "0x1", "0x0"] }] } as const
  // These layers keep their state in one process and recover nothing after a restart. Production replaces the
  // engine with `ClusterWorkflowEngine.layer` over SQL storage, and the sequencer with a durable one that every
  // runner shares: a nonce allocated twice sends two competing transactions.
  const TransfersLive = transfers.layer.pipe(
    Layer.provideMerge(WorkflowEngine.layerMemory),
    Layer.provide([Sequencer.layerMemory, TransactionHooks.layerNoop])
  )
  // succeeds with the outcome once the transaction is final
  return yield* transfers.workflow.execute({ key: "payment-42", payload }).pipe(Effect.provide(TransfersLive))
})

const RpcLive = StarknetRpc.layerConfig({
  network: Config.succeed("Starknet"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("STARKNET_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(StarknetRelayer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

### Deploying an account

`StarknetSubmission.makeDeployAccount({ network, signer })` builds the `Submission` of the `DEPLOY_ACCOUNT` of the account at `signer.address`, for the same workflow. Its payload is `{ classHash, salt, constructorCalldata }`, and its lane is the one `make` gives for that account: with one sequencer, the deployment takes the nonce 0 and the first transactions of the account take the next ones.
`prepare` rejects a payload that deploys at another address than the signer's and an account that is already deployed, and estimates the deployment: OpenZeppelin and Argent accounts (0.4.0, 0.5.0) are estimated, the base class of a Braavos account is not. The address must hold STRK for the fee: a broadcast refused for the balance is sent again after `rebroadcastAfter`. An account that another transaction deploys ends the execution with `SequenceTaken`.

```ts
import * as Submission from "@effect-blockchain/core/Submission"
import type { StarknetSigner } from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as Effect from "effect/Effect"

// the signer of the account to deploy, its class and its public key
declare const signer: StarknetSigner
declare const classHash: string
declare const publicKey: string

const program = Effect.gen(function*() {
  const deployments = TransactionWorkflow.make({
    name: "StarknetDeployments",
    submission: StarknetSubmission.makeDeployAccount({ network: "Starknet", signer }),
    policy: yield* Submission.makePolicy(),
    isFinal: StarknetSubmission.isFinal
  })
  // an Argent account owned by one Stark key, without a guardian, deployed with its public key as salt
  const payload = { classHash, salt: publicKey, constructorCalldata: ["0x0", publicKey, "0x1"] }
  // `Confirmed` once the account is deployed: provide the layers as in the module's example
  return yield* deployments.workflow.execute({ key: "deploy-wallet-42", payload })
})
```

Endpoint fallback, the error reasons, the transaction statuses and confirmations are described in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md).

## Local suites

`test/StarknetSubmission.stories.test.ts` runs the behaviour stories of `@effect-blockchain/workflow` (`packages/workflow/test/stories`) on three kinds of node. A story that a node cannot run is skipped with the reason its world declares.

| world                               | variables                                | what it is                                                                                                                                                                                                           |
| ----------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a model of the Starknet sequencer   | none                                     | `test/utils/sequencerModel.ts`, a JSON-RPC server in the process of the test. It keeps a mempool under the rules of the Apollo sequencer and words a refusal as Juno does. It runs no contract.                      |
| starknet-devnet 0.12.0, demand mode | `STARKNET_DEVNET_DEMAND_RPC_URL`         | A node that executes a transaction when it receives it, runs `__validate__` first, and closes a block on request. It holds no transaction in a pool, so the stories of replacement and of the nonce gap are skipped. |
| Madara 0.11.0-alpha.9               | `MADARA_RPC_URL`, `MADARA_ADMIN_RPC_URL` | A sequencer with a mempool: a transaction ahead of the nonce of its account waits as `RECEIVED`. It refuses every second transaction at a nonce it holds, so the stories of replacement are skipped.                 |

The rules of the model are read in the source of the sequencer and of Juno, at the defaults of the code: a nonce window of 200, a raise of 10% of both the tip and the L2 gas price to replace a transaction, a time to live of 60 seconds, and the error codes and messages. No local node reproduces them, and only the testnet suite below confirms them on a network. `test/StarknetSubmission.model.test.ts` checks `replace` and the reasons of `broadcast` against the model.

The worlds of starknet-devnet and Madara run once per account contract: OpenZeppelin, Argent 0.4.0, Argent 0.5.0 and Braavos 1.2.0. The classes are the ones the wallets deploy, read once on Starknet Sepolia and committed under `test/fixtures/accounts` (1.7 MB, gzip). `STARKNET_SEPOLIA_RPC_URL=<url> pnpm --filter @effect-blockchain/starknet fetch-account-classes` reads them again. `test/StarknetSubmission.fillers.devnet.test.ts` sends the filler of `fill` from each of them. `test/StarknetSubmission.deployAccount.stories.test.ts` runs the stories of `makeDeployAccount` (`test/utils/deploymentStories.ts`) on the model and, with the OpenZeppelin and the two Argent classes, on both nodes: each story starts from an address that has no contract.

```sh
image=starknetfoundation/starknet-devnet-rs:0.12.0-seed0
docker run --detach --publish 5050:5050 $image --state-archive-capacity full
docker run --detach --publish 5051:5050 $image --state-archive-capacity full --block-generation-on demand
docker run --detach --publish 9944:9944 --publish 9943:9943 ghcr.io/madara-alliance/madara:v0.11.0-alpha.9 \
  --name ci --devnet --base-path /tmp/madara --rpc-external --rpc-admin --rpc-admin-external \
  --chain-config-override chain_id=MADARA_LAB,block_time=600s
STARKNET_DEVNET_RPC_URL=http://127.0.0.1:5050 STARKNET_DEVNET_DEMAND_RPC_URL=http://127.0.0.1:5051 \
  MADARA_RPC_URL=http://127.0.0.1:9944 MADARA_ADMIN_RPC_URL=http://127.0.0.1:9943 \
  pnpm vitest run packages/starknet/test --no-file-parallelism
```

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
| fills a nonce with an INVOKE that runs no call, when the account contract takes one          | key     | The account validates the empty `INVOKE` of `fill`, which uses its nonce. With `braavos`, a node that validates first refuses it with `ValidationFailure` and the nonce stays free.                   |

The two replacement scenarios park an attempt one nonce ahead of the account, which the sequencer holds in its mempool. A node that holds no transaction ahead of the nonce, as starknet-devnet, skips them as not exercised.

What the local suites leave to this one:

- The two replacement scenarios stay necessary. The 10% rule, its rounding and the error a refused replacement gets are read in the source of the sequencer and reproduced by the model. Only a network confirms that production runs these values.
- The filler scenario stays necessary for a Braavos account. starknet-devnet answers `ValidationFailure` to its broadcast. Madara takes it and drops it when it builds a block. Only a network tells what the gateway of the sequencer answers.
- The nonce scenario stays necessary. No local node has an `l1_accepted` block, and it checks the endpoint of a provider.
- The confirmation scenario and the fee estimate of an empty call list are now covered locally for the four account classes. They remain as a check of a deployed account, whose class may differ from the committed ones, and of the provider.

## License

MIT
