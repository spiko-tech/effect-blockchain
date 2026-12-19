import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetIndexer from "@effect-blockchain/starknet/StarknetIndexer"
import { STRK_TOKEN_ADDRESS } from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"

// runs against a local devnet (`starknet-devnet --seed 0 --state-archive-capacity full`, which keeps the balances of
// past blocks, then `STARKNET_DEVNET_RPC_URL=http://127.0.0.1:5050 pnpm vitest run`), skipped otherwise
const url = process.env.STARKNET_DEVNET_RPC_URL ?? ""

// the fourth and fifth accounts `starknet-devnet --seed 0` predeploys, which no other test file sends from or to:
// https://0xspaceshard.github.io/starknet-devnet/docs/predeployed
const KEY = "0xa641611c17d4d92bd0790074e34beeb7"
const ADDRESS = StarknetAddress.make("0x04f348398f859a55a0c80b1446c5fdc37edb3a8478a32f10764659fc241027d3")
const OTHER_KEY = "0x5b4ac23628a5749277bcabbf4726b025"
const OTHER = StarknetAddress.make("0x00d513de92c16aa42418cf7e5b60f8022dbee1b4dfd81bcf03ebee079cfb5cb5")

const STRK = BigInt("1000000000000000000")

const transfer = (to: StarknetAddress, amount: bigint): StarknetRelayer.StarknetCall => ({
  contractAddress: STRK_TOKEN_ADDRESS,
  entrypoint: "transfer",
  calldata: [to, `0x${amount.toString(16)}`, "0x0"]
})

// devnet's default chain ID is the one of Sepolia, and it mines one block per transaction: ranges of 2 blocks split
// the three transactions
const layer = Layer.mergeAll(StarknetRelayer.layer(), StarknetIndexer.layer({ maxBlockRange: 2 })).pipe(
  Layer.provideMerge(
    StarknetRpc.layer({ network: "StarknetSepolia", endpoints: [{ name: "devnet", url: Redacted.make(url) }] })
  ),
  Layer.provide(FetchHttpClient.layer)
)

const poll = Schedule.spaced("50 millis")

describe.skipIf(url === "")("StarknetIndexer on starknet-devnet", () => {
  it.live("fetchNativeMovements reads a transfer out, a transfer in and a reverted transaction", () =>
    Effect.gen(function*() {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const indexer = yield* StarknetIndexer.StarknetIndexer
      const rpc = yield* StarknetRpc.StarknetRpc
      const signer = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: Redacted.make(KEY) })
      const other = yield* StarknetSigner.fromPrivateKey({ address: OTHER, key: Redacted.make(OTHER_KEY) })
      const fromBlock = (yield* rpc.blockNumber) + BigInt(1)

      const sent = yield* relayer.sign({ signer, calls: [transfer(OTHER, BigInt(5))] })
      yield* relayer.broadcast(sent)
      expect(yield* relayer.awaitConfirmation({ hash: sent.hash, poll })).toMatchObject({ _tag: "Confirmed" })
      const received = yield* relayer.sign({ signer: other, calls: [transfer(ADDRESS, BigInt(3))] })
      yield* relayer.broadcast(received)
      expect(yield* relayer.awaitConfirmation({ hash: received.hash, poll })).toMatchObject({ _tag: "Confirmed" })
      // more STRK than the account holds, with explicit bounds: the estimate refuses a call that reverts
      const reverted = yield* relayer.sign({ signer, calls: [transfer(OTHER, STRK * STRK)], fees: sent.signed })
      yield* relayer.broadcast(reverted)
      expect(yield* relayer.awaitConfirmation({ hash: reverted.hash, poll })).toMatchObject({ _tag: "Failed" })

      const toBlock = yield* rpc.blockNumber
      const fee = (hash: typeof sent.hash) =>
        Effect.map(rpc.getTransactionReceipt({ transactionHash: hash }), (receipt) => receipt.actualFee.amount)
      const fees = {
        sent: yield* fee(sent.hash),
        received: yield* fee(received.hash),
        reverted: yield* fee(reverted.hash)
      }
      expect(fees.sent > BigInt(0) && fees.received > BigInt(0) && fees.reverted > BigInt(0)).toBe(true)

      const movements = yield* indexer.fetchNativeMovements({ address: ADDRESS, fromBlock, toBlock })
      expect(movements).toMatchObject([
        {
          transactionHash: sent.hash,
          valueIn: BigInt(0),
          valueOut: BigInt(5),
          fee: fees.sent,
          failed: false,
          transfers: [{ from: ADDRESS, to: OTHER, value: BigInt(5) }]
        },
        {
          transactionHash: received.hash,
          valueIn: BigInt(3),
          valueOut: BigInt(0),
          fee: BigInt(0),
          failed: false,
          transfers: [{ from: OTHER, to: ADDRESS, value: BigInt(3) }]
        },
        {
          transactionHash: reverted.hash,
          valueIn: BigInt(0),
          valueOut: BigInt(0),
          fee: fees.reverted,
          failed: true,
          transfers: []
        }
      ])
      for (const movement of movements) {
        const block = yield* rpc.getBlockWithTxHashes({ blockNumber: movement.block })
        expect(movement.blockTimestamp).toBe(block.timestamp)
      }
      const [before, after] = yield* indexer.fetchNativeBalances({
        address: ADDRESS,
        blocks: [fromBlock - BigInt(1), toBlock]
      })
      expect(after - before).toBe(BigInt(3) - BigInt(5) - fees.sent - fees.reverted)

      // the other side of the same transactions
      expect(yield* indexer.fetchNativeMovements({ address: OTHER, fromBlock, toBlock })).toMatchObject([
        { transactionHash: sent.hash, valueIn: BigInt(5), valueOut: BigInt(0), fee: BigInt(0), failed: false },
        { transactionHash: received.hash, valueIn: BigInt(0), valueOut: BigInt(3), fee: fees.received, failed: false }
      ])
    }).pipe(Effect.provide(layer)))
})
