// The worlds of the behaviour stories on Starknet. Each runs the real `TransactionWorkflow` over `StarknetSubmission`
// for a new account per story, deployed from the class of a wallet (`accounts.ts`), and differs by its node:
//
// - starknet-devnet 0.12.0 in demand mode (`STARKNET_DEVNET_DEMAND_RPC_URL`), started with
//   `--state-archive-capacity full --block-generation-on demand`;
// - Madara 0.11.0-alpha.9 (`MADARA_RPC_URL` and `MADARA_ADMIN_RPC_URL`), started with `--devnet --rpc-admin
//   --chain-config-override chain_id=MADARA_LAB,block_time=600s`, so that only `madara_closeBlock` closes a block;
// - the sequencer model of `sequencerModel.ts`, which runs in the process of the test and needs no variable.
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetNetwork from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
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
import { ec, hash } from "starknet"
import * as Accounts from "./accounts.ts"
import * as SequencerModel from "./sequencerModel.ts"

const hex = (value: bigint) => `0x${value.toString(16)}`

const percentOf = (value: bigint, percent: number) => value * BigInt(Math.round(percent)) / BigInt(100)

// 100 STRK
const BALANCE = BigInt(100) * BigInt(10) ** BigInt(18)

type Call = <A = unknown>(method: string, params: Schema.Json) => Effect.Effect<A>

// A method of the node outside `StarknetRpc`. A JSON-RPC error is a defect: a story cannot go on without the node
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

// waits in real time
const until = () => (what: string, condition: Effect.Effect<boolean>) =>
  condition.pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("20 millis") }),
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.die(new Error(`${what} did not come within 30 seconds`))
    }),
    Effect.asVoid
  )

// one transaction of the account of a session that the node may hold
interface Sent {
  readonly hash: string
  readonly sender: StarknetAddress
  readonly nonce: bigint
}

// what a world asks its node, beside the JSON-RPC of Starknet
interface Node {
  readonly name: string
  readonly url: string
  readonly network: StarknetNetwork.StarknetNetworkInput
  // An account the node predeploys with STRK: it declares the classes, and holds the allowance of a `FailsInBlock`
  // payload. `undefined` on a node that runs no contract
  readonly funder: { readonly address: StarknetAddress; readonly key: string } | undefined
  // gives `amount` to `address`, `BALANCE` by default, in the block being built
  readonly fund: (
    address: StarknetAddress,
    amount?: bigint
  ) => Effect.Effect<void, unknown, StarknetRelayer.StarknetRelayer>
  // Closes one block. `pending` are the transactions of the session a block may take: a node that executes what it
  // receives in the background is waited for first
  readonly produceBlock: (pending: Effect.Effect<ReadonlyArray<Sent>>) => Effect.Effect<void>
  readonly dropFromPool: (hash: string) => Effect.Effect<void>
  // makes the node take into a block only what offers `price` per unit of L2 gas, and estimate with that price
  readonly raiseMinimumFee: (price: bigint) => Effect.Effect<void>
  readonly reorganise: Effect.Effect<void>
  // the `feeMultiplier` of the relayer, when the default one does not pay for the validation on this node
  readonly feeMultiplier?: number
}

const never = (capability: World.Capability) => () => World.lacking(capability)

const STARK_KEY = Schema.decodeSync(Schema.String.check(Schema.isPattern(/^0x[0-9a-f]+$/)))

// `transfer(recipient, amount)` of the STRK token, the amount being a u256 as two felts
const transfer = (to: StarknetAddress, amount: bigint): StarknetRelayer.StarknetCall => ({
  contractAddress: StarknetNetwork.STRK_TOKEN_ADDRESS,
  entrypoint: "transfer",
  calldata: [to, hex(amount), "0x0"]
})

const answerOf = (
  error: StarknetSubmission.StarknetDeployAccountSubmissionError
): Exclude<World.Answer, "Accepted"> => {
  if (error._tag !== "StarknetBroadcastError") return "Refused"
  switch (error.reason._tag) {
    case "ReplacementUnderpriced":
      return "ReplacementUnderpriced"
    case "InvalidNonce":
      return "InvalidSequence"
    case "InsufficientResources":
      return "FeeTooLow"
    default:
      return "Refused"
  }
}

export interface Options {
  readonly node: Node
  // the account contract of each session, `undefined` on a node that runs no contract
  readonly kind: Accounts.AccountKind | undefined
  // The calls of the filler, for an account contract that refuses an `INVOKE` without a call: given the address of
  // the account, as `fillerCalls` of `StarknetSubmission.make`
  readonly fillerCalls?:
    | ((address: StarknetAddress) => readonly [StarknetRelayer.StarknetCall, ...Array<StarknetRelayer.StarknetCall>])
    | undefined
}

// what the node of the last session answered to the broadcasts it refused, for a story that names the refusal
const refused: Array<StarknetSubmission.StarknetDeployAccountSubmissionError> = []

export const refusals = (): ReadonlyArray<string> =>
  refused.map((error) => error._tag === "StarknetBroadcastError" ? error.reason._tag : error._tag)

// A filler for an account contract that refuses an `INVOKE` without a call: a transfer of no STRK to the account
// itself
export const transferOfNothing: NonNullable<Options["fillerCalls"]> = (address) => [transfer(address, BigInt(0))]

