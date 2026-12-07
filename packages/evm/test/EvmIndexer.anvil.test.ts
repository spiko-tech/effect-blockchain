import { EvmAddress, NULL_ADDRESS } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"

// runs against a local Anvil (`anvil`, then `ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run`), skipped otherwise
const url = process.env.ANVIL_RPC_URL ?? ""

// Anvil's third and fourth well-known keys, which no other test file uses: https://getfoundry.sh/anvil/overview
const KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"
const OTHER_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
const address = (byte: string) => EvmAddress.make(`0x${byte.repeat(20)}`)
const RECIPIENT = address("a1")
const REVERTING = address("a2")
const FORWARDER = address("a3")
const FORWARDED = address("a4")
const WALLET = address("a5")
const CREDITED = address("a6")
const BISECTED = address("a7")
const word = (value: string) => value.padStart(64, "0")

// Anvil's own methods, outside the standard `EvmRpc`
const anvil = (method: string, params: ReadonlyArray<Schema.Json>) =>
  Effect.promise(() =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  )

const layer = Layer.mergeAll(EvmRelayer.layer(), EvmIndexer.layer({ maxBlockRange: 2 })).pipe(
  Layer.provideMerge(EvmRpc.layer({ network: "Anvil", endpoints: [{ name: "anvil", url: Redacted.make(url) }] })),
  Layer.provide(FetchHttpClient.layer)
)

const send = Effect.fnUntraced(function*(
  key: string,
  call: { readonly to: EvmAddress; readonly value?: bigint; readonly data?: EvmHexData; readonly gas?: bigint }
) {
  const relayer = yield* EvmRelayer.EvmRelayer
  const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(key) })
  const { hash, signed } = yield* relayer.sign({ signer, ...call })
  yield* relayer.broadcast({ signed })
  yield* relayer.awaitConfirmation({ hash, poll: Schedule.spaced("50 millis") })
  return hash
})

// the movements of `address` over the blocks that `scenario` mines
const movementsDuring = Effect.fnUntraced(function*<A, E, R>(address: EvmAddress, scenario: Effect.Effect<A, E, R>) {
  const rpc = yield* EvmRpc.EvmRpc
  const indexer = yield* EvmIndexer.EvmIndexer
  const fromBlock = (yield* rpc.blockNumber) + BigInt(1)
  const result = yield* scenario
  const movements = yield* indexer.fetchNativeMovements({ address, fromBlock, toBlock: yield* rpc.blockNumber })
  return { movements, result }
})

