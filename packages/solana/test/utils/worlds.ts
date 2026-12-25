// The world of the behaviour stories on a real Solana validator: the real `TransactionWorkflow` over
// `SolanaSubmission`, for a new funded account per story. It runs with `SOLANA_TEST_VALIDATOR_RPC_URL`, and is
// skipped otherwise.
//
// The validator starts with `solana-test-validator --reset --ticks-per-slot 16`: a slot then lasts 100 milliseconds
// in place of 400, so the 150 blocks of a blockhash pass in about 20 seconds. Agave 3.1.10 skips slots under 16
// ticks, and Agave 4.5.2 stalls.
//
// A second node, which does not vote and started from a snapshot of the validator, gives the stories of `stories.ts`
// a ledger that holds a part of the chain only:
//
// - `SOLANA_RPC_NODE_URL`: its RPC URL.
// - `SOLANA_RPC_NODE_SEED`: the file `SolanaSubmission.seed.test.ts` wrote before that snapshot was taken.
// - `SOLANA_RPC_NODE_CONTAINER`: the name of its Docker container, which a story pauses to make the node lag.
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import type { SolanaAddress } from "@effect-blockchain/solana/SolanaAddress"
import type * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import type * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import type * as Core from "@effect-blockchain/workflow/test/stories/core/Story"
import * as Executions from "@effect-blockchain/workflow/test/stories/Executions"
import * as Provider from "@effect-blockchain/workflow/test/stories/Provider"
import * as World from "@effect-blockchain/workflow/test/stories/World"
import * as Arr from "effect/Array"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { execFile } from "node:child_process"
import * as fs from "node:fs"
import { funded, generate, layerOf, SOL, transfer } from "./validator.ts"

const url = process.env.SOLANA_TEST_VALIDATOR_RPC_URL ?? ""

const second = {
  url: process.env.SOLANA_RPC_NODE_URL ?? "",
  seed: process.env.SOLANA_RPC_NODE_SEED ?? "",
  container: process.env.SOLANA_RPC_NODE_CONTAINER ?? ""
}

// What a Solana node can do beside the capabilities of the shared vocabulary: the stories of `stories.ts` name them
export type Capability =
  | World.Capability
  // a block is confirmed some slots before it is finalized, so a transaction is read `Included` in between
  | "ConfirmedBeforeFinalized"
  // a second node whose ledger starts after a transaction that landed, written in the seed file
  | "PartialLedgerNode"
  // the second node can be stopped and started again, so that it lags behind the validator
  | "PausableNode"

export type Definition = Core.Definition<Capability, World.World>

export type Story = Core.Story<Capability, World.World>

// The compute unit price `prepare` answers, in micro-lamports. It is fixed: the recent prioritization fees of a
// validator are moved by every transaction it takes, the ones of another test file included
const PRICE = BigInt(1000)

// what a key transfers: more than the rent-exempt minimum of the account that receives it, 890,880 lamports
const AMOUNT = SOL / BigInt(1000)

const percentOf = (value: bigint, percent: number) => value * BigInt(Math.round(percent)) / BigInt(100)

const Reply = Schema.Struct({
  result: Schema.Struct({ value: Schema.NullOr(Schema.Struct({ data: Schema.Tuple([Schema.String, Schema.String]) })) })
})

// The feature account of SIMD-0326, the Alpenglow consensus: a byte 1 then the slot it was activated at. Under
// Alpenglow a block is finalized in the slot that confirms it (`A1pengvuM6JEcyNuTnMqepBKhwHE3N6PmUrdATGawhJS` in
// https://github.com/anza-xyz/agave/blob/v4.5.2/feature-set/src/lib.rs)
const alpenglow = url === "" ? false : await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: ["A1pengvuM6JEcyNuTnMqepBKhwHE3N6PmUrdATGawhJS", { encoding: "base64", commitment: "processed" }]
  })
}).then(async (response) => {
  const account = Schema.decodeUnknownSync(Reply)(await response.json()).result.value
  return account !== null && Buffer.from(account.data[0], "base64")[0] === 1
})

// the params of `getSignatureStatuses`: the signatures, then the config
const SignatureStatusesParams = Schema.Tuple([Schema.Array(Schema.String), Schema.Unknown])

const SeedFile = Schema.fromJsonString(Schema.toCodecJson(SolanaSubmission.SolanaAttempt))

// the attempt that landed before the second node took its snapshot
export const writeSeed = (file: string, attempt: SolanaSubmission.SolanaAttempt): void =>
  fs.writeFileSync(file, Schema.encodeSync(SeedFile)(attempt))

const seed = second.seed !== "" && fs.existsSync(second.seed)
  ? Schema.decodeSync(SeedFile)(fs.readFileSync(second.seed, "utf8"))
  : undefined