// An account of `kind` on `node`, funded and deployed, with the layer of its relayer. Without a `kind` the node runs
// no contract and the address holds nothing. With `deployed: false` the address is neither funded nor deployed
const account = Effect.fnUntraced(function*(
  { confirmations, deployed = true, kind, node }: Pick<Options, "kind" | "node"> & {
    readonly confirmations: number
    readonly deployed?: boolean
  }
) {
  const network = StarknetNetwork.make(node.network)
  const chainOf = (provider?: Provider.Provider) =>
    StarknetRelayer.layer({ confirmations, feeMultiplier: node.feeMultiplier }).pipe(
      Layer.provideMerge(
        StarknetRpc.layer({
          network,
          endpoints: Arr.map(
            provider?.endpoints ?? Arr.of(node),
            ({ name, url }) => ({ name, url: Redacted.make(url) })
          ),
          // a refusal the node words as an unexpected error is answered at once
          retries: 0,
          ...provider?.rpc
        })
      ),
      Layer.provide(FetchHttpClient.layer),
      Layer.orDie
    )
  const chain = yield* Layer.build(chainOf())
  // what the workflow runs on: the provider of the world when it has one
  const provider = yield* Provider.Current
  const provided = provider === undefined ? chain : yield* Layer.build(chainOf(provider))
  const relayer = yield* Effect.provide(StarknetRelayer.StarknetRelayer, chain)
  const rpc = yield* Effect.provide(StarknetRpc.StarknetRpc, chain)

  const key = STARK_KEY(hex(BigInt(`0x${Buffer.from(ec.starkCurve.utils.randomPrivateKey()).toString("hex")}`)))
  const publicKey = ec.starkCurve.getStarkKey(key)
  const constructorCalldata = (kind ?? Accounts.openZeppelin).constructorCalldata(publicKey)
  const classHash = (kind ?? Accounts.openZeppelin).classHash
  const address = Schema.decodeSync(StarknetAddress)(
    hash.calculateContractAddressFromHash(publicKey, classHash, [...constructorCalldata], 0)
  )
  const signer = yield* Effect.orDie(
    (kind ?? Accounts.openZeppelin).signer({ address, key, chainId: network.chainId })
  )
  const funder = node.funder === undefined ? undefined : yield* Effect.orDie(
    StarknetSigner.fromPrivateKey({ address: node.funder.address, key: Redacted.make(node.funder.key) })
  )
  // the transfers go to an address no story sends from
  const to = node.funder?.address ?? StarknetAddress.make(`0x${"0".repeat(63)}1`)

  // waits until the node has executed the transaction: it is in the block being built, or in a closed one
  const executed = (transactionHash: StarknetSubmission.StarknetSubmissionAttempt["hash"]) =>
    until()(
      `the execution of ${transactionHash}`,
      Effect.orDie(Effect.map(
        rpc.getTransactionStatus({ transactionHash }),
        (status) => status !== null && status.finalityStatus !== "RECEIVED" && status.finalityStatus !== "CANDIDATE"
      ))
    )

  // The fees of a deployment the node cannot estimate: the prices of an estimate of a transfer, and amounts above
  // the 1.6 million L2 gas a Braavos deployment uses
  const deploymentFees = Effect.fnUntraced(function*(from: StarknetSigner.StarknetSigner) {
    const { resourceBounds, tip } = yield* relayer.estimateFees({ signer: from, calls: [transfer(to, BigInt(1))] })
    return {
      tip,
      resourceBounds: {
        l1Gas: resourceBounds.l1Gas,
        l1DataGas: { ...resourceBounds.l1DataGas, maxAmount: BigInt(10_000) },
        l2Gas: { ...resourceBounds.l2Gas, maxAmount: BigInt(10_000_000) }
      }
    }
  }, Effect.orDie)

  if (kind !== undefined && deployed) {
    yield* Effect.orDie(Effect.provide(node.fund(address), chain))
    const deployment = yield* Effect.orDie(
      relayer.signDeployAccount({
        signer,
        classHash,
        salt: publicKey,
        constructorCalldata,
        fees: kind.estimatesDeployment || funder === undefined ? undefined : yield* deploymentFees(funder)
      })
    )
    yield* Effect.orDie(relayer.broadcast(deployment))
    yield* executed(deployment.hash)
    yield* node.produceBlock(Effect.succeed([]))
  }
  return {
    network,
    chain,
    provided,
    relayer,
    address,
    signer,
    funder,
    to,
    executed,
    deployment: { classHash, salt: publicKey, constructorCalldata }
  }
})

// What the node answers to the filler of `StarknetSubmission.fill`, signed at the nonce of a new account of `kind`:
// `Accepted` once the node executed it, or the reason of the refusal
const fillAnswer = ({ fillerCalls, kind, node }: Options) =>
  Effect.gen(function*() {
    const { address, chain, executed, network, signer } = yield* account({ node, kind, confirmations: 0 })
    const submission = StarknetSubmission.make({
      signer,
      network,
      ...(fillerCalls === undefined ? {} : { fillerCalls: fillerCalls(address) })
    })
    const payload = { calls: [transfer(address, BigInt(0))] as const }
    // oxlint's `no-array-fill-with-reference-type` reads `submission.fill(...)` as `Array.prototype.fill`
    const { fill: signFiller } = submission
    return yield* Effect.gen(function*() {
      const filler = yield* signFiller({
        payload,
        prepared: yield* submission.prepare(payload),
        // the nonce after the deployment
        sequence: BigInt(1),
        attempts: [],
        policy: yield* Submission.makePolicy({})
      })
      return yield* submission.broadcast(filler).pipe(
        Effect.andThen(executed(filler.hash)),
        Effect.as("Accepted"),
        Effect.catchTag("StarknetBroadcastError", (error) => Effect.succeed(error.reason._tag))
      )
    }).pipe(Effect.provide(chain), Effect.orDie)
  })