// one sender per key: the tests share its nonce
describe.skipIf(url === "")("EvmIndexer.fetchNativeMovements on Anvil", { concurrent: false }, () => {
  it.live("lists what an account sent, a failed transaction included, and what it received", () =>
    Effect.gen(function*() {
      const sender = (yield* EvmSigner.fromPrivateKey({ key: Redacted.make(KEY) })).address
      const other = (yield* EvmSigner.fromPrivateKey({ key: Redacted.make(OTHER_KEY) })).address
      // PUSH1 0 PUSH1 0 REVERT
      yield* anvil("anvil_setCode", [REVERTING, "0x60006000fd"])
      const { movements, result: hashes } = yield* movementsDuring(
        sender,
        Effect.all([
          send(KEY, { to: RECIPIENT, value: BigInt(1000) }),
          send(KEY, { to: REVERTING, value: BigInt(7), gas: BigInt(100_000) }),
          send(OTHER_KEY, { to: sender, value: BigInt(500) })
        ])
      )
      expect(movements).toMatchObject([
        {
          transactionHash: hashes[0],
          transactionIndex: 0,
          valueIn: BigInt(0),
          valueOut: BigInt(1000),
          failed: false,
          transfers: [{ from: sender, to: RECIPIENT, value: BigInt(1000), internal: false }]
        },
        { transactionHash: hashes[1], valueIn: BigInt(0), valueOut: BigInt(0), failed: true, transfers: [] },
        {
          transactionHash: hashes[2],
          valueIn: BigInt(500),
          valueOut: BigInt(0),
          fee: BigInt(0),
          failed: false,
          transfers: [{ from: other, to: sender, value: BigInt(500), internal: false }]
        }
      ])
      expect(movements[0].fee).toBeGreaterThan(BigInt(0))
      expect(movements[1].fee).toBeGreaterThan(BigInt(0))
      expect(movements[0].block).toBeLessThan(movements[1].block)
    }).pipe(Effect.provide(layer)))

  it.live("reads a value moved by a contract call from the block trace", () =>
    Effect.gen(function*() {
      // sends its call value to FORWARDED: PUSH1 0 (4 times) CALLVALUE PUSH20 FORWARDED GAS CALL STOP
      yield* anvil("anvil_setCode", [FORWARDER, `0x60006000600060003473${FORWARDED.slice(2)}5af100`])
      const forward = send(OTHER_KEY, { to: FORWARDER, value: BigInt(700) })
      const { movements, result: hash } = yield* movementsDuring(FORWARDED, forward)
      expect(movements).toMatchObject([{
        transactionHash: hash,
        valueIn: BigInt(700),
        valueOut: BigInt(0),
        fee: BigInt(0),
        transfers: [{ from: FORWARDER, to: FORWARDED, value: BigInt(700), internal: true }]
      }])
      // the blind spot of an address with code: an amount in and out in one block is not read
      expect((yield* movementsDuring(FORWARDER, forward)).movements).toStrictEqual([])
    }).pipe(Effect.provide(layer)))

  it.live("finds an amount in and out of a contract wallet in different blocks", () =>
    Effect.gen(function*() {
      const other = (yield* EvmSigner.fromPrivateKey({ key: Redacted.make(OTHER_KEY) })).address
      // keeps the value of a call without data, else sends `data[32..64]` wei to the address `data[0..32]`:
      // CALLDATASIZE PUSH1 5 JUMPI STOP JUMPDEST PUSH1 0 (4 times) PUSH1 32 CALLDATALOAD PUSH1 0 CALLDATALOAD GAS
      // CALL STOP
      yield* anvil("anvil_setCode", [WALLET, "0x36600557005b60006000600060006020356000355af100"])
      const pay = EvmHexData.make(`0x${word(RECIPIENT.slice(2))}${word("384")}`)
      const { movements, result: hashes } = yield* movementsDuring(
        WALLET,
        Effect.all([
          send(OTHER_KEY, { to: WALLET, value: BigInt(900) }),
          send(OTHER_KEY, { to: RECIPIENT, value: BigInt(1) }),
          send(OTHER_KEY, { to: WALLET, data: pay, gas: BigInt(100_000) })
        ])
      )
      expect(movements).toMatchObject([
        {
          transactionHash: hashes[0],
          valueIn: BigInt(900),
          valueOut: BigInt(0),
          fee: BigInt(0),
          transfers: [{ from: other, to: WALLET, value: BigInt(900), internal: false }]
        },
        {
          transactionHash: hashes[2],
          valueIn: BigInt(0),
          valueOut: BigInt(900),
          fee: BigInt(0),
          transfers: [{ from: WALLET, to: RECIPIENT, value: BigInt(900), internal: true }]
        }
      ])
    }).pipe(Effect.provide(layer)))

  it.live("bisects the balance of a contract wallet with internal transfers in two blocks", () =>
    Effect.gen(function*() {
      const rpc = yield* EvmRpc.EvmRpc
      const other = (yield* EvmSigner.fromPrivateKey({ key: Redacted.make(OTHER_KEY) })).address
      // the wallet of the test above behind a forwarder, so that both of its transfers are internal
      yield* anvil("anvil_setCode", [BISECTED, "0x36600557005b60006000600060006020356000355af100"])
      yield* anvil("anvil_setCode", [FORWARDER, `0x60006000600060003473${BISECTED.slice(2)}5af100`])
      const pay = EvmHexData.make(`0x${word(RECIPIENT.slice(2))}${word("190")}`)
      const fromBlock = (yield* rpc.blockNumber) + BigInt(1)
      const funding = yield* send(OTHER_KEY, { to: FORWARDER, value: BigInt(900), gas: BigInt(100_000) })
      yield* send(OTHER_KEY, { to: RECIPIENT, value: BigInt(1) })
      yield* send(OTHER_KEY, { to: RECIPIENT, value: BigInt(1) })
      const paying = yield* send(OTHER_KEY, { to: BISECTED, data: pay, gas: BigInt(100_000) })
      const indexer = yield* EvmIndexer.EvmIndexer
      const movements = yield* indexer.fetchNativeMovements({
        address: BISECTED,
        fromBlock,
        toBlock: yield* rpc.blockNumber,
        codeScan: "bisect"
      })
      expect(other).not.toBe(BISECTED)
      expect(movements).toMatchObject([
        {
          transactionHash: funding,
          block: fromBlock,
          valueIn: BigInt(900),
          valueOut: BigInt(0),
          transfers: [{ from: FORWARDER, to: BISECTED, value: BigInt(900), internal: true }]
        },
        {
          transactionHash: paying,
          block: fromBlock + BigInt(3),
          valueIn: BigInt(0),
          valueOut: BigInt(400),
          transfers: [{ from: BISECTED, to: RECIPIENT, value: BigInt(400), internal: true }]
        }
      ])
    }).pipe(Effect.provide(EvmIndexer.layer()), Effect.provide(layer)))

  it.live("fails with a mismatch for a block producer, credited the fees of its block without a transaction", () =>
    Effect.gen(function*() {
      const rpc = yield* EvmRpc.EvmRpc
      const indexer = yield* EvmIndexer.EvmIndexer
      const before = yield* rpc.blockNumber
      yield* anvil("anvil_setCoinbase", [CREDITED])
      yield* send(OTHER_KEY, { to: RECIPIENT, value: BigInt(1) })
      const toBlock = yield* rpc.blockNumber
      const credited = (yield* rpc.getBalance({ address: CREDITED, blockNumber: toBlock })) -
        (yield* rpc.getBalance({ address: CREDITED, blockNumber: before }))
      expect(credited).toBeGreaterThan(BigInt(0))
      const range = { address: CREDITED, fromBlock: before + BigInt(1), toBlock }
      expect(yield* Effect.flip(indexer.fetchNativeMovements(range))).toStrictEqual(
        new EvmIndexer.EvmNativeMovementsMismatch({ ...range, expected: credited, actual: BigInt(0) })
      )
    }).pipe(
      Effect.ensuring(anvil("anvil_setCoinbase", [NULL_ADDRESS])),
      Effect.provide(layer)
    ))
})