const shared = World.declare({
  lane: "None",
  present: ["Expiry", "WithholdBroadcast", "RefuseBroadcast", "FailAtPrepare"],
  absent: {
    ManualBlocks: "a validator closes its slots by itself",
    VisiblePool: "a node does not expose the transactions it has not processed",
    ReplaceByFee: "nothing ties two transactions together: `replace` signs only once every attempt expired",
    FillSequence: "a transaction carries no sequence, and `SolanaSubmission` has no `fill`",
    DropFromPool: "a validator has no method that drops a transaction it received",
    RaiseMinimumFee: "a validator has no minimum priority fee to raise",
    Reorganise: "a validator alone never leaves a block it produced",
    RefuseBroadcastForGood: "`SolanaSubmission.isFinal` accepts no error of `broadcast`",
    FailInBlock: "the preflight of `broadcast` refuses a transaction that would fail in its block",
    ForeignTransaction: "a transaction carries no sequence that another one could use",
    ...World.withoutProvider
  }
})

const own: Partial<Record<Capability, string>> = {
  ...(alpenglow
    ? { ConfirmedBeforeFinalized: "under Alpenglow a block is finalized in the slot that confirms it" }
    : {}),
  ...(second.url !== "" && seed !== undefined
    ? {}
    : { PartialLedgerNode: "SOLANA_RPC_NODE_URL and SOLANA_RPC_NODE_SEED name no second node and its seed file" }),
  ...(second.url !== "" && second.container !== ""
    ? {}
    : { PausableNode: "SOLANA_RPC_NODE_URL and SOLANA_RPC_NODE_CONTAINER name no second node in a container" })
}

const declaration: Pick<Definition, "capabilities" | "absent"> = {
  capabilities: new Set<Capability>([
    ...shared.capabilities,
    ...(["ConfirmedBeforeFinalized", "PartialLedgerNode", "PausableNode"] as const).filter((capability) =>
      own[capability] === undefined
    )
  ]),
  absent: { ...shared.absent, ...own }
}

type Chain = Context.Context<SolanaRelayer.SolanaRelayer | SolanaRpc.SolanaRpc>

// An `Included` observation of the adapter, and the finalized slot of the validator read right after it
export interface Included {
  readonly hash: string
  readonly block: bigint
  readonly finalized: bigint
}

// What the session of a story holds beside `World.Session`, for the steps of `steps.ts`
export interface Node {
  readonly capabilities: ReadonlySet<Capability>
  readonly signer: SolanaSigner.SolanaSigner
  // the account every transfer of the story pays, which nothing else funds
  readonly recipient: SolanaAddress
  readonly amountOf: (key: string) => bigint
  readonly payloadOf: (key: string) => SolanaSubmission.SolanaPayload
  // the adapter of the account, as the workflow of the session calls it
  readonly submission: SolanaSubmission.SolanaSubmission
  readonly policy: Submission.Policy
  readonly raw: (attempt: World.Attempt) => SolanaSubmission.SolanaAttempt
  // the relayer and the RPC of the validator
  readonly validator: Chain
  // `hold`: the status reads of the workflow and of `statusOf` get no answer, until `release`
  readonly observations: { readonly hold: Effect.Effect<void>; readonly release: Effect.Effect<void> }
  // every `Included` answer the adapter gave to the workflow and to `statusOf`, in order
  readonly included: () => ReadonlyArray<Included>
  // the second node, when the world has one
  readonly second: {
    readonly chain: Chain
    readonly seed: SolanaSubmission.SolanaAttempt | undefined
    // `PausableNode`: the node stops, its requests included, and runs again
    readonly pause: Effect.Effect<void>
    readonly resume: Effect.Effect<void>
  } | undefined
}

const nodes = new WeakMap<World.Session, Node>()

// what the session of a story of this world holds beside `World.Session`
export const nodeOf = (session: World.Session): Node => {
  const node = nodes.get(session)
  if (node === undefined) throw new Error("the session is not one of a Solana world")
  return node
}

// answers whether Docker did it: a container that is not paused refuses `unpause`
const docker = (command: "pause" | "unpause") =>
  Effect.callback<boolean>((resume) => {
    execFile("docker", [command, second.container], (error) => resume(Effect.succeed(error === null)))
  })

const dockerOrDie = (command: "pause" | "unpause") =>
  Effect.flatMap(
    docker(command),
    (done) => done ? Effect.void : Effect.die(new Error(`docker ${command} ${second.container} failed`))
  )

