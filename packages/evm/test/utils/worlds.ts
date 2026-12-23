// The worlds of the behaviour stories on a real EVM node: Anvil and go-ethereum in dev mode. Both run the real
// `TransactionWorkflow` over `EvmSubmission`, for a new funded account per story, and differ by the node's own
// methods. They run with `ANVIL_RPC_URL` and `GETH_RPC_URL`, and are skipped otherwise.
//
// go-ethereum starts with
// `geth --dev --dev.period 1000000000 --http --http.api eth,net,web3,debug,txpool,testing,miner`: the period keeps it
// from producing a block by itself.
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
import * as Executions from "@effect-blockchain/workflow/test/stories/Executions"
import * as World from "@effect-blockchain/workflow/test/stories/World"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import { generatePrivateKey } from "viem/accounts"
import { TO } from "./anvil.ts"

const gwei = (value: number) => BigInt(value) * BigInt(1_000_000_000)

const hex = (value: bigint) => `0x${value.toString(16)}`

const percentOf = (value: bigint, percent: number) => value * BigInt(Math.round(percent)) / BigInt(100)

// 100 ether
const BALANCE = hex(BigInt(100) * BigInt(10) ** BigInt(18))

// what the fee strategy of the relayer answers when a session opens
const MARKET: EvmRelayer.EvmFees = { maxFeePerGas: gwei(10), maxPriorityFeePerGas: gwei(1) }

type Call = <A = unknown>(method: string, params: ReadonlyArray<Schema.Json>) => Effect.Effect<A>

// A method of the node outside `EvmRpc`. A JSON-RPC error is a defect: a story cannot go on without the node
const callOf = (url: string): Call => (method, params) =>
  Effect.promise(async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
    const body = await response.json() as { readonly result?: unknown; readonly error?: { readonly message: string } }
    if (body.error !== undefined) throw new Error(`${method}: ${body.error.message}`)
    return body.result as never
  })

// what differs between two nodes
interface Node {
  readonly name: string
  readonly url: string
  readonly network: EvmNetwork.EvmNetworkInput
  // `ManualBlocks`: stops the block production of the node and puts its fee floor back, before a story
  readonly hold: Effect.Effect<void>
  // gives the node back to the suites that share it, after a story
  readonly restore: Effect.Effect<void>
  readonly fund: (address: EvmAddress) => Effect.Effect<void>
  readonly produceBlock: Effect.Effect<void>
  readonly dropFromPool: (attempt: EvmSubmission.EvmAttempt) => Effect.Effect<void>
  // answers the fees a transaction now needs to enter a block
  readonly raiseMinimumFee: (paid: EvmRelayer.EvmFees, percent: number) => Effect.Effect<EvmRelayer.EvmFees>
  readonly reorganise: Effect.Effect<void>
}

// Both nodes hold their blocks, show their pool and take every method the stories need. What they lack comes from the
// chain and from `EvmSubmission`
const declaration = World.declare({
  lane: "Counter",
  present: [
    "ManualBlocks",
    "VisiblePool",
    "ReplaceByFee",
    "FillSequence",
    "DropFromPool",
    "RaiseMinimumFee",
    "Reorganise",
    "WithholdBroadcast",
    "RefuseBroadcast",
    "FailAtPrepare",
    "ForeignTransaction"
  ],
  absent: {
    Expiry: "an EVM transaction carries no expiry: it is valid until its nonce is used",
    RefuseBroadcastForGood: "`EvmSubmission.isFinal` accepts no error of `broadcast`",
    FailInBlock: "a transfer between two accounts cannot fail in its block: this world deploys no contract"
  }
})

// Anvil 1.9.0: https://getfoundry.sh/anvil/reference
const anvil = (url: string): Node => {
  const call = callOf(url)
  const baseFee = (fee: bigint) => call("anvil_setNextBlockBaseFeePerGas", [hex(fee)])
  return {
    name: "Anvil",
    url,
    network: "Anvil",
    hold: Effect.all([call("evm_setAutomine", [false]), call("anvil_dropAllTransactions", []), baseFee(gwei(1))]),
    restore: Effect.all([call("anvil_dropAllTransactions", []), baseFee(gwei(1)), call("evm_setAutomine", [true])]),
    fund: (address) => call("anvil_setBalance", [address, BALANCE]),
    produceBlock: call("evm_mine", []),
    dropFromPool: ({ hash }) => call("anvil_dropTransaction", [hash]),
    // The base fee of the next block rises above the fee cap of what was paid. Anvil evicts at that block the pool
    // transactions whose fee cap is under it
    raiseMinimumFee: (paid, percent) => {
      const fee = percentOf(paid.maxFeePerGas, percent)
      return Effect.as(baseFee(fee), {
        maxFeePerGas: fee * BigInt(2) + paid.maxPriorityFeePerGas,
        maxPriorityFeePerGas: paid.maxPriorityFeePerGas
      })
    },
    // the last block is replaced by an empty one, and its transactions do not return to the pool
    reorganise: call("anvil_reorg", [1, []])
  }
}