const open = ({ fillerCalls, kind, node }: Options) =>
  Effect.fnUntraced(function*(options: World.Options = {}) {
    refused.length = 0
    const { address, chain, executed, funder, network, provided, relayer, signer, to } = yield* account({
      node,
      kind,
      confirmations: options.confirmations ?? 0
    })

    // every transaction of the account the node may hold, beside the attempts
    const others: Array<Sent> = []

    // the transactions of the session that are not withheld: the ones a block of the node may take
    let executions: Effect.Success<ReturnType<typeof makeExecutions>> | undefined
    const pending = Effect.sync((): ReadonlyArray<Sent> => [
      ...others,
      ...(executions?.executions() ?? []).flatMap(({ key }) => {
        const filler = executions!.filler(key)
        return [...executions!.attempts(key), ...(filler === undefined ? [] : [filler])]
          .flatMap((attempt) =>
            executions!.isWithheld(attempt) ? [] : [{ hash: attempt.hash, sender: address, nonce: attempt.sequence! }]
          )
      })
    ])
    const produceBlock = node.produceBlock(pending)

    // Each key transfers its own amount: two keys signing the same call at the same nonce, one after the other, would
    // sign the same transaction
    const amounts = new Map<string, bigint>()
    const amountOf = (key: string) => {
      const amount = amounts.get(key) ?? BigInt(amounts.size + 1)
      amounts.set(key, amount)
      return amount
    }
    // the funder lets the account spend `amount` of its STRK: a `FailsInBlock` payload spends that allowance
    const ALLOWANCE = BigInt(5)
    const approve = Effect.fnUntraced(function*(amount: bigint) {
      if (funder === undefined) return yield* World.lacking("FailInBlock")
      const approval = yield* relayer.sign({
        signer: funder,
        calls: [{
          contractAddress: StarknetNetwork.STRK_TOKEN_ADDRESS,
          entrypoint: "approve",
          calldata: [address, hex(amount), "0x0"]
        }]
      })
      yield* relayer.broadcast(approval)
      yield* executed(approval.hash)
    }, Effect.orDie)
    const failsInBlock = (payload: StarknetSubmission.StarknetSubmissionPayload) =>
      payload.calls[0].entrypoint === "transfer_from"
    const payloadOf = (key: string, payload: World.Payload): StarknetSubmission.StarknetSubmissionPayload => {
      switch (payload) {
        case "Succeeds":
          return { calls: [transfer(to, amountOf(key))] }
        // more STRK than the account holds: the estimate reverts
        case "FailsAtPrepare":
          return { calls: [transfer(to, BALANCE * BigInt(10))] }
        // an allowance the funder gives before `prepare` and withdraws once the transaction is signed
        case "FailsInBlock":
          return {
            calls: [{
              contractAddress: StarknetNetwork.STRK_TOKEN_ADDRESS,
              entrypoint: "transfer_from",
              calldata: [to, to, hex(ALLOWANCE), "0x0"]
            }]
          }
      }
    }
    // another process signs with the same key at `nonce`, for another amount
    const rival = Effect.fnUntraced(function*(name: string, nonce: bigint, fees: StarknetRelayer.StarknetFees) {
      const signed = yield* relayer.sign({ signer, calls: [transfer(to, amountOf(name))], nonce, fees })
      others.push({ hash: signed.hash, sender: address, nonce })
      return yield* relayer.broadcast(signed)
    }, Effect.orDie)

    const submission = StarknetSubmission.make({
      signer,
      network,
      ...(fillerCalls === undefined ? {} : { fillerCalls: fillerCalls(address) })
    })
    // the fee of an attempt is what it offers per unit of L2 gas, tip included: what `policy.feeCap` bounds
    const feeOf = (fees: StarknetRelayer.StarknetFees) => fees.resourceBounds.l2Gas.maxPricePerUnit + fees.tip
    const { feeCapPercent, ...policy } = options.policy ?? {}
    const market = feeCapPercent === undefined
      ? undefined
      : yield* Effect.orDie(relayer.estimateFees({ address, calls: [transfer(to, BigInt(1))] }))
    const workflowPolicy = yield* Effect.orDie(Submission.makePolicy({
      rebroadcastAfter: "1 hour",
      replaceAfter: "1 hour",
      ...policy,
      feeCap: market === undefined || feeCapPercent === undefined ? undefined : percentOf(feeOf(market), feeCapPercent)
    }))
    const makeExecutions = () =>
      Executions.make({
        name: "StarknetTransfers",
        submission: {
          ...submission,
          broadcast: (attempt) =>
            Effect.tapError(submission.broadcast(attempt), (error) => Effect.sync(() => refused.push(error))),
          prepare: (payload) =>
            failsInBlock(payload)
              ? Effect.andThen(approve(ALLOWANCE), submission.prepare(payload))
              : submission.prepare(payload)
        },
        policy: workflowPolicy,
        pollInterval: "50 millis",
        retry: Schedule.spaced("50 millis"),
        isFinal: StarknetSubmission.isFinal,
        payloadOf,
        attemptOf: ({ hash, nonce, signed }) => ({ hash, sequence: nonce, fee: feeOf(signed) }),
        answerOf,
        refusals: {
          retryable: new StarknetRpc.StarknetRpcError({
            reason: new JsonRpc.Unavailable({}),
            method: "starknet_addInvokeTransaction",
            endpoint: node.name,
            cause: "a broadcast the story makes fail"
          }),
          final: new StarknetRelayer.StarknetBroadcastError({
            reason: new StarknetRelayer.ValidationFailure(),
            cause: "a broadcast the story makes fail for good"
          })
        },
        onSigned: (_key, payload) => payload === "FailsInBlock" ? approve(BigInt(0)) : Effect.void,
        layer: Layer.succeedContext(provided),
        direct: Layer.succeedContext(chain),
        until
      })
    const made = yield* makeExecutions()
    executions = made

    const last = (key: string) => {
      const attempts = made.attempts(key)
      const attempt = attempts[attempts.length - 1]
      if (attempt === undefined) throw new Error(`no attempt was signed for ${key}`)
      return made.raw(attempt)
    }
    return {
      ...made,
      produceBlock,
      dropFromPool: (attempt) => node.dropFromPool(attempt.hash),
      // what the first attempts offer per unit of L2 gas is the price of the node with the margin of the relayer
      raiseMinimumFee: (percent) =>
        Effect.gen(function*() {
          const { resourceBounds } = yield* Effect.orDie(
            relayer.estimateFees({ address, calls: [transfer(to, BigInt(1))] })
          )
          yield* node.raiseMinimumFee(percentOf(resourceBounds.l2Gas.maxPricePerUnit, percent))
        }),
      reorganise: node.reorganise,
      outbid: (key, percent) =>
        Effect.suspend(() => {
          const { nonce, signed } = last(key)
          const { l2Gas } = signed.resourceBounds
          return rival(`rival of ${key}`, nonce, {
            resourceBounds: {
              ...signed.resourceBounds,
              l2Gas: { ...l2Gas, maxPricePerUnit: percentOf(l2Gas.maxPricePerUnit, percent) }
            },
            tip: percentOf(signed.tip, percent)
          })
        }),
      passValidity: never("Expiry"),
      // the attempts of the key are withheld, so the node holds no transaction at the nonce
      useSequence: (key) =>
        Effect.suspend(() => {
          const [first] = made.attempts(key)
          if (first === undefined) return Effect.die(new Error(`no attempt was signed for ${key}`))
          const { nonce, signed } = made.raw(first)
          return rival(`foreign at the nonce of ${key}`, nonce, signed).pipe(
            Effect.andThen(Effect.repeat(produceBlock, { times: options.confirmations ?? 0 }))
          )
        })
    } satisfies World.Session
  })