// Waits on the clock of the validator: a wait fails once the validator produced WAIT slots, or no slot for STALL.
// The longest wait of a story is the expiry of an attempt, 150 blocks and the slots that finalize the last one: about
// 190 slots, 22 seconds on Agave 3.1.10 at 16 ticks per slot. A machine that slows the validator slows the bound too
const WAIT = BigInt(600)
const STALL = 30_000
const until = (slot: Effect.Effect<bigint>) => () => (what: string, condition: Effect.Effect<boolean>) =>
  Effect.gen(function*() {
    const start = yield* slot
    let head = start
    let moved = yield* Clock.currentTimeMillis
    while (!(yield* condition)) {
      const now = yield* Clock.currentTimeMillis
      const next = yield* slot
      if (next > head) {
        head = next
        moved = now
      }
      if (head - start > WAIT) {
        return yield* Effect.die(new Error(`${what} did not come within ${WAIT} slots of the validator`))
      }
      if (now - moved > STALL) {
        return yield* Effect.die(new Error(`${what} did not come, and the validator produced no slot for 30 seconds`))
      }
      yield* Effect.sleep("50 millis")
    }
  })

// The timeout of one story in milliseconds. The waits of a story are bounded in slots, and this one only stops a
// story that waits on nothing
export const timeout = 600_000

const open = Effect.fnUntraced(function*(options: World.Options = {}) {
  const relayer = { confirmations: options.confirmations ?? 0, fees: () => ({ computeUnitPrice: PRICE }) }
  const validator = yield* Layer.build(layerOf({ name: "validator", url }, relayer).pipe(Layer.orDie))
  // what the workflow runs on: the provider of the world when it has one
  const provider = yield* Provider.Current
  const provided = provider === undefined
    ? validator
    : yield* Layer.build(layerOf({ name: "validator", url }, relayer, provider).pipe(Layer.orDie))
  const signer = yield* funded.pipe(Effect.provide(validator), Effect.orDie)
  const recipient = (yield* Effect.orDie(generate)).address
  const { feeCapPercent, ...policy } = options.policy ?? {}
  // Each key transfers its own amount: two keys signing the same transfer with the same blockhash would sign the
  // same transaction
  const amounts = new Map<string, bigint>()
  const amountOf = (key: string) => {
    const amount = amounts.get(key) ?? AMOUNT + BigInt(amounts.size)
    amounts.set(key, amount)
    return amount
  }
  const adapter = SolanaSubmission.make({ signer })
  const finalizedSlot = Context.get(validator, SolanaRpc.SolanaRpc).getSlot({ commitment: "finalized" })
  let held: Deferred.Deferred<void> | undefined
  const included: Array<Included> = []
  // The status reads of the workflow pass here: a story holds them, and each `Included` answer is recorded with the
  // finalized slot read right after it. That slot only rises, so it bounds the one of the answer
  const submission: SolanaSubmission.SolanaSubmission = {
    ...adapter,
    observe: (observed) =>
      Effect.suspend(() => held === undefined ? Effect.void : Deferred.await(held)).pipe(
        Effect.andThen(adapter.observe(observed)),
        Effect.tap((observation) =>
          observation._tag !== "Included" ? Effect.void : Effect.map(finalizedSlot, (finalized) => {
            included.push({ hash: observation.hash, block: observation.block, finalized })
          })
        )
      )
  }
  const resolved = yield* Effect.orDie(Submission.makePolicy({
    rebroadcastAfter: "1 hour",
    replaceAfter: "1 hour",
    ...policy,
    feeCap: feeCapPercent === undefined ? undefined : percentOf(PRICE, feeCapPercent)
  }))
  const executions = yield* Executions.make({
    name: "SolanaTransfers",
    submission,
    policy: resolved,
    pollInterval: "100 millis",
    retry: Schedule.spaced("100 millis"),
    isFinal: SolanaSubmission.isFinal,
    // a transfer of ten times the balance of the account fails in the simulation of `prepare`
    payloadOf: (key, payload): SolanaSubmission.SolanaPayload => ({
      instructions: [
        transfer(signer.address, recipient, payload === "FailsAtPrepare" ? SOL * BigInt(10) : amountOf(key))
      ]
    }),
    attemptOf: ({ computeUnitPrice, hash }) => ({ hash, sequence: undefined, fee: computeUnitPrice }),
    // the adapter names no refusal the vocabulary knows: a blockhash that is not found, a fee payer without funds
    // and a failed simulation
    answerOf: () => "Refused",
    refusals: {
      retryable: new SolanaRpc.SolanaRpcError({
        reason: new JsonRpc.Unavailable({}),
        method: "sendTransaction",
        endpoint: "validator",
        cause: "a broadcast the story makes fail"
      })
    },
    layer: Layer.succeedContext(provided),
    direct: Layer.succeedContext(validator),
    until: until(Effect.orDie(Context.get(validator, SolanaRpc.SolanaRpc).getSlot({ commitment: "confirmed" })))
  })
  const rpc = Context.get(validator, SolanaRpc.SolanaRpc)
  const height = (commitment: SolanaRpc.SolanaCommitment) => Effect.orDie(rpc.getBlockHeight({ commitment }))

  const chain = second.url === "" ? undefined : yield* Layer.build(
    layerOf({ name: "rpc-node", url: second.url }, { confirmations: options.confirmations ?? 0 }).pipe(Layer.orDie)
  )
  // a story that fails while the node is stopped leaves it running for the next one
  if (chain !== undefined && second.container !== "") yield* Effect.addFinalizer(() => docker("unpause"))

  const session: World.Session = {
    ...executions,
    produceBlock: Effect.gen(function*() {
      const head = yield* height("confirmed")
      yield* executions.until("the next block of the validator", Effect.map(height("confirmed"), (next) => next > head))
    }),
    dropFromPool: () => World.lacking("DropFromPool"),
    raiseMinimumFee: () => World.lacking("RaiseMinimumFee"),
    reorganise: World.lacking("Reorganise"),
    outbid: () => World.lacking("ReplaceByFee"),
    // A transaction can land while the block height is at most its `lastValidBlockHeight`: once a finalized block is
    // above it, no fork holds the attempt, and the adapter can prove it `Expired`
    passValidity: Effect.fnUntraced(function*(key) {
      const attempts = executions.attempts(key)
      if (attempts.length === 0) return yield* Effect.die(new Error(`no attempt was signed for ${key}`))
      if (!attempts.every(executions.isWithheld)) {
        return yield* Effect.die(new Error(`an attempt of ${key} is not withheld: a block could take it`))
      }
      const last = attempts.map((attempt) => executions.raw(attempt).lastValidBlockHeight).reduce((a, b) =>
        a > b ? a : b
      )
      yield* executions.until(
        `a finalized block above the last valid block height of ${key}`,
        Effect.map(height("finalized"), (finalized) => finalized > last)
      )
    }),
    useSequence: () => World.lacking("ForeignTransaction")
  }
  nodes.set(session, {
    capabilities: declaration.capabilities,
    signer,
    recipient,
    amountOf,
    payloadOf: (key) => ({ instructions: [transfer(signer.address, recipient, amountOf(key))] }),
    submission: adapter,
    policy: resolved,
    raw: executions.raw,
    validator,
    included: () => included,
    observations: {
      hold: Effect.gen(function*() {
        held = yield* Deferred.make<void>()
      }),
      release: Effect.suspend(() => {
        const waiting = held
        held = undefined
        return waiting === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(waiting, undefined))
      })
    },
    second: chain === undefined
      ? undefined
      : { chain, seed, pause: dockerOrDie("pause"), resume: dockerOrDie("unpause") }
  })
  return session
})

