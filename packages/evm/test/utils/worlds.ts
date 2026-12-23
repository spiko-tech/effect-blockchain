// The worlds of the behaviour stories on a real EVM node. Each runs the real `TransactionWorkflow` over
// `EvmSubmission`, for a new funded account per story, and differs by the methods of its node. A world runs when its
// environment variable is set, and is skipped otherwise.
//
// | world       | variable            | node                                                                        |
// | ----------- | ------------------- | --------------------------------------------------------------------------- |
// | Anvil       | `ANVIL_RPC_URL`     | `anvil`                                                                     |
// | go-ethereum | `GETH_RPC_URL`      | `geth --dev --dev.period 1000000000 --http.api eth,debug,txpool,testing,miner` |
// | reth        | `RETH_RPC_URL`      | `reth node --chain dev --http.api eth,debug,txpool,testing,admin`           |
// | Bor         | `BOR_RPC_URL`       | `bor server --dev --dev.period 2 --http.api eth,debug,txpool,miner`         |
// | Nitro       | `NITRO_RPC_URL`     | `nitro --dev --http.api=net,web3,eth,debug`                                 |
// | Etherlink   | `ETHERLINK_RPC_URL` | `octez-evm-node run sandbox --time-between-blocks none --fund <faucet>`     |
//
// go-ethereum and reth produce a block when the story commits one: the period of go-ethereum, and reth without
// `--dev`, keep them from producing a block by themselves. Bor has no such method and seals a block every period.
// Bor also needs `BOR_KEYSTORE`, the content of the key file of its developer account, and Etherlink
// `ETHERLINK_PRIVATE_RPC_URL`, the private server that has `produceBlock`.
import * as Submission from "@effect-blockchain/core/Submission"
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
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
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import { createDecipheriv, scryptSync } from "node:crypto"
import { generatePrivateKey } from "viem/accounts"
import { TO } from "./anvil.ts"

const gwei = (value: number) => BigInt(value) * BigInt(1_000_000_000)

const hex = (value: bigint) => `0x${value.toString(16)}`

const percentOf = (value: bigint, percent: number) => value * BigInt(Math.round(percent)) / BigInt(100)

const ether = (value: number) => BigInt(value) * BigInt(10) ** BigInt(18)

// what the fee strategy of the relayer answers when a session opens
export const MARKET: EvmRelayer.EvmFees = { maxFeePerGas: gwei(10), maxPriorityFeePerGas: gwei(1) }

// what a faucet pays, above the market of every story
const FAUCET_FEES: EvmRelayer.EvmFees = { maxFeePerGas: gwei(100), maxPriorityFeePerGas: gwei(30) }

// The first account of the mnemonic `test test test test test test test test test test test junk`, which Anvil and
// the dev chain of reth fund: https://getfoundry.sh/anvil/overview
const JUNK_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

// An account made for the sandbox of Etherlink, which starts it with `--fund` and this address. The option credits an
// account the network does not know yet, and leaves the balance of one it knows, as the junk account on the shadownet
const ETHERLINK_FAUCET_KEY = "0x42450c5720f1ae60ddeb6534fcc8330e3e3aadfc7bc54b868e957fda57f8a3c6"
export const ETHERLINK_FAUCET = "0x2cE83785eA09C1E9Bb01aA17e2D88E97B5e70957"

// the account `nitro --dev` funds: https://docs.arbitrum.io/run-arbitrum-node/run-nitro-dev-node
const NITRO_DEV_KEY = "0xb6b15c8cb491557369f3c7d2c287b053eb229daa9c22138887752191c9520659"
const NITRO_DEV_ADDRESS = Schema.decodeSync(EvmAddress)("0x3f1Eae7D46d88F08fc2F8ed27FCb2AB183EB2d0E")

export type Call = <A = unknown>(method: string, params: Schema.Json) => Effect.Effect<A>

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

// waits for a condition of the node, for at most 30 seconds
const awaiting = (what: string, condition: Effect.Effect<boolean>) =>
  condition.pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("50 millis") }),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.die(new Error(`${what} did not come within 30 seconds`))
    }),
    Effect.asVoid
  )