const definitionOf = (
  options: Options & {
    readonly name: string
    readonly declaration: ReturnType<typeof World.declare>
    readonly disabled: string | undefined
    // what the world does once before its first story, as declaring the classes of its account
    readonly prepare?: Effect.Effect<void> | undefined
  }
): World.Definition => ({
  name: options.name,
  ...options.declaration,
  live: true,
  disabled: options.disabled,
  layer: Layer.effect(
    World.World,
    Effect.as(
      options.disabled === undefined ? options.prepare ?? Effect.void : Effect.void,
      World.World.of({ name: options.name, ...options.declaration, open: open(options) })
    )
  )
})

// what no Starknet node has, whatever it is
const STARKNET = {
  Expiry: "a Starknet transaction carries no expiry: it is valid until its nonce is used",
  ...World.withoutProvider
} as const

// the params of `starknet_getNonce`, as `StarknetRpc` sends them: a block tag or a block number
const NonceParams = Schema.Struct({
  block_id: Schema.Union([Schema.String, Schema.Struct({ block_number: Schema.Number })]),
  contract_address: Schema.String
})

const BlockParams = Schema.Struct({
  block_id: Schema.Union([Schema.String, Schema.Struct({ block_number: Schema.Number })])
})

// `TXN_HASH_NOT_FOUND` and, for a block a lagging node has not reached, `BLOCK_NOT_FOUND` (24) of the Starknet JSON-RPC
// spec v0.10 (starknet_api_openrpc.json)
const hashNotFound = () => new FaultProxy.ErrorReply({ code: 29, message: "Transaction hash not found" })

// a block by its number: `BLOCK_NOT_FOUND` above the head of the lagging node, and the block it holds otherwise
const blockOfALaggingNode: Extract<FaultProxy.Stale, { readonly unknown: unknown }>["unknown"] = async (
  frozen,
  { method, params }
) => {
  const { block_id: block } = Schema.decodeUnknownSync(BlockParams)(params)
  const head = Number(await frozen("starknet_blockNumber"))
  return typeof block !== "string" && block.block_number > head
    ? new FaultProxy.ErrorReply({ code: 24, message: "Block not found" })
    : await frozen(method, params)
}

// What `Provider.withProxy` needs of a Starknet node: the methods `StarknetRelayer` sends for each role, and the reads
// a node that lags answers from its own head. Such a node reads a nonce at that head, and answers an error for a
// transaction it has not seen yet
export const providerOf = (upstream: string): Provider.Options => ({
  upstream,
  headInAnswers: {
    absent: "`starknet_getTransactionStatus` answers `TXN_HASH_NOT_FOUND` for a transaction the node does not know," +
      " without the head of that node"
  },
  methods: {
    broadcast: ["starknet_addInvokeTransaction"],
    sequence: ["starknet_getNonce"],
    prepare: ["starknet_estimateFee"],
    transaction: ["starknet_getTransactionStatus", "starknet_getTransactionReceipt"],
    freeze: [{ method: "starknet_blockNumber" }],
    stale: {
      starknet_blockNumber: "Frozen",
      starknet_getNonce: {
        atHead: async (frozen, { params }) => {
          const { block_id: block, contract_address: address } = Schema.decodeUnknownSync(NonceParams)(params)
          const head = Number(await frozen("starknet_blockNumber"))
          if (typeof block === "string") return { block_id: { block_number: head }, contract_address: address }
          return block.block_number <= head
            ? params
            : new FaultProxy.ErrorReply({ code: 24, message: "Block not found" })
        }
      },
      starknet_getTransactionStatus: { unknown: hashNotFound },
      starknet_getTransactionReceipt: { unknown: hashNotFound },
      starknet_getBlockWithTxHashes: { unknown: blockOfALaggingNode },
      starknet_getBlockWithReceipts: { unknown: blockOfALaggingNode }
    }
  }
})

// what the account contract decides
const fillOf = (kind: Accounts.AccountKind, fillerCalls: Options["fillerCalls"]) =>
  kind.validatesNoCall || fillerCalls !== undefined
    ? undefined
    : `the __validate__ of a ${kind.name} account refuses an INVOKE that runs no call, which is what fill signs`

const declared = (node: Node, kind: Accounts.AccountKind) =>
  Effect.gen(function*() {
    if (node.funder === undefined) return
    // every transaction of the funder is in a closed block first
    yield* node.produceBlock(Effect.succeed([]))
    for (const name of kind.classes) {
      if (yield* Accounts.declare({ url: node.url, name, declarer: node.funder })) {
        yield* node.produceBlock(Effect.succeed([]))
      }
    }
  })

// the first account `starknet-devnet --seed 0` predeploys and prints
const DEVNET_FUNDER = {
  address: StarknetAddress.make("0x064b48806902a367c8598f4f95c305e8c1a1acba5f082d294a43793113115691"),
  key: "0x71d7bb07b9a64f6f78ac4c816aff4da9"
}