const ZERO_32 = `0x${"00".repeat(32)}`

// the lowest priority fee the block producer of `geth --dev` takes when `--miner.gasprice` is not given
const GETH_MINIMUM_TIP = BigInt(1)

// go-ethereum 1.17.12 in dev mode: https://github.com/ethereum/go-ethereum/blob/v1.17.12/eth/catalyst/api_testing.go
const geth = (url: string): Node => {
  const call = callOf(url)
  const minimumTip = (tip: bigint) => call("miner_setGasPrice", [hex(tip)])
  const produceBlock = Effect.gen(function*() {
    const head = yield* call<{ readonly timestamp: string; readonly slotNumber?: string }>(
      "eth_getBlockByNumber",
      ["latest", false]
    )
    // `null` for the transactions takes them from the pool. `slotNumber` is mandatory on the fork of the dev chain
    yield* call("testing_commitBlockV1", [{
      timestamp: hex(BigInt(head.timestamp) + BigInt(1)),
      prevRandao: ZERO_32,
      suggestedFeeRecipient: `0x${"00".repeat(20)}`,
      withdrawals: [],
      parentBeaconBlockRoot: ZERO_32,
      slotNumber: hex(BigInt(head.slotNumber ?? "0x0") + BigInt(1))
    }, null])
  })
  return {
    name: "go-ethereum",
    url,
    // the chain ID of `geth --dev`
    network: { name: "GethDev", chainId: EvmNetwork.EvmChainId.make(1337), confirmations: 0 },
    hold: minimumTip(GETH_MINIMUM_TIP),
    restore: minimumTip(GETH_MINIMUM_TIP),
    fund: (address) =>
      Effect.gen(function*() {
        // the account `geth --dev` funds and keeps unlocked
        const [developer] = yield* call<ReadonlyArray<string>>("eth_accounts", [])
        yield* call("eth_sendTransaction", [{ from: developer!, to: address, value: BALANCE }])
        yield* produceBlock
      }),
    produceBlock,
    // go-ethereum has no method that drops one transaction. Raising the minimum priority fee of the block producer
    // evicts every pool transaction that pays less (`SetGasTip`, `core/txpool/legacypool/legacypool.go`): the fee
    // goes one wei above the one of the attempt, then back
    dropFromPool: ({ fees }) =>
      Effect.andThen(minimumTip(fees.maxPriorityFeePerGas + BigInt(1)), minimumTip(GETH_MINIMUM_TIP)),
    // The base fee cannot be set: the minimum priority fee is raised instead, which evicts at once the pool
    // transactions that pay less
    raiseMinimumFee: (paid, percent) => {
      const fees = {
        maxFeePerGas: percentOf(paid.maxFeePerGas, percent),
        maxPriorityFeePerGas: percentOf(paid.maxPriorityFeePerGas, percent)
      }
      return Effect.as(minimumTip(fees.maxPriorityFeePerGas), fees)
    },
    // `debug_setHead` removes the last block with its receipts and does not put its transactions back in the pool
    reorganise: Effect.gen(function*() {
      const head = BigInt(yield* call<string>("eth_blockNumber", []))
      yield* call("debug_setHead", [hex(head - BigInt(1))])
    })
  }
}

// waits in real time
const until = () => (what: string, condition: Effect.Effect<boolean>) =>
  condition.pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("20 millis") }),
    Effect.timeoutOrElse({
      duration: "20 seconds",
      orElse: () => Effect.die(new Error(`${what} did not come within 20 seconds`))
    }),
    Effect.asVoid
  )

const answerOf = (error: EvmSubmission.EvmSubmissionError): Exclude<World.Answer, "Accepted"> => {
  if (error._tag !== "EvmBroadcastError") return "Refused"
  switch (error.reason._tag) {
    case "ReplacementUnderpriced":
    case "FeeTooLow":
      return error.reason._tag
    case "InvalidNonce":
      return "InvalidSequence"
    default:
      return "Refused"
  }
}

