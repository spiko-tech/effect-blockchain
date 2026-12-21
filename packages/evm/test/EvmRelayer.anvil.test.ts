import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
import { totalFee } from "@effect-blockchain/evm/EvmTransaction"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"

// runs against a local Anvil (`anvil`, then `ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run`), skipped otherwise
const url = process.env.ANVIL_RPC_URL ?? ""

// Anvil's first well-known key and second account: https://getfoundry.sh/anvil/overview
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
const TO = Schema.decodeSync(EvmAddress)("0x70997970c51812dc3a010c7d01b50e0d17dc79c8")
const REVERTING = Schema.decodeSync(EvmAddress)("0x" + "5e".repeat(20))

// Anvil's own methods, outside the standard `EvmRpc`
const anvil = (method: string, params: ReadonlyArray<Schema.Json>) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  )

const layer = EvmRelayer.layer().pipe(
  Layer.provideMerge(EvmRpc.layer({ network: "Anvil", endpoints: [{ name: "anvil", url: Redacted.make(url) }] })),
  Layer.provide(FetchHttpClient.layer)
)

const poll = Schedule.spaced("50 millis")

// one sender: the tests share its nonce and Anvil's mining mode
describe.skipIf(url === "")("EvmRelayer on Anvil", { concurrent: false }, () => {
  it.live("signs, broadcasts and confirms a value transfer", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const rpc = yield* EvmRpc.EvmRpc
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      const count = yield* rpc.getTransactionCount({ address: signer.address, blockTag: "latest" })
      const { hash, nonce, signed } = yield* relayer.sign({ signer, to: TO, value: BigInt(1) })
      expect(nonce).toBe(count)
      expect(yield* relayer.fetchTransactionStatus({ hash })).toStrictEqual({ _tag: "NotFound" })
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
      const status = yield* relayer.awaitConfirmation({ hash, poll })
      const receipt = yield* rpc.getTransactionReceipt({ hash })
      expect(receipt).not.toBeNull()
      expect(status).toStrictEqual({ _tag: "Confirmed", block: receipt?.blockNumber })
      if (receipt !== null) {
        // the standard reads around the transfer
        const { blockHash, blockNumber, transactionIndex } = receipt
        expect(yield* rpc.getBlockByHash({ blockHash })).toMatchObject({ number: blockNumber, hash: blockHash })
        const count = yield* rpc.getBlockTransactionCountByNumber({ blockNumber })
        expect(yield* rpc.getBlockTransactionCountByHash({ blockHash })).toBe(count)
        expect(yield* rpc.getTransactionByBlockHashAndIndex({ blockHash, index: transactionIndex })).toMatchObject({
          hash
        })
        expect(yield* rpc.getTransactionByBlockNumberAndIndex({ blockNumber, index: transactionIndex })).toMatchObject(
          { hash }
        )
        expect(yield* rpc.getStorageAt({ address: TO, slot: BigInt(0), blockHash })).toBe("0x" + "00".repeat(32))
        const proof = yield* rpc.getProof({ address: TO, storageKeys: [BigInt(0)], blockNumber })
        expect(proof.balance).toBe(yield* rpc.getBalance({ address: TO, blockNumber }))
        expect((yield* rpc.gasPrice) > BigInt(0)).toBe(true)
        expect(yield* rpc.maxPriorityFeePerGas).toBeTypeOf("bigint")
        expect(yield* rpc.blobBaseFee).toBeTypeOf("bigint")
        const access = yield* rpc.createAccessList({ call: { from: signer.address, to: TO }, blockTag: "latest" })
        expect(access.gasUsed > BigInt(0)).toBe(true)
        const [simulated] = yield* rpc.simulateV1({
          blockStateCalls: [{ calls: [{ from: signer.address, to: TO, value: BigInt(1) }] }],
          blockTag: "latest"
        })
        expect(simulated?.calls).toMatchObject([{ status: 1 }])
        expect(yield* rpc.syncing).toBe(false)
        expect(yield* rpc.version).toBe("31337")
        expect(yield* rpc.clientVersion).toMatch(/anvil/i)
        expect(yield* rpc.sha3({ data: EvmHexData.make("0x") })).toBe(
          "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
        )
      }
      // the transaction is in a block: Anvil answers `nonce too low` to its second copy
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
    }).pipe(Effect.provide(layer)))

  it.live("signs with the values of estimateFees and replaces with both fees 10% higher", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      const { address } = signer
      yield* anvil("anvil_setCode", [REVERTING, "0x60006000fd"])
      const reverted = yield* Effect.flip(relayer.estimateFees({ address, to: REVERTING }))
      expect(reverted).toMatchObject({ _tag: "EvmSimulationError", reason: { _tag: "SimulationFailed" } })

      const call = { to: TO, value: BigInt(1) }
      const { fees, gas } = yield* relayer.estimateFees({ address, ...call })
      // a value transfer costs 21000 gas, times the default multiplier of 1.2
      expect(gas).toBe(BigInt(25200))
      yield* anvil("evm_setAutomine", [false])
      const nonce = yield* relayer.fetchNonce({ address })
      const before = yield* relayer.fetchConfirmedNonce({ address })
      expect(before.nonce).toBe(nonce)
      const first = yield* relayer.sign({ signer, ...call, nonce, gas, fees })
      yield* relayer.broadcast({ signed: first.signed })
      // the pool counts for the pending nonce only
      expect(yield* relayer.fetchNonce({ address })).toBe(nonce + BigInt(1))
      expect(yield* relayer.fetchConfirmedNonce({ address })).toStrictEqual(before)

      const bump = (fee: bigint) => (fee * BigInt(110) + BigInt(99)) / BigInt(100)
      const replacement = yield* relayer.sign({
        signer,
        ...call,
        nonce,
        gas,
        fees: { maxFeePerGas: bump(fees.maxFeePerGas), maxPriorityFeePerGas: bump(fees.maxPriorityFeePerGas) }
      })
      yield* relayer.broadcast({ signed: replacement.signed })
      yield* anvil("evm_mine", [])
      const status = yield* relayer.awaitConfirmation({ hash: replacement.hash, poll })
      expect(yield* relayer.fetchTransactionStatus({ hash: first.hash })).toStrictEqual({ _tag: "NotFound" })
      // Anvil confirms at the head: the nonce is used at the block of the replacement
      const after = yield* relayer.fetchConfirmedNonce({ address })
      expect(after.nonce).toBe(nonce + BigInt(1))
      expect(status).toStrictEqual({ _tag: "Confirmed", block: after.block })
    }).pipe(Effect.ensuring(anvil("evm_setAutomine", [true])), Effect.provide(layer)))

  it.live("reports a reverted call as Failed", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      // PUSH1 0 PUSH1 0 REVERT
      yield* anvil("anvil_setCode", [REVERTING, "0x60006000fd"])
      const estimated = yield* Effect.flip(relayer.sign({ signer, to: REVERTING }))
      expect(estimated).toMatchObject({ _tag: "EvmSimulationError", reason: { _tag: "SimulationFailed" } })
      const { hash, signed } = yield* relayer.sign({ signer, to: REVERTING, gas: BigInt(100_000) })
      yield* relayer.broadcast({ signed })
      expect(yield* relayer.awaitConfirmation({ hash, poll })).toMatchObject({ _tag: "Failed" })
    }).pipe(Effect.provide(layer)))

  it.live("replaces a pending transaction at the same nonce with bumped fees", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      yield* anvil("evm_setAutomine", [false])
      const fees = { maxFeePerGas: BigInt(10_000_000_000), maxPriorityFeePerGas: BigInt(1_000_000_000) }
      const stuck = yield* relayer.sign({ signer, to: TO, value: BigInt(1), fees })
      yield* relayer.broadcast({ signed: stuck.signed })
      expect(yield* relayer.fetchTransactionStatus({ hash: stuck.hash })).toStrictEqual({ _tag: "Pending" })
      expect(yield* relayer.broadcast({ signed: stuck.signed })).toBe(stuck.hash)

      const same = yield* relayer.sign({ signer, to: TO, value: BigInt(2), nonce: stuck.nonce, fees })
      const refused = yield* Effect.flip(relayer.broadcast({ signed: same.signed }))
      expect(refused).toMatchObject({ _tag: "EvmBroadcastError", reason: { _tag: "ReplacementUnderpriced" } })

      const bumped = yield* relayer.sign({
        signer,
        to: TO,
        value: BigInt(2),
        nonce: stuck.nonce,
        fees: {
          maxFeePerGas: fees.maxFeePerGas * BigInt(2),
          maxPriorityFeePerGas: fees.maxPriorityFeePerGas * BigInt(2)
        }
      })
      yield* relayer.broadcast({ signed: bumped.signed })
      yield* anvil("evm_mine", [])
      expect(yield* relayer.awaitConfirmation({ hash: bumped.hash, poll })).toMatchObject({ _tag: "Confirmed" })
      expect(yield* relayer.fetchTransactionStatus({ hash: stuck.hash })).toStrictEqual({ _tag: "NotFound" })

      const poor = yield* relayer.sign({
        signer,
        to: TO,
        value: BigInt(10) ** BigInt(24),
        gas: BigInt(21000),
        fees
      })
      const unfunded = yield* Effect.flip(relayer.broadcast({ signed: poor.signed }))
      expect(unfunded).toMatchObject({ _tag: "EvmBroadcastError", reason: { _tag: "InsufficientFunds" } })
    }).pipe(Effect.ensuring(anvil("evm_setAutomine", [true])), Effect.provide(layer)))
})