// starknet-devnet 0.12.0: https://github.com/starknet-io/starknet-devnet/tree/v0.12.0
const devnet = (url: string): Node => {
  const call = callOf(url)
  return {
    name: "starknet-devnet",
    url,
    // the default chain ID of devnet is the one of Sepolia
    network: "StarknetSepolia",
    funder: DEVNET_FUNDER,
    fund: (address, amount = BALANCE) => call("devnet_mint", { address, amount: Number(amount), unit: "FRI" }),
    produceBlock: () => call("devnet_createBlock", {}),
    dropFromPool: never("DropFromPool"),
    raiseMinimumFee: never("RaiseMinimumFee"),
    // `devnet_abortBlocks` removes the block with its transactions, which the node then no longer knows: the block
    // that takes its place holds no transaction
    reorganise: Effect.gen(function*() {
      const head = yield* call<number>("starknet_blockNumber", [])
      yield* call("devnet_abortBlocks", { starting_block_id: { block_number: head } })
      yield* call("devnet_createBlock", {})
    })
  }
}

export const devnetUrl = process.env.STARKNET_DEVNET_DEMAND_RPC_URL ?? ""

// devnet executes a transaction when it receives it, into the block being built, and keeps no other one
const NO_MEMPOOL = "starknet-devnet has no mempool: it executes a transaction into the block being built when it" +
  " receives it"

// the answer of starknet-devnet, which runs `__validate__` before it takes a transaction, to the filler of an account
export const devnetFillAnswer = (kind: Accounts.AccountKind, fillerCalls?: Options["fillerCalls"]) => {
  const node = devnet(devnetUrl)
  return Effect.andThen(declared(node, kind), fillAnswer({ node, kind, fillerCalls }))
}

export const devnetWorld = (kind: Accounts.AccountKind, fillerCalls?: Options["fillerCalls"]): World.Definition => {
  const node = devnet(devnetUrl)
  return definitionOf({
    name: `starknet-devnet 0.12.0 with ${kind.name} accounts${fillerCalls === undefined ? "" : " and a filler call"}`,
    node,
    kind,
    fillerCalls,
    disabled: devnetUrl === "" ? "STARKNET_DEVNET_DEMAND_RPC_URL is not set" : undefined,
    prepare: declared(node, kind),
    declaration: World.declare({
      lane: "Counter",
      present: [
        "ManualBlocks",
        "VisiblePool",
        "Reorganise",
        "WithholdBroadcast",
        "RefuseBroadcast",
        "RefuseBroadcastForGood",
        "FailInBlock",
        "FailAtPrepare",
        "ForeignTransaction"
      ],
      absent: {
        ...STARKNET,
        ReplaceByFee: `${NO_MEMPOOL}, so a second transaction at its nonce is refused as a used nonce`,
        FillSequence: fillOf(kind, fillerCalls) ??
          `${NO_MEMPOOL}, even with a nonce ahead of the account in demand mode, so an unused nonce holds nothing back`,
        DropFromPool: `${NO_MEMPOOL}, and has no method that removes it from that block`,
        RaiseMinimumFee: `${NO_MEMPOOL}, so a price raised afterwards keeps it out of no block`
      }
    })
  })
}

// the first account `madara --devnet` predeploys and prints
const MADARA_FUNDER = {
  address: StarknetAddress.make("0x055be462e718c4166d656d11f89e341115b8bc82389c3762a10eade04fcb225d"),
  key: "0x077e56c6dc32d40a67f6f7e6625c8dc5e570abe49c0a24e9202e4ae906abcc07"
}

// Madara 0.11.0-alpha.9. `madara_closeBlock` is a method of its admin RPC
const madara = (url: string, adminUrl: string): Node => {
  const admin = callOf(adminUrl)
  // `undefined` for a transaction the node does not know
  const finalityOf = (hash: string) =>
    Effect.promise(async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "starknet_getTransactionStatus",
          params: { transaction_hash: hash }
        })
      })
      const body = await response.json() as { readonly result?: { readonly finality_status: string } }
      return body.result?.finality_status
    })
  // the nonce at the block being built: 0 for an address without a contract, which the node answers an error for
  const nonceOf = (address: string) =>
    Effect.promise(async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "starknet_getNonce",
          params: { block_id: "pre_confirmed", contract_address: address }
        })
      })
      const body = await response.json() as { readonly result?: string }
      return BigInt(body.result ?? 0)
    })
  // when each received transaction was first seen out of the mempool
  const left = new Map<string, number>()
  // Madara executes a transfer in under 60 milliseconds
  const REJECTION = 500
  const funder = MADARA_FUNDER
  return {
    name: "Madara",
    url,
    network: {
      name: "MadaraDevnet",
      chainId: "MADARA_LAB",
      confirmations: 0,
      feeTokenAddress: StarknetNetwork.STRK_TOKEN_ADDRESS
    },
    funder,
    fund: Effect.fnUntraced(function*(address, amount = BALANCE) {
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const signer = yield* StarknetSigner.fromPrivateKey({ address: funder.address, key: Redacted.make(funder.key) })
      const funding = yield* relayer.sign({ signer, calls: [transfer(address, amount)] })
      yield* relayer.broadcast(funding)
      yield* until()(
        `the funding of ${address}`,
        // the node may answer that it does not know the hash yet, right after it took the transaction
        Effect.map(finalityOf(funding.hash), (status) => status !== undefined && status !== "RECEIVED")
      )
    }),
    // Madara executes its mempool into the block being built in the background. A transaction it received and has
    // not executed yet, at the next nonce of its account, would miss the block: it is waited for. One behind a nonce
    // gap stays received. So does one that Madara dropped at execution, as its `__validate__` failed: it has left
    // the mempool, and is given `REJECTION` to show another status
    produceBlock: (pending) =>
      Effect.gen(function*() {
        yield* until()(
          "the execution of the transactions the mempool can take",
          Effect.gen(function*() {
            const held = yield* admin<ReadonlyArray<{ readonly transaction_hash: string }>>(
              "madara_getMempoolTxnHashes",
              []
            )
            const pool = new Set(held.map(({ transaction_hash }) => BigInt(transaction_hash)))
            for (const { hash, nonce, sender } of yield* pending) {
              if ((yield* nonceOf(sender)) !== nonce) continue
              if ((yield* finalityOf(hash)) !== "RECEIVED") continue
              if (pool.has(BigInt(hash))) {
                left.delete(hash)
                return false
              }
              const since = left.get(hash) ?? Date.now()
              left.set(hash, since)
              if (Date.now() - since < REJECTION) return false
            }
            return true
          })
        )
        yield* admin("madara_closeBlock", [])
      }),
    dropFromPool: never("DropFromPool"),
    raiseMinimumFee: never("RaiseMinimumFee"),
    reorganise: World.lacking("Reorganise"),
    // Madara charges 2,023,259 L2 gas for the `__validate__` of an Argent 0.5.0 account, a Sierra 1.7 class, where
    // Sepolia and starknet-devnet charge about 290,000. It takes a transaction whose bounds do not pay for that, then
    // drops it at execution and keeps answering `RECEIVED` for it
    feeMultiplier: 4
  }
}

