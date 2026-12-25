import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetNetwork from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import type { StarknetTransactionHash } from "@effect-blockchain/starknet/StarknetTransactionHash"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { hash } from "starknet"
import { transactionHash } from "../src/internal/transactionHash.ts"

const ADDRESS = StarknetAddress.make("0x064b48806902a367c8598f4f95c305e8c1a1acba5f082d294a43793113115691")
const TOKEN = StarknetAddress.make("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d")
const TO = StarknetAddress.make("0x049dfb8ce986e21d354ac93ea65e6a11f639c1934ea253e5ff14ca62eca0f38e")

const payload: StarknetSubmission.StarknetSubmissionPayload = {
  calls: [{ contractAddress: TOKEN, entrypoint: "transfer", calldata: [TO, "0x1", "0x0"] }]
}

const feesOf = (price: bigint, tip: bigint) => ({
  resourceBounds: {
    l1Gas: { maxAmount: BigInt(10), maxPricePerUnit: BigInt(1_000) },
    l1DataGas: { maxAmount: BigInt(200), maxPricePerUnit: BigInt(2_000) },
    l2Gas: { maxAmount: BigInt(1_000_000), maxPricePerUnit: price }
  },
  tip
})

const prepared = { ...feesOf(BigInt(3_000), BigInt(0)), overallFee: BigInt(123) }

type Status = StarknetRelayer.StarknetTransactionStatus

// the hash of a transaction that is no attempt
const FOREIGN = "0x0000000000000000000000000000000000000000000000000000000000000f00"

interface BlockTransaction {
  readonly hash: string
  // absent from a transaction that uses the nonce of no sending account
  readonly sender?: StarknetAddress
  readonly nonce?: bigint
  readonly revertReason?: string
  // the account a `DEPLOY_ACCOUNT` deploys
  readonly deployed?: StarknetAddress
}

const rpcError = (method: string, reason: JsonRpc.Reason, code?: number) =>
  new StarknetRpc.StarknetRpcError({ reason, method, endpoint: "fake", code, cause: new Error("fake") })

const invalidNonce = new StarknetRelayer.StarknetBroadcastError({
  reason: new StarknetRelayer.InvalidNonce(),
  cause: rpcError("starknet_addInvokeTransaction", new JsonRpc.Rejected(), 52)
})

const estimate: StarknetRpc.StarknetFeeEstimate = {
  l1GasConsumed: BigInt(0),
  l1GasPrice: BigInt(1_000),
  l1DataGasConsumed: BigInt(128),
  l1DataGasPrice: BigInt(2_000),
  l2GasConsumed: BigInt(600_000),
  l2GasPrice: BigInt(3_000),
  overallFee: BigInt(1)
}

// A relayer and an rpc answering from `node`, which a test changes between two steps. `calls` lists every request
// a step sent, in order
const setup = Effect.fnUntraced(function*(network: StarknetNetwork.StarknetNetworkName = "Starknet") {
  const signer = yield* StarknetSigner.fromPrivateKey({
    address: ADDRESS,
    key: Redacted.make("0x71d7bb07b9a64f6f78ac4c816aff4da9")
  })
  const node = {
    nonce: BigInt(7),
    confirmed: { nonce: BigInt(7), block: BigInt(100) },
    statuses: new Map<string, Status>(),
    // the nonce of the account at a block: none when no endpoint has the block, "undeployed" before the account
    nonceAt: (_block: bigint): bigint | "undeployed" | undefined => undefined,
    // the transactions of the blocks an endpoint answers
    blocks: new Map<bigint, ReadonlyArray<BlockTransaction>>(),
    estimateError: undefined as StarknetRelayer.StarknetSimulationError | undefined,
    broadcastError: undefined as StarknetRelayer.StarknetBroadcastError | undefined
  }
  const calls: Array<string> = []
  const signed: Array<Parameters<StarknetRelayer.StarknetRelayer["Service"]["sign"]>[0]> = []
  const chainId = StarknetNetwork.make(network).chainId
  const relayer = StarknetRelayer.StarknetRelayer.of({
    sign: (options) =>
      Effect.sync(() => {
        calls.push("sign")
        signed.push(options)
        const fees = options.fees ?? feesOf(BigInt(1), BigInt(0))
        const unsigned = {
          type: "INVOKE" as const,
          chainId,
          senderAddress: options.signer.address,
          // enough to tell two payloads apart
          calldata: options.calls.flatMap((call) => [call.contractAddress, ...call.calldata]),
          nonce: options.nonce ?? node.nonce,
          ...fees
        }
        return { hash: transactionHash(unsigned), nonce: unsigned.nonce, signed: { ...unsigned, signature: ["0x1"] } }
      }),
    signDeployAccount: () => Effect.die("unused"),
    estimateFees: (options) =>
      Effect.suspend(() => {
        calls.push(`estimateFees ${"address" in options ? options.address : "signer"} ${options.nonce}`)
        return node.estimateError === undefined ? Effect.succeed(prepared) : Effect.fail(node.estimateError)
      }),
    estimateDeployAccountFees: () => Effect.die("unused"),
    fetchNonce: ({ address }) =>
      Effect.sync(() => {
        calls.push(`fetchNonce ${address}`)
        return node.nonce
      }),
    fetchConfirmedNonce: ({ address }) =>
      Effect.sync(() => {
        calls.push(`fetchConfirmedNonce ${address}`)
        return node.confirmed
      }),
    broadcast: ({ signed }) =>
      Effect.suspend(() => {
        calls.push("broadcast")
        return node.broadcastError === undefined
          ? Effect.succeed(transactionHash(signed))
          : Effect.fail(node.broadcastError)
      }),
    fetchTransactionStatus: ({ hash }) =>
      Effect.sync(() => {
        calls.push("fetchTransactionStatus")
        return node.statuses.get(hash) ?? { _tag: "NotFound" }
      }),
    awaitConfirmation: () => Effect.die("unused")
  })
  // a node answers `BLOCK_NOT_FOUND` for a block it does not have, and `CONTRACT_NOT_FOUND` before the account
  const request = (
    method: JsonRpc.Method<unknown, unknown>,
    params: { readonly block_id: { readonly block_number: bigint } }
  ) =>
    Effect.suspend((): Effect.Effect<unknown, StarknetRpc.StarknetRpcError> => {
      const number = params.block_id.block_number
      calls.push(`${method.name} at ${number}`)
      const blockNotFound = Effect.fail(rpcError(method.name, new JsonRpc.Rejected(), 24))
      if (method.name === "starknet_getNonce") {
        const nonce = node.nonceAt(number)
        if (nonce === undefined) return blockNotFound
        return nonce === "undeployed"
          ? Effect.fail(rpcError(method.name, new JsonRpc.Rejected(), 20))
          : Effect.succeed(nonce)
      }
      const transactions = node.blocks.get(number)
      if (transactions === undefined) return blockNotFound
      if (method.name === "starknet_getBlockWithTxHashes") {
        return Effect.succeed({ blockNumber: number, transactions: transactions.map(({ hash }) => hash) })
      }
      return Effect.succeed({
        block_number: number,
        transactions: transactions.map(({ deployed, hash, nonce, revertReason, sender }) => ({
          transaction: {
            type: deployed === undefined ? "INVOKE" : "DEPLOY_ACCOUNT",
            ...(sender === undefined ? {} : { sender_address: sender }),
            ...(nonce === undefined ? {} : { nonce })
          },
          receipt: {
            transaction_hash: hash,
            ...(deployed === undefined ? {} : { contract_address: deployed }),
            execution_status: revertReason === undefined ? "SUCCEEDED" : "REVERTED",
            ...(revertReason === undefined ? {} : { revert_reason: revertReason })
          }
        }))
      })
    })
  const rpc = {
    network: StarknetNetwork.make(network),
    request: request as unknown as StarknetRpc.StarknetRpc["Service"]["request"],
    estimateFee: ({ transactions }) =>
      Effect.sync(() => {
        const [{ nonce, signature }] = transactions
        calls.push(`estimateFee at nonce ${nonce} with ${signature.length} signature felts`)
        return [estimate]
      })
  } satisfies Partial<StarknetRpc.StarknetRpc["Service"]>
  const layer = Layer.merge(
    Layer.succeed(StarknetRelayer.StarknetRelayer, relayer),
    // the steps use no other member
    Layer.succeed(StarknetRpc.StarknetRpc, rpc as unknown as StarknetRpc.StarknetRpc["Service"])
  )
  const submission = StarknetSubmission.make({ network: "Starknet", signer })
  // signs the first attempt at nonce 7 and forgets its requests
  const first = Effect.gen(function*() {
    const attempt = yield* submission.sign({ payload, prepared, sequence: BigInt(7), previous: [] })
    calls.length = 0
    return attempt
  })
  // oxlint's `no-array-fill-with-reference-type` reads `submission.fill(...)` as `Array.prototype.fill`
  const { fill: signFiller } = submission
  return { node, calls, signed, signer, layer, submission, first, signFiller }
})