const open = (node: Node) =>
  Effect.fnUntraced(function*(options: World.Options = {}) {
    const signer = yield* Effect.orDie(EvmSigner.fromPrivateKey({ key: Redacted.make(generatePrivateKey()) }))
    yield* Effect.acquireRelease(node.hold, () => node.restore)
    yield* node.fund(signer.address)
    // what the fee strategy answers: a raise of the minimum fee of the node moves it
    const market = { current: MARKET }
    const chain = yield* Layer.build(
      EvmRelayer.layer({ confirmations: options.confirmations ?? 0, fees: () => market.current }).pipe(
        Layer.provideMerge(
          EvmRpc.layer({ network: node.network, endpoints: [{ name: node.name, url: Redacted.make(node.url) }] })
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.orDie
      )
    )
    const { feeCapPercent, ...policy } = options.policy ?? {}
    // Each key transfers its own amount: two keys signing the same call at the same nonce, one after the other, would
    // sign the same transaction
    const amounts = new Map<string, bigint>()
    const amountOf = (key: string) => {
      const amount = amounts.get(key) ?? BigInt(amounts.size + 1)
      amounts.set(key, amount)
      return amount
    }
    // another process signs with the same key at `nonce`, for another amount
    const rival = Effect.fnUntraced(
      function*(name: string, nonce: bigint, gas: bigint, fees: EvmRelayer.EvmFees) {
        const relayer = yield* EvmRelayer.EvmRelayer
        const rpc = yield* EvmRpc.EvmRpc
        const signed = yield* relayer.sign({ signer, to: TO, value: amountOf(name), nonce, gas, fees })
        return yield* rpc.sendRawTransaction({ signed: signed.signed })
      },
      Effect.orDie,
      Effect.provide(chain)
    )
    const executions = yield* Executions.make({
      name: "EvmTransfers",
      submission: EvmSubmission.make({ signer, network: node.network }),
      policy: yield* Effect.orDie(Submission.makePolicy({
        rebroadcastAfter: "1 hour",
        replaceAfter: "1 hour",
        ...policy,
        feeCap: feeCapPercent === undefined ? undefined : percentOf(MARKET.maxFeePerGas, feeCapPercent)
      })),
      pollInterval: "50 millis",
      retry: Schedule.spaced("50 millis"),
      isFinal: EvmSubmission.isFinal,
      // a transfer of ten times the balance of the account is one the node refuses to estimate
      intentOf: (key, intent): EvmSubmission.EvmIntent => ({
        to: TO,
        value: intent === "FailsAtPrepare" ? BigInt(BALANCE) * BigInt(10) : amountOf(key)
      }),
      attemptOf: ({ fees, hash, nonce }) => ({ hash, sequence: nonce, fee: fees.maxFeePerGas }),
      answerOf,
      refusals: {
        retryable: new EvmRpc.EvmRpcError({
          reason: new JsonRpc.Unavailable({}),
          method: "eth_sendRawTransaction",
          endpoint: node.name,
          cause: "a broadcast the story makes fail"
        })
      },
      layer: Layer.succeedContext(chain),
      until
    })
    return {
      ...executions,
      produceBlock: node.produceBlock,
      dropFromPool: (attempt) => Effect.suspend(() => node.dropFromPool(executions.raw(attempt))),
      raiseMinimumFee: (percent) =>
        Effect.map(node.raiseMinimumFee(MARKET, percent), (fees) => {
          market.current = fees
        }),
      reorganise: node.reorganise,
      outbid: (key, percent) =>
        Effect.suspend(() => {
          const attempts = executions.attempts(key)
          const last = attempts[attempts.length - 1]
          if (last === undefined) return Effect.die(new Error(`no attempt was signed for ${key}`))
          const { fees, gas, nonce } = executions.raw(last)
          return rival(`rival of ${key}`, nonce, gas, {
            maxFeePerGas: percentOf(fees.maxFeePerGas, percent),
            maxPriorityFeePerGas: percentOf(fees.maxPriorityFeePerGas, percent)
          })
        }),
      passValidity: () => World.lacking("Expiry"),
      // the attempts of the key are withheld, so the node holds no transaction at the nonce
      useSequence: (key) =>
        Effect.suspend(() => {
          const [first] = executions.attempts(key)
          if (first === undefined) return Effect.die(new Error(`no attempt was signed for ${key}`))
          const { gas, nonce } = executions.raw(first)
          return Effect.andThen(rival(`foreign at the nonce of ${key}`, nonce, gas, market.current), node.produceBlock)
        })
    } satisfies World.Session
  })

const definitionOf = (node: (url: string) => Node, variable: string): World.Definition => {
  const url = process.env[variable] ?? ""
  const { name } = node(url)
  return {
    name,
    ...declaration,
    live: true,
    disabled: url === "" ? `${variable} is not set` : undefined,
    layer: Layer.succeed(World.World, World.World.of({ name, ...declaration, open: open(node(url)) }))
  }
}

export const anvilWorld: World.Definition = definitionOf(anvil, "ANVIL_RPC_URL")

export const gethWorld: World.Definition = definitionOf(geth, "GETH_RPC_URL")
