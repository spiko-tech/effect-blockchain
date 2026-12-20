// Real Ethereum mainnet replies, recorded by `scripts/record-fixtures.ts`, replayed through the real `EvmRpc.layer`
import * as Replay from "@effect-blockchain/core/test/utils/replay"
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import { totalFee } from "@effect-blockchain/evm/EvmTransaction"
import { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import type * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"

const setup = (
  endpoints: Arr.NonEmptyReadonlyArray<Replay.Endpoint>,
  network: EvmNetwork.EvmNetworkInput = "Ethereum",
  fixtures = "fixtures/"
) => {
  const { check, endpoints: urls, fetch, served } = Replay.replay(new URL(fixtures, import.meta.url), endpoints)
  const layer = EvmRpc.layer({ network, endpoints: urls, retries: 0 }).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
  )
  const run = <A, E>(f: (rpc: EvmRpc.EvmRpc["Service"]) => Effect.Effect<A, E>) =>
    check(
      Effect.gen(function*() {
        return yield* f(yield* EvmRpc.EvmRpc)
      }).pipe(Effect.provide(layer))
    )
  return { served, run }
}

const EUTBL = EvmAddress.make("0xa0769f7a8fc65e47de93797b4e21c073c117fc80")
const USTBL = EvmAddress.make("0xe4880249745eac5f1ed9d8f7df844792d560e750")
const FOUNDATION = EvmAddress.make("0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae")
const TRANSFER = EvmHexData.make("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef")
// the pinned inputs of `scripts/record-fixtures.ts`
const FROM = BigInt(26083549)
const TO = BigInt(26083558)
const FROM_HASH = EvmHexData.make("0xebffcdc425e4c9fad20245382350bcf847f91c1f2aff1f47342586fa20e2df6e")
const TRANSACTION = EvmTransactionHash.make("0x5b742dac0f3747de0d0196a04c4d821c8e086f06c4b98d024b08ae18ea39678e")
const REVERTED = EvmTransactionHash.make("0x94bb947f04a680590b0c639820e7c7552521a26b2fa424824984be66e5bcc39c")
const UNKNOWN = EvmTransactionHash.make(`0x${"0".repeat(63)}1`)
const BURN = EvmAddress.make("0x000000000000000000000000000000000000dead")
const USDC = EvmAddress.make("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48")
const OVERDRAWN = EvmHexData.make(`0xa9059cbb${BURN.slice(2).padStart(64, "0")}8${"0".repeat(63)}`)
const filter: EvmRpc.EvmLogsFilter = { addresses: [EUTBL, USTBL], fromBlock: FROM, toBlock: TO, topics: [TRANSFER] }

const expectPinnedLogs = (logs: ReadonlyArray<{ readonly address: string }>) => {
  expect(logs.filter((log) => log.address === USTBL)).toHaveLength(4)
  expect(logs.filter((log) => log.address === EUTBL)).toHaveLength(1)
  expect(logs[0]).toMatchObject({
    address: USTBL,
    blockNumber: FROM,
    logIndex: 1188,
    transactionIndex: 345,
    transactionHash: "0x5b742dac0f3747de0d0196a04c4d821c8e086f06c4b98d024b08ae18ea39678e",
    data: "0x0000000000000000000000000000000000000000000000000000000087c85fac"
  })
  expect(logs[4]).toMatchObject({
    address: EUTBL,
    blockNumber: TO,
    logIndex: 223,
    transactionHash: "0x612a8b9b05284bada2c9dbfe3f3b8031c23fe5b45af0f449c6062df9803cad14",
    data: "0x00000000000000000000000000000000000000000000000000000000002bc891"
  })
}

// a block of 8 transactions and 16 withdrawals
const SMALL = BigInt(26548835)
// a blob transaction, the only one of its sender in its block
const BLOB = EvmTransactionHash.make("0xabdc31aad8ccd70326feee855bada7ca2d3c466c6547d3d6bc608e26e13ae43a")
const BLOB_BLOCK = BigInt(26547426)
const BLOB_SENDER = EvmAddress.make("0xc94c243f8fb37223f3eb2f7961f7072602a51b8b")
// a WETH `withdraw`: the contract sends the ether to the caller in an internal call
const UNWRAP = EvmTransactionHash.make("0x2688825bc96a2aeeb5fae70db312a3ca1547f7ab5cacfc508f97bc543170f2a7")
const WETH = EvmAddress.make("0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2")
// Base: 2 deposits and 1 transaction, the only one of its sender in its block
const BASE_BLOCK = BigInt(65527490)
const BASE_SENDER = EvmAddress.make("0xef620a2b5cc8a1d0e573ff5209f79c8b14090908")
const one = BigInt(1)