const scenario = <A, E>(
  name: string,
  body: (
    h: Effect.Success<ReturnType<typeof setup>>
  ) => Effect.Effect<A, E, StarknetRelayer.StarknetRelayer | StarknetRpc.StarknetRpc>
) => it.effect(name, () => Effect.flatMap(setup(), (h) => body(h).pipe(Effect.provide(h.layer))))

const policyOf = (options?: Submission.PolicyOptions) => Submission.makePolicy(options)

describe("StarknetSubmission", () => {
  describe("lane", () => {
    scenario(
      "is a Counter keyed by the chain ID and the account, with the pre-confirmed nonce as floor",
      (h) =>
        Effect.gen(function*() {
          const lane = h.submission.lane(payload)
          expect(lane).toMatchObject({ _tag: "Counter", key: `starknet:SN_MAIN:${ADDRESS}` })
          expect(lane._tag === "Counter" ? yield* lane.floor : undefined).toBe(BigInt(7))
          expect(h.calls).toStrictEqual([`fetchNonce ${ADDRESS}`])
          // the same lane for another payload of the account
          const other = h.submission.lane({ calls: [{ contractAddress: TO, entrypoint: "ping", calldata: [] }] })
          expect(other).toMatchObject({ _tag: "Counter", key: `starknet:SN_MAIN:${ADDRESS}` })
        })
    )

    it.effect("dies when the StarknetRpc serves another network", () =>
      Effect.gen(function*() {
        const h = yield* setup("StarknetSepolia")
        const lane = h.submission.lane(payload)
        const exit = yield* Effect.exit(
          (lane._tag === "Counter" ? lane.floor : Effect.void).pipe(Effect.provide(h.layer))
        )
        expect(String(exit)).toContain("built for SN_MAIN, the StarknetRpc serves SN_SEPOLIA")
        expect(h.calls).toStrictEqual([])
      }))
  })

  describe("prepare", () => {
    scenario(
      "answers the fees of estimateFees for the account, before any nonce is taken",
      (h) =>
        Effect.gen(function*() {
          expect(yield* h.submission.prepare(payload)).toStrictEqual(prepared)
          expect(h.calls).toStrictEqual([`estimateFees ${ADDRESS} undefined`])
        })
    )

    scenario("fails with the simulation error of calls that revert", (h) =>
      Effect.gen(function*() {
        h.node.estimateError = new StarknetRelayer.StarknetSimulationError({
          reason: new StarknetRelayer.SimulationFailed({ error: "u256_sub Overflow" }),
          cause: rpcError("starknet_estimateFee", new JsonRpc.Rejected(), 41)
        })
        const error = yield* Effect.flip(h.submission.prepare(payload))
        expect(error).toBe(h.node.estimateError)
        expect(StarknetSubmission.isFinal(error, "prepare")).toBe(true)
      }))
  })

  describe("sign", () => {
    scenario(
      "signs the prepared fees at the allocated nonce with one request to the relayer",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.submission.sign({ payload, prepared, sequence: BigInt(9), previous: [] })
          expect(h.calls).toStrictEqual(["sign"])
          expect(h.signed).toStrictEqual([{
            signer: h.signer,
            calls: payload.calls,
            nonce: BigInt(9),
            fees: { resourceBounds: prepared.resourceBounds, tip: prepared.tip }
          }])
          expect(attempt).toMatchObject({
            nonce: BigInt(9),
            signed: { type: "INVOKE", nonce: BigInt(9), resourceBounds: prepared.resourceBounds, tip: BigInt(0) }
          })
          expect(attempt.hash).toBe(transactionHash(attempt.signed))
        })
    )
  })

  describe("broadcast", () => {
    scenario("sends the signed transaction, and fails with the relayer's error", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        yield* h.submission.broadcast(attempt)
        expect(h.calls).toStrictEqual(["broadcast"])
        h.node.broadcastError = invalidNonce
        expect(yield* Effect.flip(h.submission.broadcast(attempt))).toBe(invalidNonce)
      }))
  })

  describe("observe", () => {
    const observing = (
      name: string,
      // the status of the first and of the second attempt
      statuses: readonly [Status, Status],
      expected: (hashes: readonly [StarknetTransactionHash, StarknetTransactionHash]) => unknown
    ) =>
      scenario(name, (h) =>
        Effect.gen(function*() {
          const first = yield* h.first
          const second = yield* h.submission.replace({
            payload,
            prepared,
            attempts: [first],
            policy: yield* policyOf()
          })
          h.node.statuses.set(first.hash, statuses[0])
          h.node.statuses.set(second.hash, statuses[1])
          const observation = yield* h.submission.observe({ payload, attempts: [first, second], sequence: BigInt(7) })
          expect(observation).toStrictEqual(expected([first.hash, second.hash]))
          return h
        }))

    observing(
      "names the attempt that is confirmed, the older one included",
      [{ _tag: "Confirmed", block: BigInt(99) }, { _tag: "NotFound" }],
      ([hash]) => ({ _tag: "Confirmed", hash, block: BigInt(99) })
    )

    observing(
      "reports a reverted attempt as Failed with the node's reason",
      [{ _tag: "NotFound" }, { _tag: "Failed", block: BigInt(99), reason: "argent/multicall-failed" }],
      ([, hash]) => ({ _tag: "Failed", hash, block: BigInt(99), reason: "argent/multicall-failed" })
    )

    observing(
      "names the attempt that is in a block above the last confirmed one",
      [{ _tag: "Pending" }, { _tag: "Included", block: BigInt(101) }],
      ([, hash]) => ({ _tag: "Included", hash, block: BigInt(101) })
    )

    observing(
      "is Pending while the node knows an attempt and the nonce is unused",
      [{ _tag: "NotFound" }, { _tag: "Pending" }],
      () => ({ _tag: "Pending" })
    )

    observing(
      "is NotFound while the node knows no attempt and the nonce is unused",
      [{ _tag: "NotFound" }, { _tag: "NotFound" }],
      () => ({ _tag: "NotFound" })
    )

    scenario("reads the confirmed nonce only while no attempt is in a block", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })
        expect(h.calls).toStrictEqual(["fetchTransactionStatus", `fetchConfirmedNonce ${ADDRESS}`])
        h.calls.length = 0
        h.node.statuses.set(attempt.hash, { _tag: "Included", block: BigInt(101) })
        // the nonce is used at a later block than the confirmed one: it is not read
        h.node.confirmed = { nonce: BigInt(8), block: BigInt(100) }
        expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toMatchObject({
          _tag: "Included"
        })
        expect(h.calls).toStrictEqual(["fetchTransactionStatus"])
      }))

    // the nonce 7 is used in block 98, and the confirmed nonce is read at block 100
    const usedAt98 = (h: Effect.Success<ReturnType<typeof setup>>, transactions: ReadonlyArray<BlockTransaction>) => {
      h.node.confirmed = { nonce: BigInt(8), block: BigInt(100) }
      h.node.nonceAt = (block) => block >= BigInt(98) ? BigInt(8) : BigInt(7)
      h.node.blocks.set(BigInt(98), transactions)
    }

    scenario(
      "is SequenceTaken, with the deployment of the account, when an attempt was signed at the nonce 0 it used",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.node.statuses.set(attempt.hash, { _tag: "NotFound" })
          h.node.confirmed = { nonce: BigInt(1), block: BigInt(100) }
          h.node.nonceAt = (block) => block >= BigInt(98) ? BigInt(1) : BigInt(0)
          // the deployment of another account in the same block is not the one of this account
          h.node.blocks.set(BigInt(98), [{ hash: "0x1", deployed: TO, nonce: BigInt(0) }, {
            hash: FOREIGN,
            deployed: ADDRESS,
            nonce: BigInt(0)
          }])
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(0) })).toStrictEqual({
            _tag: "SequenceTaken",
            block: BigInt(100),
            usedBy: FOREIGN
          })
        })
    )

    scenario(
      "is SequenceTaken, with the transaction that used the nonce, read in the block that holds it",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.node.statuses.set(attempt.hash, { _tag: "Pending" })
          usedAt98(h, [{ hash: "0x1", sender: TO, nonce: BigInt(7) }, {
            hash: FOREIGN,
            sender: ADDRESS,
            nonce: BigInt(7)
          }])
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toStrictEqual({
            _tag: "SequenceTaken",
            block: BigInt(100),
            usedBy: FOREIGN
          })
          // the nonce is read at the blocks 99, 97 and 98, then the block 98 with its receipts
          expect(h.calls).toStrictEqual([
            "fetchTransactionStatus",
            `fetchConfirmedNonce ${ADDRESS}`,
            "starknet_getNonce at 99",
            "starknet_getNonce at 97",
            "starknet_getNonce at 98",
            "starknet_getBlockWithReceipts at 98"
          ])
        })
    )

    scenario(
      "names the attempt the block holds when its status came from a node behind its block",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          usedAt98(h, [{ hash: attempt.hash, sender: ADDRESS, nonce: BigInt(7) }])
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toStrictEqual({
            _tag: "Confirmed",
            hash: attempt.hash,
            block: BigInt(98)
          })
          usedAt98(h, [{
            hash: attempt.hash,
            sender: ADDRESS,
            nonce: BigInt(7),
            revertReason: "argent/multicall-failed"
          }])
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toStrictEqual({
            _tag: "Failed",
            hash: attempt.hash,
            block: BigInt(98),
            reason: "argent/multicall-failed"
          })
        })
    )

    scenario(
      "reads an account that is not deployed at a block as one that used no nonce",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.node.confirmed = { nonce: BigInt(8), block: BigInt(100) }
          h.node.nonceAt = (block) => block >= BigInt(98) ? BigInt(8) : "undeployed"
          h.node.blocks.set(BigInt(98), [{ hash: FOREIGN, sender: ADDRESS, nonce: BigInt(7) }])
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toMatchObject({
            _tag: "SequenceTaken",
            usedBy: FOREIGN
          })
        })
    )

    scenario(
      "concludes nothing when the nodes lack the block that used the nonce, or its state",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.node.statuses.set(attempt.hash, { _tag: "Pending" })
          h.node.confirmed = { nonce: BigInt(8), block: BigInt(1_000) }
          // the nodes keep the state of the last blocks only: the nonce was used before them
          h.node.nonceAt = (block) => block >= BigInt(990) ? BigInt(8) : undefined
          h.node.blocks.set(BigInt(990), [{ hash: "0x1", sender: TO, nonce: BigInt(7) }])
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toStrictEqual({
            _tag: "Pending"
          })
          expect(h.calls.filter((call) => call.startsWith("starknet_getNonce"))).toHaveLength(7)
          // no node answers the block
          h.node.nonceAt = (block) => block >= BigInt(98) ? BigInt(8) : BigInt(7)
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toStrictEqual({
            _tag: "Pending"
          })
          expect(h.calls[h.calls.length - 1]).toBe("starknet_getBlockWithReceipts at 98")
        })
    )

    scenario(
      "concludes nothing when the block holds no transaction of the account at the nonce",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          usedAt98(h, [{ hash: "0x1", sender: TO, nonce: BigInt(7) }, { hash: "0x2" }, {
            hash: "0x3",
            sender: ADDRESS,
            nonce: BigInt(6)
          }])
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toStrictEqual({
            _tag: "NotFound"
          })
        })
    )

    scenario(
      "stops after 64 reads of the nonce, and concludes nothing",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.node.confirmed = { nonce: BigInt(8), block: BigInt(2) ** BigInt(80) }
          h.node.nonceAt = () => BigInt(8)
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toStrictEqual({
            _tag: "NotFound"
          })
          expect(h.calls.filter((call) => call.startsWith("starknet_getNonce"))).toHaveLength(64)
          expect(h.calls.filter((call) => call.startsWith("starknet_getBlock"))).toHaveLength(0)
        })
    )

    scenario(
      "is not SequenceTaken at a nonce that is the next one, or without a sequence",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.node.confirmed = { nonce: BigInt(7), block: BigInt(100) }
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) })).toStrictEqual({
            _tag: "NotFound"
          })
          expect(h.calls).toStrictEqual(["fetchTransactionStatus", `fetchConfirmedNonce ${ADDRESS}`])
          h.calls.length = 0
          h.node.confirmed = { nonce: BigInt(8), block: BigInt(100) }
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: undefined })).toStrictEqual({
            _tag: "NotFound"
          })
          expect(h.calls).toStrictEqual(["fetchTransactionStatus"])
        })
    )

    scenario(
      "fails with the error of a read",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          const unavailable = rpcError("starknet_getNonce", new JsonRpc.Unavailable({}))
          const error = yield* Effect.flip(
            h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7) }).pipe(
              Effect.provideService(
                StarknetRelayer.StarknetRelayer,
                {
                  fetchTransactionStatus: () => Effect.succeed({ _tag: "NotFound" }),
                  fetchConfirmedNonce: () => Effect.fail(unavailable)
                } as unknown as StarknetRelayer.StarknetRelayer["Service"]
              )
            )
          )
          expect(error).toBe(unavailable)
          expect(StarknetSubmission.isFinal(error, "observe")).toBe(false)
        })
    )

    describe("after Included", () => {
      const included = (hash: StarknetTransactionHash): StarknetSubmission.StarknetSubmissionObservation => ({
        _tag: "Included",
        hash,
        block: BigInt(101)
      })

      scenario(
        "is Included again while no node answers a block at that height without the attempt",
        (h) =>
          Effect.gen(function*() {
            const attempt = yield* h.first
            const last = included(attempt.hash)
            const observe = h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7), last })
            // a node behind the block answers no block at that height
            expect(yield* observe).toStrictEqual(last)
            expect(h.calls[h.calls.length - 1]).toBe("starknet_getBlockWithTxHashes at 101")
            // a node whose status read lags its own blocks still holds the attempt in the block
            h.node.blocks.set(BigInt(101), [{ hash: attempt.hash }])
            expect(yield* observe).toStrictEqual(last)
            h.node.statuses.set(attempt.hash, { _tag: "Pending" })
            expect(yield* observe).toStrictEqual(last)
          })
      )

      scenario(
        "is what the statuses give once the block at that height no longer holds the attempt",
        (h) =>
          Effect.gen(function*() {
            const attempt = yield* h.first
            const last = included(attempt.hash)
            const observe = h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(7), last })
            h.node.blocks.set(BigInt(101), [{ hash: FOREIGN }])
            expect(yield* observe).toStrictEqual({ _tag: "NotFound" })
            h.node.statuses.set(attempt.hash, { _tag: "Pending" })
            expect(yield* observe).toStrictEqual({ _tag: "Pending" })
          })
      )

      scenario("reads no block when an attempt is in a block", (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.node.statuses.set(attempt.hash, { _tag: "Included", block: BigInt(102) })
          expect(
            yield* h.submission.observe({
              payload,
              attempts: [attempt],
              sequence: BigInt(7),
              last: included(attempt.hash)
            })
          ).toStrictEqual({ _tag: "Included", hash: attempt.hash, block: BigInt(102) })
          expect(h.calls).toStrictEqual(["fetchTransactionStatus"])
        }))
    })
  })

  describe("replace", () => {
    const replacing = Effect.fnUntraced(function*(
      h: Effect.Success<ReturnType<typeof setup>>,
      fees: { readonly price: bigint; readonly tip: bigint },
      policy: Submission.PolicyOptions
    ) {
      const first = yield* h.submission.sign({
        payload,
        prepared: { ...feesOf(fees.price, fees.tip), overallFee: BigInt(0) },
        sequence: BigInt(7),
        previous: []
      })
      h.calls.length = 0
      const replacement = yield* h.submission.replace({
        payload,
        prepared,
        attempts: [first],
        policy: yield* policyOf(policy)
      })
      return { first, replacement }
    })

    const raised = (attempt: StarknetSubmission.StarknetSubmissionAttempt) => ({
      price: attempt.signed.resourceBounds.l2Gas.maxPricePerUnit,
      tip: attempt.signed.tip
    })

    scenario(
      "raises the tip and the L2 gas price by the policy's multiplier, at the same nonce",
      (h) =>
        Effect.gen(function*() {
          const { first, replacement } = yield* replacing(h, { price: BigInt(3_000), tip: BigInt(101) }, {
            feeMultiplier: 1.25
          })
          // 101 * 1.25 = 126.25, rounded up
          expect(raised(replacement)).toStrictEqual({ price: BigInt(3_750), tip: BigInt(127) })
          expect(replacement.nonce).toBe(first.nonce)
          expect(replacement.hash).not.toBe(first.hash)
          expect(replacement.signed.calldata).toStrictEqual(first.signed.calldata)
          // the other bounds are the ones of the attempt it replaces
          const { l1DataGas, l1Gas, l2Gas } = first.signed.resourceBounds
          expect(replacement.signed.resourceBounds).toStrictEqual({
            l1Gas,
            l1DataGas,
            l2Gas: { maxAmount: l2Gas.maxAmount, maxPricePerUnit: BigInt(3_750) }
          })
          // signing sends no request: the relayer is given the nonce and the fees
          expect(h.calls).toStrictEqual(["sign"])
          expect(h.signed[1]).toMatchObject({ nonce: BigInt(7), calls: payload.calls })
        })
    )

    scenario("raises both by 10%, rounded up, when the policy's multiplier is lower", (h) =>
      Effect.gen(function*() {
        const { replacement } = yield* replacing(h, { price: BigInt(3_001), tip: BigInt(101) }, {
          feeMultiplier: 1.02
        })
        // 3001 + ceil(300.1) and 101 + ceil(10.1): what the sequencer's mempool asks for
        expect(raised(replacement)).toStrictEqual({ price: BigInt(3_302), tip: BigInt(112) })
      }))

    scenario("raises a tip of 0 to 1, then by at least 1", (h) =>
      Effect.gen(function*() {
        const { first, replacement } = yield* replacing(h, { price: BigInt(3_000), tip: BigInt(0) }, {
          feeMultiplier: 1
        })
        expect(raised(replacement)).toStrictEqual({ price: BigInt(3_300), tip: BigInt(1) })
        const policy = yield* policyOf({ feeMultiplier: 1 })
        const third = yield* h.submission.replace({ payload, prepared, attempts: [first, replacement], policy })
        // the base is the last attempt
        expect(raised(third)).toStrictEqual({ price: BigInt(3_630), tip: BigInt(2) })
      }))

    scenario("compares the cap with the L2 gas price plus the tip", (h) =>
      Effect.gen(function*() {
        // 3750 + 127
        const fees = { price: BigInt(3_000), tip: BigInt(101) }
        const { replacement } = yield* replacing(h, fees, { feeCap: BigInt(3_877) })
        expect(raised(replacement)).toStrictEqual({ price: BigInt(3_750), tip: BigInt(127) })
        h.calls.length = 0
        const error = yield* Effect.flip(replacing(h, fees, { feeCap: BigInt(3_876) }))
        expect(error).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "FeeCapReached" } })
        // only the first attempt was signed
        expect(h.calls).toStrictEqual([])
      }))

    scenario("applies the cap to the sequencer's raise as well", (h) =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(
          replacing(h, { price: BigInt(3_000), tip: BigInt(0) }, { feeMultiplier: 1, feeCap: BigInt(3_300) })
        )
        expect(error).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "FeeCapReached" } })
      }))

    scenario("fails with FeeCapReached above what the protocol encodes", (h) =>
      Effect.gen(function*() {
        const maxTip = (BigInt(1) << BigInt(64)) - BigInt(1)
        const maxPrice = (BigInt(1) << BigInt(128)) - BigInt(1)
        expect(yield* Effect.flip(replacing(h, { price: BigInt(3_000), tip: maxTip }, {}))).toMatchObject({
          reason: { _tag: "FeeCapReached" }
        })
        expect(yield* Effect.flip(replacing(h, { price: maxPrice, tip: BigInt(0) }, {}))).toMatchObject({
          reason: { _tag: "FeeCapReached" }
        })
      }))
  })

  describe("fill", () => {
    scenario(
      "signs nothing when the fees that replace the last attempt cannot be encoded or are above the cap",
      (h) =>
        Effect.gen(function*() {
          const last = yield* h.submission.sign({
            payload,
            prepared: { ...feesOf(BigInt(3_001), (BigInt(1) << BigInt(64)) - BigInt(2)), overallFee: BigInt(0) },
            sequence: BigInt(7),
            previous: []
          })
          const filling = (policy: Submission.Policy, attempts: ReadonlyArray<typeof last>) =>
            h.signFiller({ payload, prepared, sequence: BigInt(7), attempts, policy })
          const capReached = { _tag: "Unreplaceable", reason: { _tag: "FeeCapReached" } }
          expect(yield* Effect.flip(filling(yield* policyOf(), [last]))).toMatchObject(capReached)
          // 3750 + 1: the cap bounds the L2 gas price plus the tip, as for `replace`
          const first = yield* h.first
          expect(yield* Effect.flip(filling(yield* policyOf({ feeCap: BigInt(3_750) }), [first]))).toMatchObject(
            capReached
          )
          expect((yield* filling(yield* policyOf({ feeCap: BigInt(3_751) }), [first])).signed.tip).toBe(BigInt(1))
        })
    )

    scenario(
      "replaces the last attempt with an INVOKE that runs no call, without a request",
      (h) =>
        Effect.gen(function*() {
          const first = yield* h.submission.sign({
            payload,
            prepared: { ...feesOf(BigInt(3_001), BigInt(0)), overallFee: BigInt(0) },
            sequence: BigInt(7),
            previous: []
          })
          const second = yield* h.submission.replace({
            payload,
            prepared,
            attempts: [first],
            policy: yield* policyOf({ feeMultiplier: 2 })
          })
          h.calls.length = 0
          // a multiplier of 1 gives the 10% the sequencer asks for
          const filler = yield* h.signFiller({
            payload,
            prepared,
            sequence: BigInt(7),
            attempts: [first, second],
            policy: yield* policyOf({ feeMultiplier: 1 })
          })
          const raised = yield* h.signFiller({
            payload,
            prepared,
            sequence: BigInt(7),
            attempts: [first, second],
            policy: yield* policyOf({ feeMultiplier: 2 })
          })
          expect(raised.signed).toMatchObject({
            tip: BigInt(2),
            resourceBounds: { l2Gas: { maxPricePerUnit: BigInt(12_004) } }
          })
          expect(h.calls).toStrictEqual([])
          const { l1DataGas, l1Gas, l2Gas } = second.signed.resourceBounds
          expect(filler).toStrictEqual({
            hash: transactionHash(filler.signed),
            nonce: BigInt(7),
            signed: {
              type: "INVOKE",
              chainId: "SN_MAIN",
              senderAddress: ADDRESS,
              calldata: ["0x0"],
              nonce: BigInt(7),
              // 6002 + ceil(600.2) and 1 + ceil(0.1): enough for the mempool to replace the second attempt
              resourceBounds: {
                l1Gas,
                l1DataGas,
                l2Gas: { maxAmount: l2Gas.maxAmount, maxPricePerUnit: BigInt(6_603) }
              },
              tip: BigInt(2),
              signature: yield* h.signer.signTransaction(filler.signed)
            }
          })
          expect(filler.hash).not.toBe(second.hash)
        })
    )

    scenario("prices the empty INVOKE at the account's nonce when nothing was signed", (h) =>
      Effect.gen(function*() {
        // the sequence is ahead of the account's nonce: the estimate would refuse it
        const filler = yield* h.signFiller({
          payload,
          prepared,
          sequence: BigInt(9),
          attempts: [],
          policy: yield* policyOf()
        })
        expect(h.calls).toStrictEqual([`fetchNonce ${ADDRESS}`, "estimateFee at nonce 7 with 0 signature felts"])
        expect(filler).toMatchObject({
          nonce: BigInt(9),
          signed: { calldata: ["0x0"], nonce: BigInt(9), ...StarknetRelayer.defaultFees(estimate) }
        })
        expect(filler.hash).toBe(transactionHash(filler.signed))
        expect(filler.signed.signature).toHaveLength(2)
      }))

    scenario(
      "signs the calls of fillerCalls, for an account that refuses an INVOKE without a call",
      (h) =>
        Effect.gen(function*() {
          const call = { contractAddress: ADDRESS, entrypoint: "transfer", calldata: [ADDRESS, "0x0", "0x0"] }
          const { fill: signFiller } = StarknetSubmission.make({
            network: "Starknet",
            signer: h.signer,
            fillerCalls: [call]
          })
          const first = yield* h.first
          const filler = yield* signFiller({
            payload,
            prepared,
            sequence: BigInt(7),
            attempts: [first],
            policy: yield* policyOf()
          })
          expect(filler.signed.calldata).toStrictEqual([
            "0x1",
            ADDRESS,
            hash.getSelectorFromName("transfer"),
            "0x3",
            ADDRESS,
            "0x0",
            "0x0"
          ])
          expect(filler.nonce).toBe(BigInt(7))
          expect(h.calls).toStrictEqual([])
        })
    )
  })

  describe("isFinal", () => {
    const simulation = new StarknetRelayer.StarknetSimulationError({
      reason: new StarknetRelayer.SimulationFailed({ error: "reverted" }),
      cause: rpcError("starknet_estimateFee", new JsonRpc.Rejected(), 41)
    })
    const refusal = (reason: StarknetRelayer.StarknetBroadcastReason) =>
      new StarknetRelayer.StarknetBroadcastError({
        reason,
        cause: rpcError("starknet_addInvokeTransaction", new JsonRpc.Rejected())
      })
    const rejected = rpcError("starknet_estimateFee", new JsonRpc.Rejected(), -32602)
    const unavailable = rpcError("starknet_estimateFee", new JsonRpc.Unavailable({}))
    const signer = new StarknetSigner.StarknetSignerError({ cause: new Error("custody is down") })
    const steps = ["prepare", "sequence", "sign", "broadcast", "observe"] as const

    it("accepts a simulation failure at prepare and a validation failure at broadcast, and nothing else", () => {
      const errors: ReadonlyArray<readonly [string, StarknetSubmission.StarknetSubmissionError]> = [
        ["simulation", simulation],
        ["rejected", rejected],
        ["unavailable", unavailable],
        ["signer", signer],
        ["InvalidNonce", refusal(new StarknetRelayer.InvalidNonce())],
        ["InsufficientFunds", refusal(new StarknetRelayer.InsufficientFunds())],
        ["InsufficientResources", refusal(new StarknetRelayer.InsufficientResources())],
        ["ValidationFailure", refusal(new StarknetRelayer.ValidationFailure())],
        ["ReplacementUnderpriced", refusal(new StarknetRelayer.ReplacementUnderpriced())]
      ]
      const final = errors.flatMap(([name, error]) =>
        steps.filter((step) => StarknetSubmission.isFinal(error, step)).map((step) => `${name} at ${step}`)
      )
      expect(final).toStrictEqual(["simulation at prepare", "ValidationFailure at broadcast"])
    })

    it("answers the same for an error read back from storage", () => {
      const codec = Schema.toCodecJson(StarknetSubmission.StarknetSubmissionError)
      const stored = (error: StarknetSubmission.StarknetSubmissionError) =>
        Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(error))))
      expect(StarknetSubmission.isFinal(stored(simulation), "prepare")).toBe(true)
      expect(StarknetSubmission.isFinal(stored(rejected), "prepare")).toBe(false)
      expect(StarknetSubmission.isFinal(stored(refusal(new StarknetRelayer.ValidationFailure())), "broadcast")).toBe(
        true
      )
      expect(StarknetSubmission.isFinal(stored(invalidNonce), "broadcast")).toBe(false)
    })
  })

  describe("schemas", () => {
    const roundTrip = <A>(schema: Schema.Codec<A, unknown>, value: A): A => {
      const codec = Schema.toCodecJson(schema)
      return Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(value))))
    }

    scenario("every value a caller stores survives a JSON round trip", (h) =>
      Effect.gen(function*() {
        const { schemas } = h.submission
        const attempt = yield* h.first
        const filler = yield* h.signFiller({
          payload,
          prepared,
          sequence: BigInt(7),
          attempts: [attempt],
          policy: yield* policyOf()
        })
        expect(roundTrip(schemas.payload, payload)).toStrictEqual(payload)
        expect(roundTrip(schemas.prepared, prepared)).toStrictEqual(prepared)
        expect(roundTrip(schemas.attempt, attempt)).toStrictEqual(attempt)
        expect(roundTrip(schemas.attempt, filler)).toStrictEqual(filler)
        expect(roundTrip(schemas.hash, attempt.hash)).toBe(attempt.hash)
        expect(roundTrip(schemas.reason, "argent/multicall-failed")).toBe("argent/multicall-failed")
        expect(roundTrip(schemas.reason, undefined)).toBe(undefined)
        const observations: ReadonlyArray<StarknetSubmission.StarknetSubmissionObservation> = [
          { _tag: "Pending" },
          { _tag: "NotFound" },
          { _tag: "Included", hash: attempt.hash, block: BigInt(101) },
          { _tag: "Confirmed", hash: attempt.hash, block: BigInt(100) },
          { _tag: "Failed", hash: attempt.hash, block: BigInt(100), reason: "reverted" },
          { _tag: "Failed", hash: attempt.hash, block: BigInt(100), reason: undefined },
          { _tag: "SequenceTaken", block: BigInt(100) }
        ]
        for (const observation of observations) {
          expect(roundTrip(schemas.observation, observation)).toStrictEqual(observation)
        }
      }))

    scenario("every error keeps what isFinal and a caller read", (h) =>
      Effect.gen(function*() {
        const { error } = h.submission.schemas
        expect(roundTrip(error, invalidNonce)).toMatchObject({
          _tag: "StarknetBroadcastError",
          reason: { _tag: "InvalidNonce" }
        })
        expect(roundTrip(error, invalidNonce)).toBeInstanceOf(StarknetRelayer.StarknetBroadcastError)
        const lagging = rpcError("starknet_getNonce", new JsonRpc.Lagging({ head: BigInt(4), toBlock: BigInt(5) }), 24)
        expect(roundTrip(error, lagging)).toMatchObject({
          _tag: "StarknetRpcError",
          reason: { _tag: "Lagging", head: BigInt(4), toBlock: BigInt(5) },
          method: "starknet_getNonce",
          endpoint: "fake",
          code: 24
        })
        const simulation = new StarknetRelayer.StarknetSimulationError({
          reason: new StarknetRelayer.SimulationFailed({ error: "u256_sub Overflow" }),
          cause: rpcError("starknet_estimateFee", new JsonRpc.Rejected(), 41)
        })
        expect(roundTrip(error, simulation)).toMatchObject({
          _tag: "StarknetSimulationError",
          reason: { _tag: "SimulationFailed", error: "u256_sub Overflow" }
        })
        const signer = new StarknetSigner.StarknetSignerError({ cause: new Error("custody is down") })
        expect(roundTrip(error, signer)).toMatchObject({
          _tag: "StarknetSignerError",
          cause: { message: "custody is down" }
        })
      }))

    scenario("every outcome of the workflow survives a JSON round trip", (h) =>
      Effect.gen(function*() {
        const { schemas } = h.submission
        const attempt = yield* h.first
        const filler = yield* h.signFiller({
          payload,
          prepared,
          sequence: BigInt(7),
          attempts: [attempt],
          policy: yield* policyOf()
        })
        const outcome = TransactionWorkflow.Outcome(schemas)
        const attempts = [attempt]
        const outcomes: ReadonlyArray<typeof outcome.Type> = [
          { _tag: "Confirmed", hash: attempt.hash, block: BigInt(100), attempts },
          { _tag: "Failed", hash: attempt.hash, block: BigInt(100), reason: undefined, attempts },
          { _tag: "SequenceTaken", block: BigInt(100), attempts },
          { _tag: "Cancelled", attempts, sequence: "Filled", filler },
          { _tag: "Cancelled", attempts: [], sequence: "Released", filler: undefined },
          { _tag: "Abandoned", cause: { _tag: "Expired" }, attempts, sequence: "Gap", filler: undefined }
        ]
        for (const each of outcomes) expect(roundTrip(outcome, each)).toStrictEqual(each)
        expect(roundTrip(outcome, { _tag: "Rejected", error: invalidNonce })).toMatchObject({
          _tag: "Rejected",
          error: { _tag: "StarknetBroadcastError", reason: { _tag: "InvalidNonce" } }
        })
      }))
  })

  describe("under TransactionWorkflow", () => {
    // the real workflow on the memory engine and the real clock, over the fake relayer
    const run = Effect.fnUntraced(function*(
      h: Effect.Success<ReturnType<typeof setup>>,
      policy: Submission.PolicyOptions,
      onEvent: (event: TransactionHooks.TransactionEvent) => void
    ) {
      const transactions = TransactionWorkflow.make({
        name: "StarknetMocked",
        submission: h.submission,
        policy: yield* policyOf(policy),
        pollInterval: "10 millis",
        retry: Schedule.spaced("10 millis"),
        isFinal: StarknetSubmission.isFinal
      })
      const events: Array<TransactionHooks.TransactionEvent> = []
      const hooks = TransactionHooks.layer((event) =>
        Effect.sync(() => {
          events.push(event)
          onEvent(event)
        })
      )
      const outcome = yield* transactions.workflow.execute({ key: "payment-1", payload }).pipe(
        Effect.provide(
          transactions.layer.pipe(
            Layer.provideMerge(WorkflowEngine.layerMemory),
            Layer.provide([Sequencer.layerMemory, hooks, h.layer])
          )
        )
      )
      return { outcome, tags: events.map((event) => event._tag) }
    })

    it.live("replaces an attempt that stays out of a block, and confirms the replacement", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        const hashes: Array<string> = []
        const { outcome, tags } = yield* run(h, { replaceAfter: "100 millis", feeMultiplier: 1.5 }, (event) => {
          if (event._tag !== "Signed") return
          const hash = event.signed.hash as string
          hashes.push(hash)
          // the mempool holds the first attempt and never includes it: the second one is mined
          h.node.statuses.set(
            hash,
            hashes.length === 1 ? { _tag: "Pending" } : { _tag: "Confirmed", block: BigInt(101) }
          )
        })
        expect(tags).toStrictEqual(["Prepared", "Signed", "Broadcast", "Signed", "Replaced", "Confirmed"])
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: hashes[1], block: BigInt(101) })
        const attempts = outcome._tag === "Confirmed" ? outcome.attempts : []
        expect(attempts.map((attempt) => attempt.nonce)).toStrictEqual([BigInt(7), BigInt(7)])
        expect(attempts.map((attempt) => attempt.signed.resourceBounds.l2Gas.maxPricePerUnit)).toStrictEqual([
          BigInt(3_000),
          BigInt(4_500)
        ])
        expect(attempts.map((attempt) => attempt.signed.tip)).toStrictEqual([BigInt(0), BigInt(1)])
      }))

    it.live("stops replacing at the fee cap, and confirms the attempt that lands later", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        const { outcome, tags } = yield* run(h, { replaceAfter: "100 millis", feeCap: BigInt(3_100) }, (event) => {
          if (event._tag === "Signed") h.node.statuses.set(event.signed.hash as string, { _tag: "Pending" })
          if (event._tag === "Stuck") {
            for (const hash of h.node.statuses.keys()) {
              h.node.statuses.set(hash, { _tag: "Confirmed", block: BigInt(101) })
            }
          }
        })
        expect(tags).toStrictEqual(["Prepared", "Signed", "Broadcast", "Stuck", "Confirmed"])
        expect(outcome).toMatchObject({ _tag: "Confirmed", attempts: [{ nonce: BigInt(7) }] })
      }))

    it.live("observes an attempt whose broadcast is refused with InvalidNonce, and ends on the used nonce", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        h.node.broadcastError = invalidNonce
        const { outcome, tags } = yield* run(h, { rebroadcastAfter: "1 minute" }, (event) => {
          // a transaction that is no attempt used the nonce in the confirmed block
          if (event._tag !== "Signed") return
          h.node.confirmed = { nonce: BigInt(8), block: BigInt(100) }
          h.node.nonceAt = (block) => block >= BigInt(100) ? BigInt(8) : BigInt(7)
          h.node.blocks.set(BigInt(100), [{ hash: FOREIGN, sender: ADDRESS, nonce: BigInt(7) }])
        })
        expect(tags).toStrictEqual(["Prepared", "Signed", "SequenceTaken"])
        expect(outcome).toMatchObject({
          _tag: "SequenceTaken",
          block: BigInt(100),
          usedBy: FOREIGN,
          attempts: [{ nonce: BigInt(7) }]
        })
        // the first broadcast and its two retries
        expect(h.calls.filter((call) => call === "broadcast")).toHaveLength(3)
      }))

    it.live("abandons a submission whose signature the account refuses", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        h.node.broadcastError = new StarknetRelayer.StarknetBroadcastError({
          reason: new StarknetRelayer.ValidationFailure(),
          cause: rpcError("starknet_addInvokeTransaction", new JsonRpc.Rejected(), 55)
        })
        const { outcome, tags } = yield* run(h, {}, () => {})
        expect(tags).toStrictEqual(["Prepared", "Signed", "Abandoned"])
        expect(outcome).toMatchObject({
          _tag: "Abandoned",
          cause: { _tag: "StepFailed", step: "broadcast", error: { reason: { _tag: "ValidationFailure" } } },
          sequence: "Released"
        })
        // a final error is not retried
        expect(h.calls.filter((call) => call === "broadcast")).toHaveLength(1)
      }))
  })
})
