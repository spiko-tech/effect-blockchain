# `@effect-blockchain/evm`

EVM blockchain toolkit for Effect: RPC methods with endpoint fallback, an indexer, a relayer, a submission adapter and signers.

## Installation

```bash
pnpm add @effect-blockchain/evm effect viem
```

`viem` is a required peer dependency: every module uses it, including `EvmRpc` and `EvmIndexer` through the address and hash schemas.

## Reading the chain

`EvmRpc` exposes the RPC methods over an ordered list of endpoints, and `EvmIndexer` reads confirmed blocks on top of it.

```ts
import * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"

declare const filter: Omit<EvmIndexer.EvmIndexerFilter, "fromBlock" | "toBlock">
declare const cursor: bigint
declare const save: (block: bigint) => Effect.Effect<void>

const program = Effect.gen(function*() {
  const rpc = yield* EvmRpc.EvmRpc
  const indexer = yield* EvmIndexer.EvmIndexer
  yield* Effect.log(`head: ${yield* rpc.blockNumber}`)
  yield* indexer.streamLogs({ filter, fromBlock: cursor + BigInt(1) }).pipe(
    Stream.runForEach((batch) => save(batch.toBlock))
  )
})

const RpcLive = EvmRpc.layerConfig({
  network: Config.succeed("Ethereum"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("ETHEREUM_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(EvmIndexer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

## Sending a transaction

`EvmRelayer` signs a transaction, broadcasts it and follows it until it is final. `estimateFees` returns the gas and fees of a call before a nonce is taken, and `sign` given them and a nonce sends no request. `EvmSigner.fromPrivateKey({ key })` builds a signer from a `Redacted` private key, and `EvmSigner.fromHashSigner` adapts a custody API that signs a hash.
`EvmSigner.layerConfig(service, options)` provides a signer to the application, under a `Context.Service` it declares per account, with its key read from `Config`.

```ts
import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import type { EvmSigner } from "@effect-blockchain/evm/EvmSigner"
import type { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"

declare const signer: EvmSigner
declare const to: EvmAddress
declare const store: (hash: EvmTransactionHash, nonce: bigint) => Effect.Effect<void>

const program = Effect.gen(function*() {
  const relayer = yield* EvmRelayer.EvmRelayer
  const { hash, nonce, signed } = yield* relayer.sign({ signer, to, value: BigInt(1) })
  yield* store(hash, nonce)
  yield* relayer.broadcast({ signed })
  // `NotFound` keeps polling: the timeout bounds the wait
  return yield* relayer.awaitConfirmation({ hash }).pipe(Effect.timeout("10 minutes"))
})

const RpcLive = EvmRpc.layerConfig({
  network: Config.succeed("Ethereum"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("ETHEREUM_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(EvmRelayer.layer().pipe(Layer.provide(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

## Submitting a transaction step by step

`EvmSubmission.make({ signer, network })` gives the `Submission` of one signing account: `prepare`, `sign`, `broadcast`, `observe`, `replace` and `fill` over `EvmRelayer`, each returning what a caller stores before the next step. `TransactionWorkflow.make` of `@effect-blockchain/workflow` runs it as a durable execution, with `EvmSubmission.isFinal` as its `isFinal` option.

```ts
import * as Submission from "@effect-blockchain/core/Submission"
import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import type { EvmSigner } from "@effect-blockchain/evm/EvmSigner"
import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"

declare const treasury: EvmSigner
declare const to: EvmAddress
declare const store: (attempt: EvmSubmission.EvmAttempt) => Effect.Effect<void>

// one value per signing account: every transaction of `treasury` on Ethereum shares its lane
const submission = EvmSubmission.make({ signer: treasury, network: "Ethereum" })

// `TransactionWorkflow.make({ name, submission, policy, isFinal: EvmSubmission.isFinal })` of
// `@effect-blockchain/workflow` runs these steps durably, with a sequencer that allocates the nonce
const program = Effect.gen(function*() {
  const payload: EvmSubmission.EvmPayload = { to, value: BigInt(1) }
  const prepared = yield* submission.prepare(payload)
  const sequence = yield* submission.lane(payload).floor
  const attempt = yield* submission.sign({ payload, prepared, sequence, previous: [] })
  yield* store(attempt)
  yield* submission.broadcast(attempt)
  const observation = yield* submission.observe({ payload, attempts: [attempt], sequence })
  return Submission.isFinal(observation) ? observation : undefined
})

const RpcLive = EvmRpc.layerConfig({
  network: Config.succeed("Ethereum"),
  endpoints: Config.all([Config.all({ name: Config.succeed("main"), url: Config.Redacted("ETHEREUM_RPC_URL") })])
})

const main = program.pipe(
  Effect.provide(EvmRelayer.layer().pipe(Layer.provideMerge(RpcLive), Layer.provide(FetchHttpClient.layer)))
)
```

A replacement keeps the nonce and the gas and raises both fees by the higher of the policy's `feeMultiplier` and 10%, and `feeCap` bounds `maxFeePerGas` in wei per gas. A failed transaction carries no revert reason, and nothing expires: an attempt stays valid until its nonce is used.

## Creating a contract

A payload without `to` creates a contract from the init code in `data`. `prepare` fails for init code that reverts, that the chain does not allow or that deploys no code, and for a payload with neither `to` nor `data`. Each attempt holds the address of the contract as `contractAddress`, which `EvmAddress.createdAddress({ sender, nonce })` computes, and a replacement keeps it. [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#contract-creation-on-evm) has the rules and what each client answers.

```ts
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import type * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"

const call: EvmSubmission.EvmPayload = {
  to: EvmAddress.make("0x70997970c51812dc3a010c7d01b50e0d17dc79c8"),
  value: BigInt(1)
}

// init code that deploys the 6 bytes of code after its first 12 bytes
const creation: EvmSubmission.EvmPayload = {
  data: EvmHexData.make("0x6006600c60003960066000f360006000a000")
}
```

## Calling a contract

`EvmContract.make({ address, abi })` types the calls of a contract from an ABI declared `as const`: `read` decodes a `view` function through `eth_call`, `write` encodes a call for `EvmRelayer.sign`, and `simulate` runs a call with `eth_simulateV1` and decodes its revert.

```ts
import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmContract from "@effect-blockchain/evm/EvmContract"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import type { EvmSigner } from "@effect-blockchain/evm/EvmSigner"
import * as Effect from "effect/Effect"

declare const address: EvmAddress
declare const signer: EvmSigner
declare const to: EvmAddress

const erc20 = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "owner", type: "address" }],
    outputs: [{ name: "", type: "uint256" }]
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }],
    outputs: [{ name: "", type: "bool" }]
  }
] as const

const token = EvmContract.make({ address, abi: erc20 })

const program = Effect.gen(function*() {
  const relayer = yield* EvmRelayer.EvmRelayer
  const balance = yield* token.read({ functionName: "balanceOf", args: [signer.address], blockTag: "latest" })
  const call = yield* token.write({ functionName: "transfer", args: [to, balance] })
  return yield* relayer.sign({ signer, ...call })
})
```

Endpoint fallback, the error reasons, the transaction statuses and confirmations are described in [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md).

## License

MIT