const madaraUrl = process.env.MADARA_RPC_URL ?? ""
const madaraAdminUrl = process.env.MADARA_ADMIN_RPC_URL ?? ""

export const madaraWorld = (kind: Accounts.AccountKind, fillerCalls?: Options["fillerCalls"]): World.Definition => {
  const node = madara(madaraUrl, madaraAdminUrl)
  const fill = fillOf(kind, fillerCalls)
  return definitionOf({
    name: `Madara 0.11.0-alpha.9 with ${kind.name} accounts${fillerCalls === undefined ? "" : " and a filler call"}`,
    node,
    kind,
    fillerCalls,
    disabled: madaraUrl === "" || madaraAdminUrl === ""
      ? "MADARA_RPC_URL and MADARA_ADMIN_RPC_URL are not both set"
      : undefined,
    prepare: declared(node, kind),
    declaration: World.declare({
      lane: "Counter",
      present: [
        "ManualBlocks",
        "VisiblePool",
        ...(fill === undefined ? ["FillSequence" as const] : []),
        "WithholdBroadcast",
        "RefuseBroadcast",
        "RefuseBroadcastForGood",
        "FailInBlock",
        "FailAtPrepare",
        "ForeignTransaction"
      ],
      absent: {
        ...STARKNET,
        ...(fill === undefined ? {} : { FillSequence: fill }),
        ReplaceByFee: "the mempool of Madara refuses every second transaction at a nonce it holds, whatever it pays",
        DropFromPool: "Madara has no method that removes a transaction from its mempool, and its `mempool_ttl`" +
          " evicted nothing in 0.11.0-alpha.9",
        RaiseMinimumFee: "the L2 gas price of a Madara devnet is fixed",
        Reorganise: "Madara has no method that removes a block it closed"
      }
    })
  })
}

// 10 STRK, which pays for a deployment and for the first transactions of the account. The account `madara --devnet`
// predeploys holds 10,000 STRK for every session of a run
const DEPLOYMENT_BALANCE = BigInt(10) * BigInt(10) ** BigInt(18)

// What the last session of a deployment world gives to the steps of `deploymentStories.ts` alone
let deploymentSession: {
  readonly address: StarknetAddress
  // gives the address what pays for its deployment and its first transactions
  readonly fund: Effect.Effect<void>
  // signs the first attempt of the key again, from the same payload and fees, and answers its hash
  readonly signAgain: (key: string) => Effect.Effect<string>
} | undefined

export const deployment = () => {
  if (deploymentSession === undefined) throw new Error("no session of a deployment world is open")
  return deploymentSession
}

type DeploymentPayload =
  | StarknetSubmission.StarknetSubmissionPayload
  | StarknetSubmission.StarknetDeployAccountSubmissionPayload
type DeploymentAttempt =
  | StarknetSubmission.StarknetSubmissionAttempt
  | StarknetSubmission.StarknetDeployAccountSubmissionAttempt

const deploys = (
  payload: DeploymentPayload
): payload is StarknetSubmission.StarknetDeployAccountSubmissionPayload => "classHash" in payload