describe.skipIf(url === "")("EvmRpc on Anvil", () => {
  it.live("returns a call's data and rejects a revert", () =>
    Effect.gen(function*() {
      const rpc = yield* EvmRpc.EvmRpc
      const returning = Schema.decodeSync(EvmAddress)("0x" + "2a".repeat(20))
      // PUSH1 42 PUSH1 0 MSTORE PUSH1 32 PUSH1 0 RETURN
      yield* anvil("anvil_setCode", [returning, "0x602a60005260206000f3"])
      yield* anvil("anvil_setCode", [REVERTING, "0x60006000fd"])
      const data = Schema.decodeSync(EvmHexData)("0x")
      expect(yield* rpc.call({ to: returning, data, blockTag: "latest" })).toBe(`0x${"2a".padStart(64, "0")}`)
      const reverted = yield* Effect.flip(rpc.call({ from: TO, to: REVERTING, data, blockTag: "pending" }))
      expect(reverted).toMatchObject({ reason: { _tag: "Rejected" }, code: 3 })
    }).pipe(Effect.provide(layer)))

  it.live("reads a block with its transactions, receipts and traces, an internal value transfer included", () =>
    Effect.gen(function*() {
      const relayer = yield* EvmRelayer.EvmRelayer
      const rpc = yield* EvmRpc.EvmRpc
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })
      const forwarder = Schema.decodeSync(EvmAddress)("0x" + "f0".repeat(20))
      // sends its call value to TO: PUSH1 0 (4 times) CALLVALUE PUSH20 TO GAS CALL STOP
      yield* anvil("anvil_setCode", [forwarder, `0x600060006000600034${"73" + TO.slice(2)}5af100`])
      const value = BigInt(1000)
      const { hash, signed } = yield* relayer.sign({ signer, to: forwarder, value })
      yield* relayer.broadcast({ signed })
      yield* relayer.awaitConfirmation({ hash, poll })
      const blockNumber = yield* rpc.blockNumber
      const before = { address: signer.address, blockNumber: blockNumber - BigInt(1) }
      const after = { address: signer.address, blockNumber }

      const block = yield* rpc.getBlockByNumber({ blockNumber, fullTransactions: true })
      expect(block.transactions).toMatchObject([{ hash, from: signer.address, to: forwarder, value }])
      const receipts = yield* rpc.getBlockReceipts({ blockNumber })
      expect(receipts).toMatchObject([{ transactionHash: hash, status: 1 }])
      expect((yield* rpc.getTransactionCount(after)) - (yield* rpc.getTransactionCount(before))).toBe(BigInt(1))
      expect((yield* rpc.getBalance(before)) - (yield* rpc.getBalance(after))).toBe(value + totalFee(receipts[0]))

      const frame = {
        type: "CALL",
        from: signer.address,
        to: forwarder,
        value,
        calls: [{ type: "CALL", from: forwarder, to: TO, value }]
      }
      expect(yield* rpc.traceTransaction({ hash })).toMatchObject(frame)
      expect(yield* rpc.traceBlockByNumber({ blockNumber })).toMatchObject([{ txHash: hash, result: frame }])
    }).pipe(Effect.provide(layer)))
})