describe("EvmRpc fixtures", () => {
  // Alchemy's free tier refuses the `debug` namespace with HTTP 400 and -32600, Infura with -32601
  it.effect("fixture: falls back from the endpoints without debug_traceTransaction", () => {
    const { run, served } = setup([
      { name: "alchemy", cases: ["chainId", "traceTransaction-unsupported"] },
      { name: "infura", cases: ["chainId", "traceTransaction-unsupported"] },
      { name: "drpc", cases: ["chainId", "traceTransaction"] }
    ])
    return run((rpc) => rpc.traceTransaction({ hash: UNWRAP })).pipe(Effect.map((trace) => {
      expect(trace).toMatchObject({
        type: "CALL",
        to: WETH,
        value: BigInt(0),
        input: expect.stringMatching(/^0x2e1a7d4d/u),
        calls: [{ type: "CALL", from: WETH, to: trace.from, value: BigInt("0xc4a801ceba2a3d"), input: "0x" }]
      })
      expect(served).toStrictEqual([
        "alchemy chainId",
        "alchemy traceTransaction-unsupported",
        "infura chainId",
        "infura traceTransaction-unsupported",
        "drpc chainId",
        "drpc traceTransaction"
      ])
    }))
  })

  it.effect("fixture: fails Rejected when no endpoint has debug_traceTransaction", () =>
    setup([
      { name: "alchemy", cases: ["chainId", "traceTransaction-unsupported"] },
      { name: "infura", cases: ["chainId", "traceTransaction-unsupported"] }
    ]).run((rpc) => Effect.flip(rpc.traceTransaction({ hash: UNWRAP }))).pipe(
      Effect.map((error) =>
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, endpoint: "infura", code: -32601 })
      )
    ))

  // a block number is read from the head first, an EIP-1898 hash is sent as is
  it.effect("fixture: drpc call and estimateGas at a block by number and by hash", () => {
    const { run, served } = setup([{
      name: "drpc",
      cases: [
        "chainId",
        "blockNumber",
        "call-at-number",
        "call-at-hash",
        "estimateGas-at-number",
        "estimateGas-at-hash"
      ]
    }])
    const decimals = { to: USDC, data: EvmHexData.make("0x313ce567") }
    const transfer = { from: FOUNDATION, to: BURN, value: one }
    return run((rpc) =>
      Effect.all([
        rpc.call({ ...decimals, blockNumber: FROM }),
        rpc.call({ ...decimals, blockHash: FROM_HASH }),
        rpc.estimateGas({ ...transfer, blockNumber: FROM }),
        rpc.estimateGas({ ...transfer, blockHash: FROM_HASH })
      ])
    ).pipe(Effect.map((results) => {
      const six = `0x${"6".padStart(64, "0")}`
      expect(results).toStrictEqual([six, six, BigInt(21000), BigInt(21000)])
      expect(served).toStrictEqual([
        "drpc chainId",
        "drpc blockNumber",
        "drpc call-at-number",
        "drpc call-at-hash",
        "drpc estimateGas-at-number",
        "drpc estimateGas-at-hash"
      ])
    }))
  })

  for (const provider of ["alchemy", "infura"]) {
    // the sender's balance moved by exactly the fee: its transaction is to itself and its only one in the block
    it.effect(`fixture: ${provider} Base block, receipts and total fee with the L1 fee`, () =>
      setup(
        [{
          name: provider,
          cases: [
            "chainId",
            "blockNumber",
            "getBlockByNumber-full",
            "getBlockReceipts",
            "getBalance-before",
            "getBalance-after"
          ]
        }],
        "Base",
        "fixtures/base/"
      ).run((rpc) =>
        Effect.gen(function*() {
          const block = yield* rpc.getBlockByNumber({ blockNumber: BASE_BLOCK, fullTransactions: true })
          const receipts = yield* rpc.getBlockReceipts({ blockNumber: BASE_BLOCK })
          const before = yield* rpc.getBalance({ address: BASE_SENDER, blockNumber: BASE_BLOCK - one })
          const after = yield* rpc.getBalance({ address: BASE_SENDER, blockNumber: BASE_BLOCK })
          expect(block.transactions.map((transaction) => transaction.type)).toStrictEqual(["0x7e", "0x7e", "0x2"])
          expect(block.transactions[2]).toMatchObject({ from: BASE_SENDER, to: BASE_SENDER, value: BigInt(0) })
          expect(block.withdrawals).toStrictEqual([])
          expect(receipts).toHaveLength(3)
          // the DA footprint in `blobGasUsed`, without a `blobGasPrice`
          expect(receipts[2]).toMatchObject({
            from: BASE_SENDER,
            l1Fee: BigInt("0x144aefe4d0"),
            blobGasUsed: BigInt(26492),
            l1GasUsed: "0xb31",
            daFootprintGasScalar: "0x94"
          })
          expect(receipts[2].blobGasPrice).toBeUndefined()
          expect(totalFee(receipts[2])).toBe(before - after)
          expect(totalFee(receipts[2])).toBe(BigInt("471542230402120"))
        })
      ))
  }

  it.effect("fixture: drpc Base block trace", () =>
    setup([{ name: "drpc", cases: ["chainId", "blockNumber", "traceBlockByNumber"] }], "Base", "fixtures/base/").run((
      rpc
    ) => rpc.traceBlockByNumber({ blockNumber: BASE_BLOCK })).pipe(
      Effect.map((traces) => {
        expect(traces).toHaveLength(3)
        expect(traces[2]).toMatchObject({
          txHash: "0xf430f627c8556ef0743626d02bb45be00d19e6df73982147c97f3c086fae8d85",
          result: { type: "CALL", from: BASE_SENDER, to: BASE_SENDER }
        })
      })
    ))

  for (const provider of ["alchemy", "infura"]) {
    it.effect(`fixture: ${provider} full block and its receipts`, () =>
      setup([{ name: provider, cases: ["chainId", "blockNumber-later", "getBlockByNumber-full", "getBlockReceipts"] }])
        .run((
          rpc
        ) =>
          Effect.gen(function*() {
            const block = yield* rpc.getBlockByNumber({ blockNumber: SMALL, fullTransactions: true })
            const receipts = yield* rpc.getBlockReceipts({ blockNumber: SMALL })
            expect(block.transactions).toHaveLength(8)
            expect(block.withdrawals).toHaveLength(16)
            expect(block.withdrawals?.[0]).toStrictEqual({
              index: expect.any(BigInt),
              validatorIndex: expect.any(BigInt),
              address: expect.stringMatching(/^0x[0-9a-f]{40}$/u),
              amount: expect.any(BigInt)
            })
            expect(block.miner).toMatch(/^0x[0-9a-f]{40}$/u)
            expect(block.transactions.map((transaction) => transaction.transactionIndex)).toStrictEqual([
              0,
              1,
              2,
              3,
              4,
              5,
              6,
              7
            ])
            expect(block.transactions[7]).toMatchObject({
              hash: "0x97ae0ef6947b84fb4e29ac76e0ff5b9dc6c38548780ed1e29712848a3010c6cd",
              from: "0xdadb0d80178819f2319190d340ce9a924f783711",
              to: "0xfeeeeee44046c3f61a8cc081e0918ef0de0a7ffc",
              blockNumber: SMALL,
              type: "0x2"
            })
            expect(receipts.map((receipt) => receipt.transactionHash)).toStrictEqual(
              block.transactions.map((transaction) => transaction.hash)
            )
            expect(receipts[7]).toMatchObject({
              gasUsed: BigInt(29022),
              effectiveGasPrice: BigInt("0x33322efa2"),
              cumulativeGasUsed: "0x3c2dcf",
              contractAddress: null
            })
            expect(totalFee(receipts[7])).toBe(BigInt(29022) * BigInt("0x33322efa2"))
          })
        ))

    // the sender's balance moved by exactly the fee: the transaction carries no value and is its only one in the block
    it.effect(`fixture: ${provider} blob receipt and its total fee`, () =>
      setup([{
        name: provider,
        cases: [
          "chainId",
          "blockNumber-later",
          "getTransactionReceipt-blob",
          "getBalance-before-blob",
          "getBalance-after-blob",
          "getTransactionCount-before-blob",
          "getTransactionCount-after-blob"
        ]
      }]).run((rpc) =>
        Effect.gen(function*() {
          const receipt = yield* rpc.getTransactionReceipt({ hash: BLOB })
          const at = (blockNumber: bigint) => ({ address: BLOB_SENDER, blockNumber })
          const before = yield* rpc.getBalance(at(BLOB_BLOCK - one))
          const after = yield* rpc.getBalance(at(BLOB_BLOCK))
          const sent = (yield* rpc.getTransactionCount(at(BLOB_BLOCK))) -
            (yield* rpc.getTransactionCount(at(BLOB_BLOCK - one)))
          expect(receipt).toMatchObject({
            blockNumber: BLOB_BLOCK,
            from: BLOB_SENDER,
            type: "0x3",
            blobGasUsed: BigInt(131072),
            blobGasPrice: BigInt(4926624)
          })
          expect(sent).toBe(one)
          expect(receipt === null ? null : totalFee(receipt)).toBe(before - after)
        })
      ))

    it.effect(`fixture: ${provider} chainId`, () =>
      setup([{ name: provider, cases: ["chainId"] }]).run((rpc) => rpc.chainId).pipe(
        Effect.map((chainId) => expect(chainId).toBe(EvmNetwork.make("Ethereum").chainId))
      ))

    it.effect(`fixture: ${provider} blockNumber`, () =>
      setup([{ name: provider, cases: ["chainId", "blockNumber"] }]).run((rpc) => rpc.blockNumber).pipe(
        // the head moves at each recording: only its position past the pinned range is stable
        Effect.map((head) => expect(head).toBeGreaterThan(TO))
      ))

    it.effect(`fixture: ${provider} getLogs`, () =>
      setup([{ name: provider, cases: ["chainId", "blockNumber", "getLogs"] }]).run((rpc) => rpc.getLogs(filter)).pipe(
        Effect.map(expectPinnedLogs)
      ))

    // the block of the first pinned log, which dates it: 2026-09-29T13:53:47Z
    it.effect(`fixture: ${provider} getBlockByNumber`, () =>
      setup([{ name: provider, cases: ["chainId", "blockNumber", "getLogs", "getBlockByNumber"] }]).run((rpc) =>
        Effect.gen(function*() {
          const [log] = yield* rpc.getLogs(filter)
          const block = yield* rpc.getBlockByNumber({ blockNumber: FROM })
          expect(block).toMatchObject({
            number: FROM,
            hash: log.blockHash,
            parentHash: "0x9a29e19559b5df89d0d79b7d8f093b8269189727882f27041089f845fafe4625",
            timestamp: BigInt(1790690027)
          })
          expect(new Date(Number(block.timestamp) * 1000).toISOString()).toBe("2026-09-29T13:53:47.000Z")
        })
      ))

    // a block past the last 128: both providers serve archive state
    it.effect(`fixture: ${provider} getBalance`, () =>
      setup([{ name: provider, cases: ["chainId", "blockNumber", "getBalance"] }]).run((rpc) =>
        rpc.getBalance({ address: FOUNDATION, blockNumber: FROM })
      ).pipe(Effect.map((wei) => expect(wei).toBe(BigInt("5774491790776062094343")))))

    it.effect(`fixture: ${provider} getTransactionByHash`, () =>
      setup([{ name: provider, cases: ["chainId", "getTransactionByHash", "getTransactionByHash-unknown"] }]).run((
        rpc
      ) =>
        Effect.gen(function*() {
          expect(yield* rpc.getTransactionByHash({ hash: TRANSACTION })).toMatchObject({
            hash: TRANSACTION,
            from: "0x923489cbb30f861fa60bae5c5c4e8e81bc13caf9",
            to: "0xbd6ad96f51e8d732811587468d0e2f9efa55f605",
            nonce: BigInt(5530),
            value: BigInt(0),
            input: expect.stringMatching(/^0xa1703954/u),
            gas: BigInt(167522),
            blockNumber: FROM,
            blockHash: "0xebffcdc425e4c9fad20245382350bcf847f91c1f2aff1f47342586fa20e2df6e",
            transactionIndex: 345
          })
          expect(yield* rpc.getTransactionByHash({ hash: UNKNOWN })).toBeNull()
        })
      ))

    it.effect(`fixture: ${provider} getTransactionReceipt`, () =>
      setup([{
        name: provider,
        cases: ["chainId", "getTransactionReceipt", "getTransactionReceipt-reverted", "getTransactionReceipt-unknown"]
      }]).run((rpc) =>
        Effect.gen(function*() {
          const receipt = yield* rpc.getTransactionReceipt({ hash: TRANSACTION })
          expect(receipt).toMatchObject({
            transactionHash: TRANSACTION,
            transactionIndex: 345,
            blockNumber: FROM,
            from: "0x923489cbb30f861fa60bae5c5c4e8e81bc13caf9",
            to: "0xbd6ad96f51e8d732811587468d0e2f9efa55f605",
            status: 1,
            gasUsed: BigInt(165045),
            effectiveGasPrice: BigInt(1031993887)
          })
          expect(receipt?.logs.map((log) => log.logIndex)).toContain(1188)
          expect(yield* rpc.getTransactionReceipt({ hash: REVERTED })).toMatchObject({
            blockNumber: FROM,
            status: 0,
            logs: []
          })
          expect(yield* rpc.getTransactionReceipt({ hash: UNKNOWN })).toBeNull()
        })
      ))

    // a contract older than EIP-161: its nonce is 0
    it.effect(`fixture: ${provider} getTransactionCount`, () =>
      setup([{ name: provider, cases: ["chainId", "getTransactionCount"] }]).run((rpc) =>
        rpc.getTransactionCount({ address: FOUNDATION, blockTag: "pending" })
      ).pipe(Effect.map((count) => expect(count).toBe(BigInt(0)))))

    it.effect(`fixture: ${provider} estimateGas`, () =>
      setup([{ name: provider, cases: ["chainId", "estimateGas"] }]).run((rpc) =>
        rpc.estimateGas({ from: FOUNDATION, to: BURN, value: BigInt(1) })
      ).pipe(Effect.map((gas) => expect(gas).toBe(BigInt(21000)))))

    // geth's code 3 carries the revert message: a call that reverts is Rejected
    it.effect(`fixture: ${provider} estimateGas-reverted`, () =>
      setup([{ name: provider, cases: ["chainId", "estimateGas-reverted"] }]).run((rpc) =>
        Effect.flip(rpc.estimateGas({ from: BURN, to: USDC, data: OVERDRAWN }))
      ).pipe(Effect.map((error) =>
        expect(error).toMatchObject({
          reason: { _tag: "Rejected" },
          code: 3,
          cause: { message: "execution reverted: ERC20: transfer amount exceeds balance" }
        })
      )))

    it.effect(`fixture: ${provider} call`, () =>
      setup([{ name: provider, cases: ["chainId", "call"] }]).run((rpc) =>
        rpc.call({ to: USDC, data: EvmHexData.make("0x313ce567"), blockTag: "latest" })
      ).pipe(Effect.map((data) => expect(data).toBe(`0x${"6".padStart(64, "0")}`))))

    it.effect(`fixture: ${provider} call-reverted`, () =>
      setup([{ name: provider, cases: ["chainId", "call-reverted"] }]).run((rpc) =>
        Effect.flip(rpc.call({ from: BURN, to: USDC, data: OVERDRAWN, blockTag: "latest" }))
      ).pipe(Effect.map((error) =>
        expect(error).toMatchObject({
          reason: { _tag: "Rejected" },
          code: 3,
          cause: { message: "execution reverted: ERC20: transfer amount exceeds balance" }
        })
      )))

    // read at the head of each recording: only the shape is stable
    it.effect(`fixture: ${provider} feeHistory`, () =>
      setup([{ name: provider, cases: ["chainId", "feeHistory"] }]).run((rpc) =>
        rpc.feeHistory({ blockCount: 4, newestBlock: "latest", rewardPercentiles: [25, 75] })
      ).pipe(Effect.map((fees) => {
        expect(fees.oldestBlock).toBeGreaterThan(TO)
        expect(fees.baseFeePerGas).toHaveLength(5)
        expect(fees.gasUsedRatio).toHaveLength(4)
        expect(fees.reward?.map((block) => block.length)).toStrictEqual([2, 2, 2, 2])
      })))

    it.effect(`fixture: ${provider} invalid-params`, () =>
      setup([{ name: provider, cases: ["chainId", "blockNumber", "invalid-params"] }]).run((rpc) =>
        Effect.flip(rpc.getLogs({ ...filter, topics: [[EvmHexData.make("0xab")]] }))
      ).pipe(Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: -32602 }))))

    // HTTP 401: Alchemy's JSON-RPC -32600 body is Rejected, Infura's text body is Unavailable
    it.effect(`fixture: ${provider} invalid-key`, () =>
      setup([{ name: provider, cases: ["invalid-key"] }]).run((rpc) => Effect.flip(rpc.chainId)).pipe(
        Effect.map((error) =>
          expect(error).toMatchObject(
            provider === "alchemy"
              ? { reason: { _tag: "Rejected" }, code: -32600 }
              : { reason: { _tag: "Unavailable", status: 401 }, code: 401 }
          )
        )
      ))

    // the provider's own reply (Alchemy -32602 "block range extends beyond current head block", Infura an empty `[]`)
    // is never requested: the head guard fails Lagging first
    it.effect(`fixture: ${provider} getLogs-beyond-head`, () => {
      const { run, served } = setup([{ name: provider, cases: ["chainId", "blockNumber", "getLogs-beyond-head"] }])
      return run((rpc) =>
        Effect.flip(rpc.getLogs({ ...filter, fromBlock: BigInt(0xfffffff6), toBlock: BigInt(0xffffffff) }))
      )
        .pipe(Effect.map((error) => {
          expect(error).toMatchObject({ reason: { _tag: "Lagging" }, method: "eth_getLogs" })
          expect(served).toStrictEqual([`${provider} chainId`, `${provider} blockNumber`])
        }))
    })
  }

  // Alchemy answers HTTP 400 (-32600 "Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block
  // range..."): Rejected by its code, a limit another endpoint may not have, so the call falls back without retries
  it.effect("fixture: alchemy getLogs-range-too-large", () =>
    setup([{ name: "alchemy", cases: ["chainId", "blockNumber", "getLogs-range-too-large"] }]).run((rpc) =>
      Effect.flip(rpc.getLogs({ ...filter, fromBlock: TO - BigInt(10009) }))
    ).pipe(Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: -32600 }))))

  // Infura answers HTTP 200 -32602 "range 10009 exceeds limit of 10000", a plan limit another endpoint may not have:
  // Rejected falls back. The replay matches on params and only the wide range has recorded refusals, so Alchemy's
  // HTTP 400 for that range is the next reply: the fallback reaching it is the point
  it.effect("fixture: infura getLogs-range-too-large falls back to alchemy", () => {
    const { run, served } = setup([
      { name: "infura", cases: ["chainId", "blockNumber", "getLogs-range-too-large"] },
      { name: "alchemy", cases: ["chainId", "blockNumber", "getLogs-range-too-large"] }
    ])
    return run((rpc) => Effect.flip(rpc.getLogs({ ...filter, fromBlock: TO - BigInt(10009) }))).pipe(
      Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: -32600, endpoint: "alchemy" })
        expect(error.cause).toMatchObject({
          errors: [{ reason: { _tag: "Rejected" }, code: -32602, endpoint: "infura" }, {}]
        })
        expect(served).toStrictEqual([
          "infura chainId",
          "infura blockNumber",
          "infura getLogs-range-too-large",
          "alchemy chainId",
          "alchemy blockNumber",
          "alchemy getLogs-range-too-large"
        ])
      })
    )
  })

  // bad params are Rejected by every endpoint: one request each, then the last endpoint's error
  it.effect("fixture: alchemy invalid-params falls back to infura invalid-params", () => {
    const { run, served } = setup([
      { name: "alchemy", cases: ["chainId", "blockNumber", "invalid-params"] },
      { name: "infura", cases: ["chainId", "blockNumber", "invalid-params"] }
    ])
    return run((rpc) => Effect.flip(rpc.getLogs({ ...filter, topics: [[EvmHexData.make("0xab")]] }))).pipe(
      Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, code: -32602, endpoint: "infura" })
        expect(served).toStrictEqual([
          "alchemy chainId",
          "alchemy blockNumber",
          "alchemy invalid-params",
          "infura chainId",
          "infura blockNumber",
          "infura invalid-params"
        ])
      })
    )
  })

  it.effect("fixture: alchemy invalid-key falls back to infura getLogs", () => {
    const { run, served } = setup([
      { name: "alchemy", cases: ["invalid-key"] },
      { name: "infura", cases: ["chainId", "blockNumber", "getLogs"] }
    ])
    return run((rpc) => rpc.getLogs(filter)).pipe(Effect.map((logs) => {
      expectPinnedLogs(logs)
      expect(served).toStrictEqual(["alchemy invalid-key", "infura chainId", "infura blockNumber", "infura getLogs"])
    }))
  })
})