// The session of a deployment world: an address that holds nothing and has no contract. A key that starts with
// `deployment` sends the `DEPLOY_ACCOUNT` of the account, through `StarknetSubmission.makeDeployAccount`, and any
// other key a transfer of the same account, through `StarknetSubmission.make`. One workflow runs both, as the stories
// have one per session: its submission gives each payload to its adapter. The two adapters answer the same lane, so
// the sequencer of the session orders the deployment and the transfers as it does for two workflows that share it
const openDeployment = ({ kind, node }: Pick<Options, "kind" | "node">) =>
  Effect.fnUntraced(function*(options: World.Options = {}) {
    refused.length = 0
    const { address, chain, deployment, network, provided, relayer, signer, to } = yield* account({
      node,
      kind,
      confirmations: options.confirmations ?? 0,
      deployed: false
    })

    const others: Array<Sent> = []
    let executions: Effect.Success<ReturnType<typeof makeExecutions>> | undefined
    const pending = Effect.sync((): ReadonlyArray<Sent> => [
      ...others,
      ...(executions?.executions() ?? []).flatMap(({ key }) =>
        executions!.attempts(key).flatMap((attempt) =>
          executions!.isWithheld(attempt) ? [] : [{ hash: attempt.hash, sender: address, nonce: attempt.sequence! }]
        )
      )
    ])
    const produceBlock = node.produceBlock(pending)

    const amounts = new Map<string, bigint>()
    const amountOf = (key: string) => {
      const amount = amounts.get(key) ?? BigInt(amounts.size + 1)
      amounts.set(key, amount)
      return amount
    }
    // another process signs the deployment of the same account, with other fees
    const rival = Effect.fnUntraced(function*(fees: StarknetRelayer.StarknetFees) {
      const signed = yield* relayer.signDeployAccount({ signer, ...deployment, fees })
      others.push({ hash: signed.hash, sender: address, nonce: BigInt(0) })
      return yield* relayer.broadcast(signed)
    }, Effect.orDie)

    const invokes = StarknetSubmission.make({ signer, network })
    const deployments = StarknetSubmission.makeDeployAccount({ signer, network })
    const submission: Submission.Submission<
      DeploymentPayload,
      StarknetSubmission.StarknetSubmissionPrepared,
      DeploymentAttempt,
      StarknetSubmission.StarknetSubmissionAttempt["hash"],
      StarknetSubmission.StarknetSubmissionFailure,
      StarknetSubmission.StarknetDeployAccountSubmissionError,
      StarknetRelayer.StarknetRelayer | StarknetRpc.StarknetRpc
    > = {
      schemas: {
        ...deployments.schemas,
        payload: Schema.Union([invokes.schemas.payload, deployments.schemas.payload]),
        attempt: Schema.Union([invokes.schemas.attempt, deployments.schemas.attempt])
      },
      prepare: (payload) => deploys(payload) ? deployments.prepare(payload) : invokes.prepare(payload),
      lane: (payload) => deploys(payload) ? deployments.lane(payload) : invokes.lane(payload),
      sign: ({ payload, previous, ...rest }) =>
        deploys(payload)
          ? deployments.sign({ ...rest, payload, previous: previous as never })
          : invokes.sign({ ...rest, payload, previous: previous as never }),
      broadcast: (attempt) =>
        Effect.tapError(deployments.broadcast(attempt as never), (error) => Effect.sync(() => refused.push(error))),
      observe: ({ attempts, payload, ...rest }) =>
        deploys(payload)
          ? deployments.observe({ ...rest, payload, attempts: attempts as never })
          : invokes.observe({ ...rest, payload, attempts: attempts as never }),
      replace: ({ attempts, payload, ...rest }) =>
        deploys(payload)
          ? deployments.replace({ ...rest, payload, attempts: attempts as never })
          : invokes.replace({ ...rest, payload, attempts: attempts as never })
    }
    const feeOf = (fees: StarknetRelayer.StarknetFees) => fees.resourceBounds.l2Gas.maxPricePerUnit + fees.tip
    const { feeCapPercent: _feeCapPercent, ...policy } = options.policy ?? {}
    const makeExecutions = () =>
      Executions.make({
        name: "StarknetDeployments",
        submission,
        policy: Effect.runSync(
          Submission.makePolicy({ rebroadcastAfter: "1 hour", replaceAfter: "1 hour", ...policy })
        ),
        pollInterval: "50 millis",
        retry: Schedule.spaced("50 millis"),
        isFinal: StarknetSubmission.isFinal,
        // a payload that fails at `prepare` names a class that deploys at another address than the signer's
        payloadOf: (key, payload): DeploymentPayload =>
          payload === "FailsAtPrepare"
            ? { ...deployment, classHash: "0x1" }
            : key.startsWith("deployment")
            ? deployment
            : { calls: [transfer(to, amountOf(key))] },
        attemptOf: ({ hash, nonce, signed }) => ({ hash, sequence: nonce, fee: feeOf(signed) }),
        answerOf,
        refusals: {
          retryable: new StarknetRpc.StarknetRpcError({
            reason: new JsonRpc.Unavailable({}),
            method: "starknet_addDeployAccountTransaction",
            endpoint: node.name,
            cause: "a broadcast the story makes fail"
          }),
          final: new StarknetRelayer.StarknetBroadcastError({
            reason: new StarknetRelayer.ValidationFailure(),
            cause: "a broadcast the story makes fail for good"
          })
        },
        layer: Layer.succeedContext(provided),
        direct: Layer.succeedContext(chain),
        until
      })
    const made = yield* makeExecutions()
    executions = made

    const firstOf = (key: string) => {
      const [first] = made.attempts(key)
      if (first === undefined) throw new Error(`no attempt was signed for ${key}`)
      return made.raw(first)
    }
    deploymentSession = {
      address,
      fund: Effect.orDie(Effect.provide(node.fund(address, DEPLOYMENT_BALANCE), chain)),
      signAgain: (key) =>
        Effect.suspend(() => {
          const { signed: { resourceBounds, tip } } = firstOf(key)
          return Effect.orDie(relayer.signDeployAccount({ signer, ...deployment, fees: { resourceBounds, tip } }))
        }).pipe(Effect.map(({ hash }) => hash))
    }
    return {
      ...made,
      produceBlock,
      dropFromPool: (attempt) => node.dropFromPool(attempt.hash),
      raiseMinimumFee: never("RaiseMinimumFee"),
      reorganise: node.reorganise,
      outbid: (key, percent) =>
        Effect.suspend(() => {
          const { signed } = firstOf(key)
          const { l2Gas } = signed.resourceBounds
          return rival({
            resourceBounds: {
              ...signed.resourceBounds,
              l2Gas: { ...l2Gas, maxPricePerUnit: percentOf(l2Gas.maxPricePerUnit, percent) }
            },
            tip: percentOf(signed.tip, percent)
          })
        }),
      passValidity: never("Expiry"),
      // the attempts of the key are withheld: another `DEPLOY_ACCOUNT` of the account, which offers one FRI more as
      // its tip, lands
      useSequence: (key) =>
        Effect.suspend(() => {
          const { signed } = firstOf(key)
          return rival({ resourceBounds: signed.resourceBounds, tip: signed.tip + BigInt(1) }).pipe(
            Effect.andThen(Effect.repeat(produceBlock, { times: options.confirmations ?? 0 }))
          )
        })
    } satisfies World.Session
  })

// what a deployment world lacks, whatever its node
const DEPLOYMENT = {
  ...STARKNET,
  FillSequence: "only the DEPLOY_ACCOUNT of an address uses its nonce 0, so the adapter of a deployment has no fill",
  RaiseMinimumFee: "the session of a deployment leaves the L2 gas price of its node as it is",
  FailInBlock: "a sequencer never reverts a DEPLOY_ACCOUNT: one that fails is left out of its block"
} as const

const deploymentDefinitionOf = (
  options: Pick<Options, "kind" | "node"> & {
    readonly name: string
    readonly declaration: ReturnType<typeof World.declare>
    readonly disabled: string | undefined
    readonly prepare?: Effect.Effect<void> | undefined
  }
): World.Definition => ({
  name: options.name,
  ...options.declaration,
  live: true,
  disabled: options.disabled,
  layer: Layer.effect(
    World.World,
    Effect.as(
      options.disabled === undefined ? options.prepare ?? Effect.void : Effect.void,
      World.World.of({ name: options.name, ...options.declaration, open: openDeployment(options) })
    )
  )
})