// What differs between two nodes. A capability the node lacks has no method here and a reason in `absent`
interface Node {
  readonly name: string
  readonly url: string
  readonly network: EvmNetwork.EvmNetworkInput
  readonly capabilities: ReadonlySet<World.Capability>
  readonly absent: Partial<Record<World.Capability, string>>
  // what each account of a story receives, 100 ether by default
  readonly balance?: bigint | undefined
  // Stops the block production of the node and puts its fee floor back, before a story
  readonly hold: Effect.Effect<void>
  // gives the node back to the suites that share it, after a story
  readonly restore: Effect.Effect<void>
  readonly fund: (address: EvmAddress, value: bigint) => Effect.Effect<void>
  readonly produceBlock: Effect.Effect<void>
  readonly dropFromPool: (attempt: EvmSubmission.EvmAttempt) => Effect.Effect<void>
  // answers the fees a transaction now needs to enter a block
  readonly raiseMinimumFee: (paid: EvmRelayer.EvmFees, percent: number) => Effect.Effect<EvmRelayer.EvmFees>
  readonly reorganise: Effect.Effect<void>
}

const lacks = (name: string, capability: World.Capability) =>
  Effect.die(new Error(`${name} lacks ${capability}: the story must list it in \`requires\``))

const chainOf = (node: Pick<Node, "name" | "url" | "network">, options: Parameters<typeof EvmRelayer.layer>[0]) =>
  EvmRelayer.layer(options).pipe(
    Layer.provideMerge(
      EvmRpc.layer({ network: node.network, endpoints: [{ name: node.name, url: Redacted.make(node.url) }] })
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.orDie
  )

// Transfers from the account of `key`, which the node funds at its genesis, with the relayer of the node: it reads
// the nonce and estimates the gas. It answers once the node has taken the transaction
const faucetOf = (node: Pick<Node, "name" | "url" | "network">, key: () => string) =>
  Effect.fnUntraced(
    function*(to: EvmAddress, value: bigint) {
      const signer = yield* EvmSigner.fromPrivateKey({ key: Redacted.make(key()) })
      const relayer = yield* EvmRelayer.EvmRelayer
      const { signed } = yield* relayer.sign({ signer, to, value })
      yield* relayer.broadcast({ signed })
    },
    Effect.orDie,
    Effect.provide(chainOf(node, { fees: () => FAUCET_FEES }))
  )

const funded = (call: Call, address: EvmAddress) =>
  awaiting(
    `the funds of ${address}`,
    Effect.map(call<string>("eth_getBalance", [address, "latest"]), (balance) => BigInt(balance) > BigInt(0))
  )

const every: ReadonlySet<World.Capability> = new Set(World.capabilities)

// Anvil 1.9.0: https://getfoundry.sh/anvil/reference
const anvil = (url: string): Node => {
  const call = callOf(url)
  const baseFee = (fee: bigint) => call("anvil_setNextBlockBaseFeePerGas", [hex(fee)])
  return {
    name: "Anvil",
    url,
    network: "Anvil",
    capabilities: every,
    absent: {},
    hold: Effect.all([call("evm_setAutomine", [false]), call("anvil_dropAllTransactions", []), baseFee(gwei(1))]),
    restore: Effect.all([call("anvil_dropAllTransactions", []), baseFee(gwei(1)), call("evm_setAutomine", [true])]),
    fund: (address, value) => call("anvil_setBalance", [address, hex(value)]),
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

// Commits one block with what the pool holds, on go-ethereum and on reth:
// https://github.com/ethereum/go-ethereum/blob/v1.17.12/eth/catalyst/api_testing.go
const commitBlock = (call: Call) =>
  Effect.gen(function*() {
    const head = yield* call<{ readonly timestamp: string; readonly slotNumber?: string }>(
      "eth_getBlockByNumber",
      ["latest", false]
    )
    // `null` for the transactions takes them from the pool. `slotNumber` is mandatory on the fork of the dev chain of
    // go-ethereum, and unknown to the one of reth
    yield* call("testing_commitBlockV1", [{
      timestamp: hex(BigInt(head.timestamp) + BigInt(1)),
      prevRandao: ZERO_32,
      suggestedFeeRecipient: `0x${"00".repeat(20)}`,
      withdrawals: [],
      parentBeaconBlockRoot: ZERO_32,
      ...(head.slotNumber === undefined ? {} : { slotNumber: hex(BigInt(head.slotNumber) + BigInt(1)) })
    }, null])
  })

// the lowest priority fee the block producer of `geth --dev` takes when `--miner.gasprice` is not given
const GETH_MINIMUM_TIP = BigInt(1)

// go-ethereum 1.17.12 in dev mode
const geth = (url: string): Node => {
  const call = callOf(url)
  const minimumTip = (tip: bigint) => call("miner_setGasPrice", [hex(tip)])
  const produceBlock = commitBlock(call)
  return {
    name: "go-ethereum",
    url,
    // the chain ID of `geth --dev`
    network: { name: "GethDev", chainId: EvmNetwork.EvmChainId.make(1337), confirmations: 0 },
    capabilities: every,
    absent: {},
    hold: minimumTip(GETH_MINIMUM_TIP),
    restore: minimumTip(GETH_MINIMUM_TIP),
    fund: (address, value) =>
      Effect.gen(function*() {
        // the account `geth --dev` funds and keeps unlocked
        const [developer] = yield* call<ReadonlyArray<string>>("eth_accounts", [])
        yield* call("eth_sendTransaction", [{ from: developer!, to: address, value: hex(value) }])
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

// reth 2.12.1 on its dev chain, without `--dev`: nothing produces a block but `testing_commitBlockV1`
const reth = (url: string): Node => {
  const call = callOf(url)
  const name = "reth"
  const network = { name: "RethDev", chainId: EvmNetwork.EvmChainId.make(1337), confirmations: 0 }
  const produceBlock = commitBlock(call)
  const faucet = faucetOf({ name, url, network }, () => JUNK_KEY)
  return {
    name,
    url,
    network,
    capabilities: new Set(["VisiblePool", "ReplaceByFee", "FillSequence", "DropFromPool"]),
    absent: {
      RaiseMinimumFee: "reth has no method that sets the base fee or the minimum priority fee: miner_setGasPrice " +
        "answers false",
      Reorganise: "debug_setHead of reth answers null and keeps the head"
    },
    hold: Effect.void,
    restore: Effect.void,
    fund: (address, value) =>
      Effect.andThen(faucet(address, value), Effect.andThen(produceBlock, funded(call, address))),
    produceBlock,
    // reth has no method that drops one transaction: `admin_clearTxpool` empties the pool, which holds the
    // transactions of one story
    dropFromPool: () => call("admin_clearTxpool", []),
    raiseMinimumFee: () => lacks(name, "RaiseMinimumFee"),
    reorganise: lacks(name, "Reorganise")
  }
}

// Bor's default `txpool.pricelimit` and `miner.gasprice`
export const BOR_MINIMUM_TIP = gwei(25)

// The private key of a go-ethereum key file with an empty passphrase (Web3 Secret Storage, scrypt and aes-128-ctr):
// https://ethereum.org/en/developers/docs/data-structures-and-encoding/web3-secret-storage/
const Keystore = Schema.fromJsonString(Schema.Struct({
  crypto: Schema.Struct({
    ciphertext: Schema.String,
    cipherparams: Schema.Struct({ iv: Schema.String }),
    kdfparams: Schema.Struct({
      dklen: Schema.Number,
      n: Schema.Number,
      p: Schema.Number,
      r: Schema.Number,
      salt: Schema.String
    })
  })
}))

const keyOf = (keystore: string): string => {
  const { ciphertext, cipherparams, kdfparams } = Schema.decodeUnknownSync(Keystore)(keystore).crypto
  const derived = scryptSync("", Buffer.from(kdfparams.salt, "hex"), kdfparams.dklen, {
    N: kdfparams.n,
    r: kdfparams.r,
    p: kdfparams.p,
    // scrypt needs 128 * N * r bytes, 256 MiB for the key file of Bor
    maxmem: 256 * kdfparams.n * kdfparams.r
  })
  const decipher = createDecipheriv("aes-128-ctr", derived.subarray(0, 16), Buffer.from(cipherparams.iv, "hex"))
  return `0x${Buffer.concat([decipher.update(Buffer.from(ciphertext, "hex")), decipher.final()]).toString("hex")}`
}

// Bor 2.13.2 in dev mode. It has neither `eth_accounts` nor a method that produces a block: its developer account is
// read from its key file, and a block is sealed every period with the transactions the pool held one period before
const bor = (url: string, keystore = process.env.BOR_KEYSTORE ?? ""): Node => {
  const call = callOf(url)
  const name = "Bor"
  const network = { name: "BorDev", chainId: EvmNetwork.EvmChainId.make(1337), confirmations: 0 }
  const minimumTip = (tip: bigint) => call("miner_setGasPrice", [hex(tip)])
  let key: string | undefined
  const faucet = faucetOf({ name, url, network }, () => key ??= keyOf(keystore))
  const head = Effect.map(call<string>("eth_blockNumber", []), BigInt)
  // the block sealed next was built before the call: the one after it takes what the pool holds now
  const produceBlock = Effect.gen(function*() {
    const from = yield* head
    yield* awaiting("two blocks of Bor", Effect.map(head, (number) => number >= from + BigInt(2)))
  })
  return {
    name,
    url,
    network,
    capabilities: new Set(["VisiblePool", "ReplaceByFee", "FillSequence", "DropFromPool", "RaiseMinimumFee"]),
    absent: {
      Reorganise: "Bor seals a block every period: a block removed with debug_setHead is replaced before the story " +
        "reads the chain"
    },
    // the stories pay a priority fee of 1 gwei, under the 25 gwei Bor asks for by default
    hold: minimumTip(BigInt(1)),
    restore: minimumTip(BOR_MINIMUM_TIP),
    fund: (address, value) => Effect.andThen(faucet(address, value), funded(call, address)),
    produceBlock,
    // as on go-ethereum
    dropFromPool: ({ fees }) =>
      Effect.andThen(minimumTip(fees.maxPriorityFeePerGas + BigInt(1)), minimumTip(BigInt(1))),
    raiseMinimumFee: (paid, percent) => {
      const fees = {
        maxFeePerGas: percentOf(paid.maxFeePerGas, percent),
        maxPriorityFeePerGas: percentOf(paid.maxPriorityFeePerGas, percent)
      }
      return Effect.as(minimumTip(fees.maxPriorityFeePerGas), fees)
    },
    reorganise: lacks(name, "Reorganise")
  }
}

// Nitro 3.13.0 in dev mode: the sequencer puts a transaction in a block before it answers `eth_sendRawTransaction`
const nitro = (url: string): Node => {
  const name = "Nitro"
  // the chain ID of `nitro --dev`
  const network = { name: "NitroDev", chainId: EvmNetwork.EvmChainId.make(412346), confirmations: 0 }
  const faucet = faucetOf({ name, url, network }, () => NITRO_DEV_KEY)
  const sequenced = "the Nitro sequencer puts a transaction in a block before it answers the broadcast, and has no pool"
  return {
    name,
    url,
    network,
    capabilities: new Set(["FillSequence"]),
    absent: {
      VisiblePool: sequenced,
      ReplaceByFee: sequenced,
      DropFromPool: sequenced,
      RaiseMinimumFee: "the dev node has no method that sets its base fee",
      Reorganise: "the dev node has no method that removes a block"
    },
    // the dev account holds 1000 ether, and a transfer costs up to 0.2 ether on a new chain
    balance: ether(10),
    hold: Effect.void,
    restore: Effect.void,
    fund: (address, value) => Effect.andThen(faucet(address, value), funded(callOf(url), address)),
    // a block exists only for a transaction: the faucet sends itself nothing
    produceBlock: faucet(NITRO_DEV_ADDRESS, BigInt(0)),
    dropFromPool: () => lacks(name, "DropFromPool"),
    raiseMinimumFee: () => lacks(name, "RaiseMinimumFee"),
    reorganise: lacks(name, "Reorganise")
  }
}

// octez-evm-node 0.69 as a sandbox of Etherlink, started with `--fund` for `ETHERLINK_FAUCET`, which is credited in
// the first block the sandbox produces
const etherlink = (url: string, privateUrl = process.env.ETHERLINK_PRIVATE_RPC_URL ?? ""): Node => {
  const call = callOf(url)
  const name = "Etherlink"
  // the chain ID of the shadownet the sandbox starts from
  const network = { name: "EtherlinkSandbox", chainId: EvmNetwork.EvmChainId.make(127823), confirmations: 0 }
  const faucet = faucetOf({ name, url, network }, () => ETHERLINK_FAUCET_KEY)
  // https://docs.etherlink.com/building-on-etherlink/sandbox
  const produceBlock = Effect.asVoid(callOf(`${privateUrl}/private`)("produceBlock", {}))
  const firstSubmitted = "octez-evm-node takes every transaction of a nonce and puts the first one it received in a " +
    "block, whatever the others pay"
  return {
    name,
    url,
    network,
    capabilities: new Set(["VisiblePool"]),
    absent: {
      ReplaceByFee: firstSubmitted,
      FillSequence: "octez-evm-node drops at each block the transactions behind a nonce gap, which the stories " +
        "leave to a rebroadcast they do not wait for",
      DropFromPool: "octez-evm-node has no method that drops a transaction",
      RaiseMinimumFee: "the sandbox has no method that sets its base fee",
      Reorganise: "the sandbox has no method that removes a block"
    },
    hold: Effect.void,
    restore: Effect.void,
    fund: (address, value) =>
      Effect.gen(function*() {
        const balance = BigInt(yield* call<string>("eth_getBalance", [ETHERLINK_FAUCET, "latest"]))
        if (balance === BigInt(0)) yield* produceBlock
        yield* faucet(address, value)
        yield* produceBlock
        yield* funded(call, address)
      }),
    produceBlock,
    dropFromPool: () => lacks(name, "DropFromPool"),
    raiseMinimumFee: () => lacks(name, "RaiseMinimumFee"),
    reorganise: lacks(name, "Reorganise")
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

// what a broadcast answers, with the reason of the relayer for a refusal
export type Refusal = "Accepted" | "EvmRpcError" | EvmRelayer.EvmBroadcastReason["_tag"]

export interface Options extends World.Options {
  // what the fee strategy answers when the session opens, `MARKET` by default
  readonly market?: EvmRelayer.EvmFees | undefined
}

// what the stories of one client read beside the session every chain has
export interface Session extends World.Session {
  readonly signer: EvmSigner.EvmSigner
  readonly raw: (attempt: World.Attempt) => EvmSubmission.EvmAttempt
  // sends the attempt again with the `broadcast` of the adapter
  readonly refusal: (attempt: World.Attempt) => Effect.Effect<Refusal>
  // what the fee strategy answers from now on
  readonly setMarket: (fees: EvmRelayer.EvmFees) => Effect.Effect<void>
  // runs an effect on the relayer and the RPC of the node
  readonly run: <A, E>(effect: Effect.Effect<A, E, EvmRelayer.EvmRelayer | EvmRpc.EvmRpc>) => Effect.Effect<A, E>
  // a method of the node outside `EvmRpc`
  readonly call: Call
}

const open = (node: Node) =>
  Effect.fnUntraced(function*(options: Options = {}) {
    const signer = yield* Effect.orDie(EvmSigner.fromPrivateKey({ key: Redacted.make(generatePrivateKey()) }))
    yield* Effect.acquireRelease(node.hold, () => node.restore)
    yield* node.fund(signer.address, node.balance ?? ether(100))
    const first = options.market ?? MARKET
    // what the fee strategy answers: a raise of the minimum fee of the node moves it
    const market = { current: first }
    const chain = yield* Layer.build(
      chainOf(node, { confirmations: options.confirmations ?? 0, fees: () => market.current })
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
    const submission = EvmSubmission.make({ signer, network: node.network })
    const executions = yield* Executions.make({
      name: "EvmTransfers",
      submission,
      policy: yield* Effect.orDie(Submission.makePolicy({
        rebroadcastAfter: "1 hour",
        replaceAfter: "1 hour",
        ...policy,
        feeCap: feeCapPercent === undefined ? undefined : percentOf(first.maxFeePerGas, feeCapPercent)
      })),
      pollInterval: "50 millis",
      retry: Schedule.spaced("50 millis"),
      isFinal: EvmSubmission.isFinal,
      intentOf: (key): EvmSubmission.EvmIntent => ({ to: TO, value: amountOf(key) }),
      attemptOf: ({ fees, hash, nonce }) => ({ hash, sequence: nonce, fee: fees.maxFeePerGas }),
      answerOf,
      layer: Layer.succeedContext(chain),
      until
    })
    return {
      ...executions,
      signer,
      refusal: (attempt) =>
        Effect.suspend(() => submission.broadcast(executions.raw(attempt))).pipe(
          Effect.match({
            onSuccess: () => "Accepted" as const,
            onFailure: (error) => error._tag === "EvmBroadcastError" ? error.reason._tag : "EvmRpcError" as const
          }),
          Effect.provide(chain)
        ),
      setMarket: (fees) =>
        Effect.sync(() => {
          market.current = fees
        }),
      run: (effect) => Effect.provide(effect, chain),
      call: callOf(node.url),
      // the node is held when the session opens
      holdBlocks: Effect.void,
      produceBlock: node.produceBlock,
      dropFromPool: (attempt) => Effect.suspend(() => node.dropFromPool(executions.raw(attempt))),
      raiseMinimumFee: (percent) =>
        Effect.map(node.raiseMinimumFee(first, percent), (fees) => {
          market.current = fees
        }),
      reorganise: node.reorganise,
      outbid: Effect.fnUntraced(
        function*(key, percent) {
          const attempts = executions.attempts(key)
          const last = attempts[attempts.length - 1]
          if (last === undefined) return yield* Effect.die(new Error(`no attempt was signed for ${key}`))
          const { fees, gas, nonce } = executions.raw(last)
          const relayer = yield* EvmRelayer.EvmRelayer
          const rpc = yield* EvmRpc.EvmRpc
          // another process signs with the same key at the same nonce, for another amount
          const rival = yield* relayer.sign({
            signer,
            to: TO,
            value: amountOf(`rival of ${key}`),
            nonce,
            gas,
            fees: {
              maxFeePerGas: percentOf(fees.maxFeePerGas, percent),
              maxPriorityFeePerGas: percentOf(fees.maxPriorityFeePerGas, percent)
            }
          })
          return yield* rpc.sendRawTransaction({ signed: rival.signed })
        },
        Effect.orDie,
        Effect.provide(chain)
      )
    } satisfies Session
  })

// A world as the runner registers it, with the `open` the stories of one client call for the session of the adapter
export interface Target {
  readonly definition: World.Definition
  readonly open: (options?: Options) => Effect.Effect<Session, never, Scope.Scope>
}

// `needs` lists the other variables the node reads
const targetOf = (node: (url: string) => Node, variable: string, needs: ReadonlyArray<string> = []): Target => {
  const url = process.env[variable] ?? ""
  const missing = [variable, ...needs].filter((each) => (process.env[each] ?? "") === "")
  const made = node(url)
  const { absent, capabilities, name } = made
  return {
    definition: {
      name,
      capabilities,
      absent,
      live: true,
      disabled: missing.length === 0
        ? undefined
        : `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set`,
      layer: Layer.succeed(World.World, World.World.of({ name, capabilities, absent, open: open(made) }))
    },
    open: open(made)
  }
}

export const anvilWorld = targetOf(anvil, "ANVIL_RPC_URL")

export const gethWorld = targetOf(geth, "GETH_RPC_URL")

export const rethWorld = targetOf(reth, "RETH_RPC_URL")

export const borWorld = targetOf(bor, "BOR_RPC_URL", ["BOR_KEYSTORE"])

export const nitroWorld = targetOf(nitro, "NITRO_RPC_URL")

export const etherlinkWorld = targetOf(etherlink, "ETHERLINK_RPC_URL", ["ETHERLINK_PRIVATE_RPC_URL"])