// What `Provider.withProxy` needs of a Solana node: the methods `SolanaRelayer` sends for each role, and the reads a
// node that lags answers at its own slot. Such a node knows no signature it has not processed yet
export const provider: Provider.Options = {
  upstream: url,
  // the `context.slot` of `getSignatureStatuses`
  headInAnswers: true,
  methods: {
    broadcast: ["sendTransaction"],
    sequence: [],
    prepare: ["simulateTransaction"],
    transaction: ["getSignatureStatuses"],
    freeze: [
      ...(["processed", "confirmed", "finalized"] as const).map((commitment) => ({
        method: "getSlot",
        params: [{ commitment }]
      })),
      { method: "getEpochInfo", params: [{ commitment: "finalized" }] },
      { method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] },
      { method: "getFirstAvailableBlock" },
      { method: "minimumLedgerSlot" }
    ],
    stale: {
      getSlot: "Frozen",
      getBlockHeight: "Frozen",
      getEpochInfo: "Frozen",
      getLatestBlockhash: "Frozen",
      getFirstAvailableBlock: "Frozen",
      minimumLedgerSlot: "Frozen",
      getSignatureStatuses: {
        unknown: async (frozen, { params }) => ({
          context: { slot: await frozen("getSlot", [{ commitment: "processed" }]) },
          value: Arr.map(Schema.decodeUnknownSync(SignatureStatusesParams)(params)[0], () => null)
        })
      }
    }
  }
}

const name = alpenglow ? "a Solana validator under Alpenglow" : "a Solana validator"

export const validatorWorld: Definition = {
  name,
  ...declaration,
  live: true,
  disabled: url === "" ? "SOLANA_TEST_VALIDATOR_RPC_URL is not set" : undefined,
  layer: Layer.succeed(World.World, World.World.of({ name, ...shared, open }))
}