export const devnetDeploymentWorld = (kind: Accounts.AccountKind): World.Definition => {
  const node = devnet(devnetUrl)
  return deploymentDefinitionOf({
    name: `starknet-devnet 0.12.0 deploying ${kind.name} accounts`,
    node,
    kind,
    disabled: devnetUrl === "" ? "STARKNET_DEVNET_DEMAND_RPC_URL is not set" : undefined,
    prepare: declared(node, kind),
    declaration: World.declare({
      lane: "Counter",
      present: [
        "ManualBlocks",
        "VisiblePool",
        "Reorganise",
        "WithholdBroadcast",
        "RefuseBroadcast",
        "RefuseBroadcastForGood",
        "ForeignTransaction",
        "FailAtPrepare"
      ],
      absent: {
        ...DEPLOYMENT,
        ReplaceByFee: `${NO_MEMPOOL}, so a second transaction at its nonce is refused as a used nonce`,
        DropFromPool: `${NO_MEMPOOL}, and has no method that removes it from that block`
      }
    })
  })
}

export const madaraDeploymentWorld = (kind: Accounts.AccountKind): World.Definition => {
  const node = madara(madaraUrl, madaraAdminUrl)
  return deploymentDefinitionOf({
    name: `Madara 0.11.0-alpha.9 deploying ${kind.name} accounts`,
    node,
    kind,
    disabled: madaraUrl === "" || madaraAdminUrl === ""
      ? "MADARA_RPC_URL and MADARA_ADMIN_RPC_URL are not both set"
      : undefined,
    prepare: declared(node, kind),
    declaration: World.declare({
      lane: "Counter",
      present: [
        "ManualBlocks",
        "VisiblePool",
        "WithholdBroadcast",
        "RefuseBroadcast",
        "RefuseBroadcastForGood",
        "ForeignTransaction",
        "FailAtPrepare"
      ],
      absent: {
        ...DEPLOYMENT,
        ReplaceByFee: "the mempool of Madara refuses every second transaction at a nonce it holds, whatever it pays",
        DropFromPool: "Madara has no method that removes a transaction from its mempool, and its `mempool_ttl`" +
          " evicted nothing in 0.11.0-alpha.9",
        Reorganise: "Madara has no method that removes a block it closed"
      }
    })
  })
}

// The sequencer model with balances: an address pays for its `DEPLOY_ACCOUNT` with what the story gives it
export const modelDeploymentWorld: World.Definition = (() => {
  const model = SequencerModel.start({ balances: true })
  const declaration = World.declare({
    lane: "Counter",
    present: [
      "ManualBlocks",
      "VisiblePool",
      "ReplaceByFee",
      "DropFromPool",
      "WithholdBroadcast",
      "RefuseBroadcast",
      "RefuseBroadcastForGood",
      "ForeignTransaction",
      "FailAtPrepare"
    ],
    absent: { ...DEPLOYMENT, Reorganise: "the model keeps every block it closes, as a Starknet sequencer does" }
  })
  const name = "a model of the Starknet sequencer (Apollo rules read in its source) deploying accounts"
  return {
    name,
    ...declaration,
    live: true,
    disabled: undefined,
    layer: Layer.effect(
      World.World,
      Effect.map(model, (server) =>
        World.World.of({
          name,
          ...declaration,
          open: openDeployment({
            kind: undefined,
            node: {
              name: "sequencer model",
              url: server.url,
              network: SequencerModel.NETWORK,
              funder: undefined,
              fund: (address, amount = BALANCE) => server.fund(address, amount),
              produceBlock: () => server.produceBlock,
              dropFromPool: server.expire,
              raiseMinimumFee: never("RaiseMinimumFee"),
              reorganise: World.lacking("Reorganise")
            }
          })
        }))
    )
  }
})()

// The sequencer model, one per world: see `sequencerModel.ts` for what it reproduces and where each rule comes from
const modelWorldOf = (refusesNoCall: boolean): World.Definition => {
  const model = SequencerModel.start({ refusesNoCall })
  const node: Node = {
    name: "sequencer model",
    url: "",
    network: SequencerModel.NETWORK,
    funder: undefined,
    fund: () => Effect.void,
    produceBlock: () => Effect.void,
    dropFromPool: never("DropFromPool"),
    raiseMinimumFee: never("RaiseMinimumFee"),
    reorganise: World.lacking("Reorganise")
  }
  const declaration = World.declare({
    lane: "Counter",
    present: [
      "ManualBlocks",
      "VisiblePool",
      "ReplaceByFee",
      ...(refusesNoCall ? [] : ["FillSequence" as const]),
      "DropFromPool",
      "RaiseMinimumFee",
      "WithholdBroadcast",
      "RefuseBroadcast",
      "RefuseBroadcastForGood",
      "ForeignTransaction"
    ],
    absent: {
      ...STARKNET,
      ...(refusesNoCall
        ? { FillSequence: "the accounts of this model refuse an INVOKE that runs no call, which is what fill signs" }
        : {}),
      Reorganise: "the model keeps every block it closes, as a Starknet sequencer does",
      FailInBlock: "the model runs no contract: every transaction it takes into a block succeeds",
      FailAtPrepare: "the model runs no contract: its estimate never reverts"
    }
  })
  const name = `a model of the Starknet sequencer (Apollo rules read in its source)${
    refusesNoCall ? " whose accounts refuse an INVOKE without a call" : ""
  }`
  return {
    name,
    ...declaration,
    live: true,
    disabled: undefined,
    layer: Layer.effect(
      World.World,
      Effect.map(model, (server) =>
        World.World.of({
          name,
          ...declaration,
          open: open({
            kind: undefined,
            node: {
              ...node,
              url: server.url,
              produceBlock: () => server.produceBlock,
              dropFromPool: server.expire,
              raiseMinimumFee: server.setL2GasPrice
            }
          })
        }))
    )
  }
}

export const modelWorld: World.Definition = modelWorldOf(false)

// the model with accounts that validate as a Braavos 1.2.0 account does
export const modelWorldRefusingNoCall: World.Definition = modelWorldOf(true)
