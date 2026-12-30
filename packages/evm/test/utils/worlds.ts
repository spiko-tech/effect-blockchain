// The worlds of the behaviour stories on a real EVM node. Each runs the real `TransactionWorkflow` over
// `EvmSubmission`, for a new funded account per story, and differs by the methods of its node. A world runs when its
// environment variable is set, and is skipped otherwise.
//
// | world       | variable            | node                                                                        |
// | ----------- | ------------------- | --------------------------------------------------------------------------- |
// | Anvil       | `ANVIL_RPC_URL`     | `anvil`                                                                     |
// | go-ethereum | `GETH_RPC_URL`      | `geth --dev --dev.period 1000000000 --http.api eth,debug,txpool,testing,miner` |
// | reth        | `RETH_RPC_URL`      | `reth node --chain dev --http.api eth,debug,txpool,testing,admin`           |
// | Bor         | `BOR_RPC_URL`       | `bor server --dev --dev.period 1 --http.api eth,debug,txpool,miner`         |
// | Nitro       | `NITRO_RPC_URL`     | `nitro --dev --http.api=net,web3,eth,debug`                                 |
// | Etherlink   | `ETHERLINK_RPC_URL` | `octez-evm-node run sandbox --time-between-blocks none --fund <faucet>`     |
//
// Anvil, go-ethereum, reth and Etherlink close a block when the story asks for one: the period of go-ethereum, and
// reth without `--dev`, keep them from producing a block by themselves. Bor seals a block every period and Nitro puts
// a transaction in a block before it answers its broadcast, so both lack `ManualBlocks`. Bor also needs
// `BOR_KEYSTORE`, the content of the key file of its developer account, and Etherlink `ETHERLINK_PRIVATE_RPC_URL`,
// the private server that has `produceBlock`.
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
import * as Executions from "@effect-blockchain/workflow/test/stories/Executions"
import * as FaultProxy from "@effect-blockchain/workflow/test/stories/FaultProxy"
import * as Provider from "@effect-blockchain/workflow/test/stories/Provider"
import * as World from "@effect-blockchain/workflow/test/stories/World"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { createDecipheriv, scryptSync } from "node:crypto"
import { generatePrivateKey } from "viem/accounts"
import { TO } from "./anvil.ts"
import * as Contracts from "./contracts.ts"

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
export const callOf = (url: string): Call => (method, params) =>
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

type Declaration = ReturnType<typeof World.declare>

// What differs between two nodes. The method of a capability the node lacks is `World.lacking`
export interface Node {
  readonly name: string
  readonly url: string
  readonly network: EvmNetwork.EvmNetworkInput
  readonly declaration: Declaration
  // what each account of a story receives, 100 ether by default
  readonly balance?: bigint | undefined
  // puts the node in the state a story starts from: no block by itself with `ManualBlocks`, and its fee floor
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

// What no EVM world has, for the chain and for `EvmSubmission`
const absent = {
  Expiry: "an EVM transaction carries no expiry: it is valid until its nonce is used",
  FailInBlock: "a transfer between two accounts cannot fail in its block, and the stories every chain shares send " +
    "transfers",
  ...World.withoutProvider
}

// What every EVM world has: `Executions.make` withholds and refuses the broadcasts, `EvmSubmission.isFinal` accepts
// `InvalidTransaction` at `broadcast`, a transfer above the balance fails at `prepare`, and a second signer of the
// account sends the foreign transaction
const shared = [
  "WithholdBroadcast",
  "RefuseBroadcast",
  "RefuseBroadcastForGood",
  "FailAtPrepare",
  "ForeignTransaction"
] as const

// the relayer and the RPC of the node, or of the provider in front of it
const chainOf = (
  node: Pick<Node, "name" | "url" | "network">,
  options: Parameters<typeof EvmRelayer.layer>[0],
  provider?: Provider.Provider
) => {
  const endpoints: Arr.NonEmptyReadonlyArray<Provider.Endpoint> = provider?.endpoints ?? [node]
  return EvmRelayer.layer(options).pipe(
    Layer.provideMerge(
      EvmRpc.layer({
        network: node.network,
        endpoints: Arr.map(endpoints, ({ name, url }) => ({ name, url: Redacted.make(url) })),
        ...provider?.rpc
      })
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.orDie
  )
}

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

// Anvil 1.9.0: https://getfoundry.sh/anvil/reference
export const anvil = (url: string): Node => {
  const call = callOf(url)
  const baseFee = (fee: bigint) => call("anvil_setNextBlockBaseFeePerGas", [hex(fee)])
  return {
    name: "Anvil",
    url,
    network: "Anvil",
    declaration: World.declare({
      lane: "Counter",
      present: [
        "ManualBlocks",
        "VisiblePool",
        "ReplaceByFee",
        "FillSequence",
        "DropFromPool",
        "RaiseMinimumFee",
        "Reorganise",
        ...shared
      ],
      absent
    }),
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
export const geth = (url: string): Node => {
  const call = callOf(url)
  const minimumTip = (tip: bigint) => call("miner_setGasPrice", [hex(tip)])
  const produceBlock = commitBlock(call)
  return {
    name: "go-ethereum",
    url,
    // the chain ID of `geth --dev`
    network: { name: "GethDev", chainId: EvmNetwork.EvmChainId.make(1337), confirmations: 0 },
    declaration: World.declare({
      lane: "Counter",
      present: [
        "ManualBlocks",
        "VisiblePool",
        "ReplaceByFee",
        "FillSequence",
        "DropFromPool",
        "RaiseMinimumFee",
        "Reorganise",
        ...shared
      ],
      absent
    }),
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
    // `debug_setHead` removes the last block with its receipts and does not put its transactions back in the pool,
    // which is then empty: the block that takes its place holds no transaction
    reorganise: Effect.gen(function*() {
      const head = BigInt(yield* call<string>("eth_blockNumber", []))
      yield* call("debug_setHead", [hex(head - BigInt(1))])
      yield* produceBlock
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
    declaration: World.declare({
      lane: "Counter",
      present: ["ManualBlocks", "VisiblePool", "ReplaceByFee", "FillSequence", "DropFromPool", ...shared],
      absent: {
        ...absent,
        RaiseMinimumFee: "reth has no method that sets its base fee, and its miner_setGasPrice answers false",
        Reorganise: "debug_setHead of reth answers null and keeps the head"
      }
    }),
    hold: Effect.void,
    restore: Effect.void,
    fund: (address, value) =>
      Effect.andThen(faucet(address, value), Effect.andThen(produceBlock, funded(call, address))),
    produceBlock,
    // reth has no method that drops one transaction: `admin_clearTxpool` empties the pool, which holds the
    // transactions of one story
    dropFromPool: () => call("admin_clearTxpool", []),
    raiseMinimumFee: () => World.lacking("RaiseMinimumFee"),
    reorganise: World.lacking("Reorganise")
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

// Bor 2.13.2 in dev mode. It has neither `eth_accounts` nor a method that produces or holds a block (`miner_stop`
// and `testing_commitBlockV1` do not exist): its developer account is read from its key file, and it seals a block
// every period
const bor = (url: string, keystore = process.env.BOR_KEYSTORE ?? ""): Node => {
  const call = callOf(url)
  const name = "Bor"
  const network = { name: "BorDev", chainId: EvmNetwork.EvmChainId.make(1337), confirmations: 0 }
  const minimumTip = (tip: bigint) => call("miner_setGasPrice", [hex(tip)])
  let key: string | undefined
  const faucet = faucetOf({ name, url, network }, () => key ??= keyOf(keystore))
  const head = Effect.map(call<string>("eth_blockNumber", []), BigInt)
  return {
    name,
    url,
    network,
    declaration: World.declare({
      lane: "Counter",
      present: ["VisiblePool", "ReplaceByFee", "FillSequence", "DropFromPool", "RaiseMinimumFee", ...shared],
      absent: {
        ...absent,
        ManualBlocks: "Bor seals a block every period, and has no method that holds or produces one",
        Reorganise: "Bor seals a block every period: a block removed with debug_setHead is replaced before the story " +
          "reads the chain"
      }
    }),
    // the stories pay a priority fee of 1 gwei, under the 25 gwei Bor asks for by default
    hold: minimumTip(BigInt(1)),
    restore: minimumTip(BOR_MINIMUM_TIP),
    fund: (address, value) => Effect.andThen(faucet(address, value), funded(call, address)),
    produceBlock: Effect.gen(function*() {
      const from = yield* head
      yield* awaiting("the next block of Bor", Effect.map(head, (number) => number > from))
    }),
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
    reorganise: World.lacking("Reorganise")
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
    declaration: World.declare({
      lane: "Counter",
      // `ReplaceByFee`: the sequencer holds nothing outside a block, so a replacement only meets an attempt it never
      // took, and takes the nonce in its place
      present: ["ReplaceByFee", "FillSequence", ...shared],
      absent: {
        ...absent,
        ManualBlocks: sequenced,
        VisiblePool: sequenced,
        DropFromPool: sequenced,
        RaiseMinimumFee: "the dev node has no method that sets its base fee",
        Reorganise: "the dev node has no method that removes a block"
      }
    }),
    // the dev account holds 1000 ether, and a transfer costs up to 0.2 ether on a new chain
    balance: ether(10),
    hold: Effect.void,
    restore: Effect.void,
    fund: (address, value) => Effect.andThen(faucet(address, value), funded(callOf(url), address)),
    // the head moves only for a transaction: the faucet sends itself nothing
    produceBlock: faucet(NITRO_DEV_ADDRESS, BigInt(0)),
    dropFromPool: () => World.lacking("DropFromPool"),
    raiseMinimumFee: () => World.lacking("RaiseMinimumFee"),
    reorganise: World.lacking("Reorganise")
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
  return {
    name,
    url,
    network,
    declaration: World.declare({
      lane: "Counter",
      present: ["ManualBlocks", "VisiblePool", ...shared],
      absent: {
        ...absent,
        ReplaceByFee: "octez-evm-node takes every transaction of a nonce and puts the first one it received in a " +
          "block, whatever the others pay",
        FillSequence: "octez-evm-node drops at each block the transactions behind a nonce gap, which the stories " +
          "leave to a rebroadcast they do not wait for",
        DropFromPool: "octez-evm-node has no method that drops a transaction",
        RaiseMinimumFee: "the sandbox has no method that sets its base fee",
        Reorganise: "the sandbox has no method that removes a block"
      }
    }),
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
    dropFromPool: () => World.lacking("DropFromPool"),
    raiseMinimumFee: () => World.lacking("RaiseMinimumFee"),
    reorganise: World.lacking("Reorganise")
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

// What the creation of a key deploys. `Logger` and `Idle` are two contracts, `Reverts` has a constructor that
// reverts, and `Nothing` one that returns no code
export type Contract = "Logger" | "Idle" | "Reverts" | "Nothing"

const initCodes: Record<Contract, EvmSubmission.EvmPayload["data"]> = {
  Logger: Contracts.LOGGER,
  Idle: Contracts.IDLE,
  Reverts: Contracts.REVERTS,
  Nothing: Contracts.DEPLOYS_NOTHING
}

// what the stories of one client read beside the session every chain has
export interface Session extends World.Session {
  readonly signer: EvmSigner.EvmSigner
  // The transaction of the key is the creation of `contract`, in place of a transfer. It is called before the key is
  // started
  readonly creates: (key: string, contract: Contract) => Effect.Effect<void>
  // The transaction of the key is a call of the contract the first attempt of `creation` deploys, in place of a
  // transfer. It is called before the key is started, and the attempt of `creation` is signed by then
  readonly calls: (key: string, creation: string) => Effect.Effect<void>
  // `ForeignTransaction`: a creation of `contract` by the account, which is no attempt, lands in a confirmed block
  // at the sequence of the first attempt of the key. The story withheld that attempt. It answers the hash
  readonly deployAtSequenceOf: (key: string, contract: Contract) => Effect.Effect<string>
  readonly raw: (attempt: World.Attempt) => EvmSubmission.EvmAttempt
  // sends the attempt again with the `broadcast` of the adapter, and answers the reason of the relayer
  readonly refusal: (attempt: World.Attempt) => Effect.Effect<Refusal>
  // what the fee strategy answers from now on
  readonly setMarket: (fees: EvmRelayer.EvmFees) => Effect.Effect<void>
  // runs an effect on the relayer and the RPC of the node
  readonly run: <A, E>(effect: Effect.Effect<A, E, EvmRelayer.EvmRelayer | EvmRpc.EvmRpc>) => Effect.Effect<A, E>
  // a method of the node outside `EvmRpc`
  readonly call: Call
}

// the sessions the worlds of this module opened
const sessions = new WeakMap<World.Session, Session>()

// the session of an EVM world behind the one a story holds
export const sessionOf = (session: World.Session): Session => {
  const found = sessions.get(session)
  if (found === undefined) throw new Error("the session was opened by no world of `worlds.ts`")
  return found
}

const open = (node: Node) =>
  Effect.fnUntraced(function*(options: World.Options = {}) {
    const signer = yield* Effect.orDie(EvmSigner.fromPrivateKey({ key: Redacted.make(generatePrivateKey()) }))
    yield* Effect.acquireRelease(node.hold, () => node.restore)
    const balance = node.balance ?? ether(100)
    yield* node.fund(signer.address, balance)
    // what the fee strategy answers: a raise of the minimum fee of the node moves it
    const market = { current: MARKET }
    const relayer = { confirmations: options.confirmations ?? 0, fees: () => market.current }
    const chain = yield* Layer.build(chainOf(node, relayer))
    // what the workflow runs on: the provider of the world when it has one
    const provider = yield* Provider.Current
    const provided = provider === undefined ? chain : yield* Layer.build(chainOf(node, relayer, provider))
    const call = callOf(node.url)
    const { feeCapPercent, ...policy } = options.policy ?? {}
    // Each key transfers its own amount: two keys signing the same call at the same nonce, one after the other, would
    // sign the same transaction
    const amounts = new Map<string, bigint>()
    const amountOf = (key: string) => {
      const amount = amounts.get(key) ?? BigInt(amounts.size + 1)
      amounts.set(key, amount)
      return amount
    }
    // the keys whose transaction is no transfer: a creation, or a call of a contract a story created
    const chosen = new Map<string, () => EvmSubmission.EvmPayload>()
    // another process signs with the same key at `nonce`, for another amount: a transfer, or the creation of
    // `contract` with the gas the node estimates for it
    const rival = Effect.fnUntraced(
      function*(name: string, nonce: bigint, gas: bigint, fees: EvmRelayer.EvmFees, contract?: Contract) {
        const relayer = yield* EvmRelayer.EvmRelayer
        const rpc = yield* EvmRpc.EvmRpc
        const value = amountOf(name)
        const signed = yield* contract === undefined
          ? relayer.sign({ signer, to: TO, value, nonce, gas, fees })
          : relayer.sign({ signer, data: initCodes[contract], value, nonce, fees })
        return yield* rpc.sendRawTransaction({ signed: signed.signed })
      },
      Effect.orDie,
      Effect.provide(chain)
    )
    // blocks pass until a transaction of the account used `nonce`
    const untilUsed = (nonce: bigint) =>
      Effect.repeat(
        Effect.andThen(
          node.produceBlock,
          Effect.map(
            call<string>("eth_getTransactionCount", [signer.address, "latest"]),
            (count) => BigInt(count) > nonce
          )
        ),
        { until: (landed) => landed, schedule: Schedule.recurs(10) }
      )
    const submission = EvmSubmission.make({ signer, network: node.network })
    const executions = yield* Executions.make({
      name: "EvmTransfers",
      submission,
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
      payloadOf: (key, payload): EvmSubmission.EvmPayload =>
        chosen.get(key)?.() ?? {
          to: TO,
          value: payload === "FailsAtPrepare" ? balance * BigInt(10) : amountOf(key)
        },
      attemptOf: ({ fees, hash, nonce }) => ({ hash, sequence: nonce, fee: fees.maxFeePerGas }),
      answerOf,
      refusals: {
        retryable: new EvmRpc.EvmRpcError({
          reason: new JsonRpc.Unavailable({}),
          method: "eth_sendRawTransaction",
          endpoint: node.name,
          cause: "a broadcast the story makes fail"
        }),
        final: new EvmRelayer.EvmBroadcastError({
          reason: new EvmRelayer.InvalidTransaction(),
          cause: "a broadcast the story makes fail for good"
        })
      },
      layer: Layer.succeedContext(provided),
      direct: Layer.succeedContext(chain),
      until
    })
    const session: Session = {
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
      call,
      // each key pays its own amount to its contract, as a transfer does
      creates: (key, contract) =>
        Effect.sync(() => void chosen.set(key, () => ({ data: initCodes[contract], value: amountOf(key) }))),
      calls: (key, creation) =>
        Effect.sync(() =>
          void chosen.set(key, () => {
            const [first] = executions.attempts(creation)
            const to = first === undefined ? undefined : executions.raw(first).contractAddress
            if (to === undefined) throw new Error(`no creation was signed for ${creation}`)
            return { to, value: amountOf(key) }
          })
        ),
      deployAtSequenceOf: (key, contract) =>
        Effect.suspend(() => {
          const [first] = executions.attempts(key)
          if (first === undefined) return Effect.die(new Error(`no attempt was signed for ${key}`))
          const { gas, nonce } = executions.raw(first)
          return Effect.tap(
            rival(`foreign creation at the nonce of ${key}`, nonce, gas, market.current, contract),
            () => untilUsed(nonce)
          )
        }),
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
      // The attempts of the key are withheld, so the node holds no transaction at the nonce. A node without
      // `ManualBlocks` may close a block the foreign transaction is not in: blocks pass until the nonce is used
      useSequence: (key) =>
        Effect.suspend(() => {
          const [first] = executions.attempts(key)
          if (first === undefined) return Effect.die(new Error(`no attempt was signed for ${key}`))
          const { gas, nonce } = executions.raw(first)
          return rival(`foreign at the nonce of ${key}`, nonce, gas, market.current).pipe(
            Effect.andThen(untilUsed(nonce)),
            Effect.asVoid
          )
        })
    }
    sessions.set(session, session)
    return session
  })

// `needs` lists the other variables the node reads
const definitionOf = (
  node: (url: string) => Node,
  variable: string,
  needs: ReadonlyArray<string> = []
): World.Definition => {
  const made = node(process.env[variable] ?? "")
  const missing = [variable, ...needs].filter((each) => (process.env[each] ?? "") === "")
  const { declaration, name } = made
  return {
    name,
    ...declaration,
    live: true,
    disabled: missing.length === 0
      ? undefined
      : `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set`,
    layer: Layer.succeed(World.World, World.World.of({ name, ...declaration, open: open(made) }))
  }
}

export const anvilWorld: World.Definition = definitionOf(anvil, "ANVIL_RPC_URL")

export const gethWorld: World.Definition = definitionOf(geth, "GETH_RPC_URL")

// the params of `eth_getTransactionCount`: the address, then a block number or a tag
const TransactionCountParams = Schema.Tuple([Schema.String, Schema.String])

// the params of `eth_getBlockByNumber`: a block number or a tag, then whether the transactions come in full
const BlockByNumberParams = Schema.Tuple([Schema.String, Schema.Boolean])

// What `Provider.withProxy` needs of an EVM node: the methods `EvmRelayer` sends for each role, and the reads a node
// that lags answers from its own head. Such a node counts the transactions of an account at that head, holds no
// receipt and no transaction it has not seen yet, and answers go-ethereum's `header not found` for a later block
export const providerOf = (variable: string): Provider.Options => ({
  upstream: process.env[variable] ?? "",
  headInAnswers: {
    absent: "`eth_getTransactionReceipt` and `eth_getTransactionByHash` answer `null` for a transaction the node does" +
      " not know, without the head of that node"
  },
  methods: {
    broadcast: ["eth_sendRawTransaction"],
    sequence: ["eth_getTransactionCount"],
    prepare: ["eth_estimateGas"],
    transaction: ["eth_getTransactionReceipt", "eth_getTransactionByHash"],
    freeze: [{ method: "eth_blockNumber" }],
    stale: {
      eth_blockNumber: "Frozen",
      eth_getTransactionCount: {
        atHead: async (frozen, { params }) => {
          const [address, block] = Schema.decodeUnknownSync(TransactionCountParams)(params)
          const head = BigInt(String(await frozen("eth_blockNumber")))
          if (!block.startsWith("0x")) return [address, hex(head)]
          return BigInt(block) <= head
            ? [address, block]
            : new FaultProxy.ErrorReply({ code: -32000, message: "header not found" })
        }
      },
      eth_getTransactionReceipt: { unknown: () => null },
      eth_getTransactionByHash: { unknown: () => null },
      // `null` for a block the lagging node has not reached, as go-ethereum 1.17.12 answers above its head
      eth_getBlockByNumber: {
        unknown: async (frozen, { method, params }) => {
          const [block] = Schema.decodeUnknownSync(BlockByNumberParams)(params)
          const head = BigInt(String(await frozen("eth_blockNumber")))
          return block.startsWith("0x") && BigInt(block) > head ? null : await frozen(method, params)
        }
      }
    }
  }
})

export const rethWorld: World.Definition = definitionOf(reth, "RETH_RPC_URL")

export const borWorld: World.Definition = definitionOf(bor, "BOR_RPC_URL", ["BOR_KEYSTORE"])

export const nitroWorld: World.Definition = definitionOf(nitro, "NITRO_RPC_URL")

export const etherlinkWorld: World.Definition = definitionOf(etherlink, "ETHERLINK_RPC_URL", [
  "ETHERLINK_PRIVATE_RPC_URL"
])
