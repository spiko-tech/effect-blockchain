// The world of the behaviour stories on a local Stellar network: `stellar/quickstart --local --enable rpc`, which
// closes a ledger every second. It runs the real `TransactionWorkflow` over `StellarSubmission`, for a new account per
// story, with `QUICKSTART_RPC_URL`, and is skipped otherwise. `utils/quickstart.ts` tells how to start the node.
//
// A story cannot stop the ledgers. It keeps a transaction in the queue of the validator by lowering the operations a
// ledger holds below the ones of the transaction, with `QUICKSTART_ADMIN_URL`: the `HoldInQueue` capability.
//
// A second world runs the same workflow with a `feePayer`: an account of its own signs and pays the fee bump of every
// attempt, and the account of the session holds its minimum balance alone. It moves a token it issues, as an account
// without XLM can pay no amount of it.
import * as Submission from "@effect-blockchain/core/Submission"
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import * as StellarSigner from "@effect-blockchain/stellar/StellarSigner"
import * as StellarSubmission from "@effect-blockchain/stellar/StellarSubmission"
import { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import type * as Core from "@effect-blockchain/workflow/test/stories/core/Story"
import * as Executions from "@effect-blockchain/workflow/test/stories/Executions"
import type * as FaultProxy from "@effect-blockchain/workflow/test/stories/FaultProxy"
import * as Provider from "@effect-blockchain/workflow/test/stories/Provider"
import * as World from "@effect-blockchain/workflow/test/stories/World"
import { Asset, FeeBumpTransaction, Keypair, Networks, Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk"
import * as Arr from "effect/Array"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { adminUrl, LEDGER_LIMIT, poll, setLedgerLimit, url } from "./quickstart.ts"

// The capabilities of the stories of this package: the ones of the shared stories, and three more.
// - `HoldInQueue`: the world keeps the transactions of a session in the queue of the validator and out of the
//   ledgers, until it lets them through or the validator drops them, 4 ledgers after it queued them.
// - `OwnFees`: the account of the session pays its fees. Its first attempt is its transaction itself, which the node
//   also finds under the hash of a fee bump that carried it.
// - `FeePayer`: another account signs and pays a fee bump around every attempt, the first one included, and the
//   account of the session holds its minimum balance alone.
export type Capability = World.Capability | "HoldInQueue" | "OwnFees" | "FeePayer"

// The payments of a transaction of a story. More than `HELD_LIMIT`, so that a ledger limited to it has no room for
// the transaction, and its fee bump, which counts as one more operation, still fits in the queue of two such ledgers
export const OPERATIONS = 11

// the place of the operation a story plans to be refused, among the payments of its transaction
export const REFUSED_OPERATION = 5

// what a held ledger takes: a transaction of another suite with fewer operations still lands
const HELD_LIMIT = 10

// the inclusion fee per operation of a first attempt, in stroops: the base fee of the network, whatever the recent fees
export const FEE = BigInt(100)

// The ledgers after the latest one that bound an attempt: 12 unless a story provides another number. More than a
// story lets pass before its attempt reaches the node, and few enough to wait for: a story that lets an attempt
// expire lasts that many seconds
export const Validity = Context.Reference<number>("@effect-blockchain/stellar/test/utils/worlds/Validity", {
  defaultValue: () => 12
})

// the accounts created at once: a suite opens one session per story
const ACCOUNTS = 40

// The accounts created at once in the world of a fee payer. Each takes 3 operations of the transaction that creates
// them, which holds 100: the account, the trustline of the bank to its token, and its fee payer
const ACCOUNTS_WITH_A_FEE_PAYER = 30

// The balance of an account of the world of a fee payer, in XLM: the minimum balance of an account without entries,
// 2 base reserves of 0.5 XLM. It can pay no fee and no amount, and a signer it adds needs one more base reserve
const MINIMUM_BALANCE = "1"
const MINIMUM_BALANCE_WITH_A_SIGNER = "1.5"

// the token an account of that world issues, and pays to the bank
const TOKEN = "TKN"

// what the bank gives a fee payer that a story left without balance, in XLM
const REFILL = "10"

// The fee payer of the sessions a story opens: a new account for each session unless the story provides one, which
// is how two sessions share theirs
export const FeePayer = Context.Reference<StellarSigner.StellarSigner | undefined>(
  "@effect-blockchain/stellar/test/utils/worlds/FeePayer",
  { defaultValue: () => undefined }
)

const percentOf = (value: bigint, percent: number) => value * BigInt(Math.round(percent)) / BigInt(100)

// the amount of a payment, in stroops
const stroops = (amount: number) => (amount / 10_000_000).toFixed(7)

// What the node answers to an envelope, as `sendTransaction` gives it. `code` and `feeCharged` come with `ERROR`:
// the result code, and the lowest fee the node would take when the code is `txInsufficientFee`
export interface NodeAnswer {
  readonly status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR"
  readonly code?: string
  readonly feeCharged?: bigint
}

// What a story of this package reads and does beside the `World.Session`
export interface Node {
  // the account that signs the transactions of the session, whose sequence number they use
  readonly source: StellarSigner.StellarSigner
  // `FeePayer`: the account that signs and pays the fee bump of every attempt of the session
  readonly feePayer: StellarSigner.StellarSigner | undefined
  // the balance of an account in stroops and its sequence number, as the node stores them
  readonly account: (address: string) => Effect.Effect<{ readonly balance: bigint; readonly sequence: bigint }>
  // the fee bump the attempt is: the account that pays it, the fee it offers, and the fee of the transaction it wraps
  readonly feeBump: (
    attempt: World.Attempt
  ) => { readonly feeSource: string; readonly fee: bigint; readonly innerFee: bigint } | undefined
  // The account of the session signs a payment that offers the fee of the network from its own balance, and the
  // node answers. No transaction of the account is at the node
  readonly sendPaidBySource: Effect.Effect<NodeAnswer>
  // `FeePayer`: the fee payer pays the bank all it holds above its minimum balance, in a ledger
  readonly drainFeePayer: Effect.Effect<void>
  // `FeePayer`: the bank pays the fee payer, in a ledger
  readonly fundFeePayer: Effect.Effect<void>
  // The attempt of the adapter behind an attempt of the session
  readonly raw: (attempt: World.Attempt) => StellarSubmission.StellarSubmissionAttempt
  // `HoldInQueue`: from now on a ledger has no room for a transaction of the session, which the validator queues
  readonly hold: Effect.Effect<void>
  // `HoldInQueue`: the ledgers have room again, and the next one takes what the validator queues
  readonly letThrough: Effect.Effect<void>
  // sends the envelope of the attempt to the node itself, and answers what it says
  readonly send: (attempt: World.Attempt) => Effect.Effect<NodeAnswer>
  // Sends the attempt with the `broadcast` of the adapter, and answers its error with the verdict of
  // `StellarSubmission.isFinal` at the `broadcast` step, `undefined` when the adapter reads a success
  readonly refusal: (attempt: World.Attempt) => Effect.Effect<
    { readonly error: StellarSubmission.StellarSubmissionError; readonly final: boolean } | undefined
  >
  // Another process holding the key of the account sends a payment of its own, at the sequence number of the first
  // attempt of the key or at the next one, and the node answers
  readonly sendAnother: (key: string, at: "SameSequence" | "NextSequence") => Effect.Effect<NodeAnswer>
  // Another account wraps the transaction of the key in a fee bump it pays, of `fee` stroops per operation: an
  // envelope the workflow never signs, whatever the fee
  readonly sendFeeBump: (key: string, fee: bigint) => Effect.Effect<NodeAnswer>
  // The next transaction submitted for the key carries, among its payments, an operation the node refuses when it
  // receives the transaction. `Malformed` creates the signing account itself, which no ledger can make valid.
  // `Unauthorized` pays from another account, which has not made the signing account one of its signers
  readonly plan: (key: string, operation: "Malformed" | "Unauthorized") => Effect.Effect<void>
  // the other account of `Unauthorized` makes the signing account one of its signers, in a ledger
  readonly authorize: Effect.Effect<void>
  // how many times the workflow and the story called the `broadcast` of the adapter for the attempt
  readonly broadcasts: (attempt: World.Attempt) => number
  // what the node stores for a hash
  readonly transaction: (hash: string) => Effect.Effect<StellarRpc.StellarTransactionInfo>
  readonly latestLedger: Effect.Effect<bigint>
}

const nodes = new WeakMap<World.Session, Node>()

// the node of a session this world opened
export const nodeOf = (session: World.Session): Node => {
  const node = nodes.get(session)
  if (node === undefined) throw new Error("the session is not one of the Stellar quickstart world")
  return node
}

const declaration = World.declare({
  lane: "Lease",
  present: [
    "ReplaceByFee",
    "Expiry",
    "WithholdBroadcast",
    "RefuseBroadcast",
    "RefuseBroadcastForGood",
    "FailInBlock",
    "FailAtPrepare",
    "ForeignTransaction"
  ],
  absent: {
    ManualBlocks:
      "the local network closes a ledger every second, and a validator behind Stellar RPC has no manual close",
    VisiblePool: "Stellar RPC only knows the transactions of closed ledgers: `observe` never answers `Pending`",
    FillSequence: "a sequence number no transaction used leaves no gap: `StellarSubmission` has no `fill`",
    DropFromPool: "a validator drops a transaction only by itself, 4 ledgers after it queued it, and bans its hash",
    RaiseMinimumFee: "the base fee changes by a network upgrade, which every suite sharing the node would pay",
    Reorganise: "a closed ledger is never reverted",
    ...World.withoutProvider
  }
})

const hold = adminUrl === ""
  ? {
    present: [] as const,
    absent: { HoldInQueue: "QUICKSTART_ADMIN_URL is not set: the ledger limit is an upgrade of the validator" }
  }
  : { present: ["HoldInQueue"] as const, absent: {} }

// who pays the fees of a session: its own account, or a fee payer
const fees = (feePayer: boolean) =>
  feePayer
    ? {
      present: ["FeePayer"] as const,
      absent: { OwnFees: "a fee payer pays every attempt of the account: its first attempt is already a fee bump" }
    }
    : {
      present: ["OwnFees"] as const,
      absent: { FeePayer: "the account of the session pays its own fees: it signs no fee bump before a replacement" }
    }

const capabilitiesOf = (feePayer: boolean): Pick<Core.Capabilities<Capability>, "capabilities" | "absent"> => ({
  capabilities: new Set<Capability>([...declaration.capabilities, ...hold.present, ...fees(feePayer).present]),
  absent: { ...declaration.absent, ...hold.absent, ...fees(feePayer).absent }
})

// waits in real time: the longest wait is the validity of an attempt
const until = () => (what: string, condition: Effect.Effect<boolean>) =>
  condition.pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("50 millis") }),
    Effect.timeoutOrElse({
      duration: "40 seconds",
      orElse: () => Effect.die(new Error(`${what} did not come within 40 seconds`))
    }),
    Effect.asVoid
  )

const answerOf = (error: StellarSubmission.StellarSubmissionError): Exclude<World.Answer, "Accepted"> => {
  if (error._tag !== "StellarBroadcastError") return "Refused"
  if (error.reason._tag === "InvalidNonce") return "InvalidSequence"
  // The code of a fee under the base fee and of a fee bump under 10 times the queued fee: the node tells them apart
  // by `feeCharged` only, which the stories of this package read
  if (error.reason._tag === "Refused" && error.reason.code === "txInsufficientFee") return "FeeTooLow"
  return "Refused"
}

const nodeAnswerOf = (sent: StellarRpc.StellarSentTransaction): NodeAnswer => {
  if (sent.status !== "ERROR") return { status: sent.status }
  const result = xdr.TransactionResult.fromXdr(sent.errorResultXdr ?? "", "base64")
  return { status: "ERROR", code: result.result.type, feeCharged: BigInt(result.feeCharged.toString()) }
}

const chainOf = (confirmations: number, provider?: Provider.Provider) =>
  StellarRelayer.layer({ confirmations, fees: () => ({ fee: FEE }) }).pipe(
    Layer.provideMerge(
      StellarRpc.layer({
        network: "StellarStandalone",
        endpoints: Arr.map(
          provider?.endpoints ?? Arr.of({ name: "quickstart", url }),
          (endpoint) => ({ name: endpoint.name, url: Redacted.make(endpoint.url) })
        ),
        ...provider?.rpc
      })
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.orDie
  )

const newSigner = Effect.suspend(() =>
  Effect.orDie(StellarSigner.fromPrivateKey({ key: Redacted.make(Keypair.random().secret()) }))
)

const accountKey = (address: string) =>
  xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }))
    .toXdr("base64")

// the transaction a fee bump wraps, and the envelope itself when it is no fee bump
const innerOf = (signed: StellarXdr.StellarTransactionEnvelopeXdr) => {
  const envelope = xdr.TransactionEnvelope.fromXdr(signed, "base64")
  return envelope.type === "envelopeTypeTxFeeBump"
    ? StellarXdr.StellarTransactionEnvelopeXdr.make(
      xdr.TransactionEnvelope.envelopeTypeTx(envelope.feeBump.tx.innerTx.v1).toXdr("base64")
    )
    : signed
}

// The accounts of the sessions. Friendbot serves two requests at once and holds a third one for 30 seconds: it funds
// one account per suite, which creates the others, 40 in a transaction. In the world of a fee payer, an account of a
// session is created with its minimum balance, the bank trusts the token it issues, and its fee payer comes with it
const makeAccounts = (feePayer: boolean) =>
  Effect.gen(function*() {
    const relayer = yield* StellarRelayer.StellarRelayer
    // a run that was killed while it held the ledgers left them limited
    if (adminUrl !== "") yield* Effect.orDie(setLedgerLimit(LEDGER_LIMIT))
    const bank = yield* newSigner
    yield* Effect.tryPromise(async () => {
      const response = await fetch(new URL(`/friendbot?addr=${bank.address}`, url))
      if (!response.ok) throw new Error(`friendbot did not fund ${bank.address}`)
    }).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced("500 millis") }), Effect.orDie)
    // a transaction of the bank, in a ledger
    const land = (what: string, operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>) =>
      Effect.gen(function*() {
        const signed = yield* relayer.sign({ signer: bank, operations })
        yield* relayer.broadcast(signed)
        const status = yield* relayer.awaitConfirmation({ ...signed, poll })
        if (status._tag !== "Confirmed") return yield* Effect.die(new Error(`${what}: ${status._tag}`))
      }).pipe(Effect.orDie)
    const funded = (address: string) =>
      StellarXdr.fromOperation(Operation.createAccount({ destination: address, startingBalance: "100" }))
    // an account that holds `balance` XLM, and whose token the bank can receive
    const issuer = (address: string, balance: string) => [
      StellarXdr.fromOperation(Operation.createAccount({ destination: address, startingBalance: balance })),
      StellarXdr.fromOperation(Operation.changeTrust({ asset: new Asset(TOKEN, address) }))
    ]
    const free: Array<StellarSigner.StellarSigner> = []
    const payers: Array<StellarSigner.StellarSigner> = []
    const create = Effect.gen(function*() {
      const created = yield* Effect.forEach(Arr.range(1, feePayer ? ACCOUNTS_WITH_A_FEE_PAYER : ACCOUNTS), () =>
        newSigner)
      const paying = feePayer
        ? yield* Effect.forEach(created, () =>
          newSigner)
        : []
      yield* land(
        "the accounts were not created",
        [
          ...created.flatMap((signer) => feePayer ? issuer(signer.address, MINIMUM_BALANCE) : [funded(signer.address)]),
          ...paying.map((signer) => funded(signer.address))
        ] as Arr.NonEmptyArray<StellarXdr.StellarOperationXdr>
      )
      free.push(...created)
      payers.push(...paying)
    })
    return {
      // the destination of every payment, an account that exists, which also pays the fee bump of a rival
      bank,
      take: Effect.gen(function*() {
        if (free.length === 0) yield* create
        return free.pop()!
      }),
      // an account with a balance, which pays the fees of a session
      takeFeePayer: Effect.gen(function*() {
        if (payers.length === 0) yield* create
        return payers.pop()!
      }),
      // an account of the world of a fee payer that can add one signer and nothing else
      takeWithRoomForASigner: Effect.gen(function*() {
        const signer = yield* newSigner
        yield* land(
          "the account was not created",
          issuer(signer.address, MINIMUM_BALANCE_WITH_A_SIGNER) as [
            StellarXdr.StellarOperationXdr,
            StellarXdr.StellarOperationXdr
          ]
        )
        return signer
      }),
      pay: (address: string, amount: string) =>
        land("the payment of the bank did not land", [
          StellarXdr.fromOperation(Operation.payment({ destination: address, asset: Asset.native(), amount }))
        ])
    }
  })

const open = (accounts: Effect.Success<ReturnType<typeof makeAccounts>>, paid: boolean) =>
  Effect.fnUntraced(function*(options: World.Options = {}) {
    const chain = yield* Layer.build(chainOf(options.confirmations ?? 0))
    // what the workflow runs on: the provider of the world when it has one
    const provider = yield* Provider.Current
    const workflowChain = provider === undefined
      ? chain
      : yield* Layer.build(chainOf(options.confirmations ?? 0, provider))
    const signer = yield* accounts.take
    const feePayer = paid ? (yield* FeePayer) ?? (yield* accounts.takeFeePayer) : undefined
    // The payment of a transaction of the session: XLM, or the token its account issues when a fee payer pays its
    // fees, which it needs no balance for. `from` is the account that pays, when it is not the source of the
    // transaction
    const payment = (destination: string, amount: string, from?: string) =>
      StellarXdr.fromOperation(Operation.payment({
        destination,
        asset: paid ? new Asset(TOKEN, from ?? signer.address) : Asset.native(),
        amount,
        ...(from === undefined ? {} : { source: from })
      }))
    // the fee of a first attempt: a fee bump counts as one more operation
    const firstFee = FEE * BigInt(paid ? OPERATIONS + 1 : OPERATIONS)
    const { feeCapPercent, ...policy } = options.policy ?? {}
    // each key pays its own amount: two keys signing the same payments at the same sequence number, one after the
    // other, would sign the same transaction
    const amounts = new Map<string, number>()
    const amountOf = (key: string) => {
      const amount = amounts.get(key) ?? amounts.size + 1
      amounts.set(key, amount)
      return amount
    }
    const payments = (key: string, count: number) =>
      Arr.makeBy(count, () => payment(accounts.bank.address, stroops(amountOf(key)))) as Arr.NonEmptyArray<
        StellarXdr.StellarOperationXdr
      >
    const adapter = StellarSubmission.make({
      network: "StellarStandalone",
      signer,
      validity: yield* Validity,
      ...(feePayer === undefined ? {} : { feePayer })
    })
    // counts the requests of each attempt: a broadcast the node refuses for good is sent once
    const broadcasts = new Map<string, number>()
    const submission: StellarSubmission.StellarSubmission = {
      ...adapter,
      broadcast: (attempt) =>
        Effect.suspend(() => {
          broadcasts.set(attempt.hash, (broadcasts.get(attempt.hash) ?? 0) + 1)
          return adapter.broadcast(attempt)
        })
    }
    // the operations of the keys a story planned, and the other account of an `Unauthorized` operation
    const planned = new Map<string, Arr.NonEmptyArray<StellarXdr.StellarOperationXdr>>()
    let other: StellarSigner.StellarSigner | undefined
    const executions = yield* Executions.make({
      name: "StellarPayments",
      submission,
      policy: yield* Effect.orDie(Submission.makePolicy({
        rebroadcastAfter: "1 hour",
        replaceAfter: "1 hour",
        ...policy,
        feeCap: feeCapPercent === undefined ? undefined : percentOf(firstFee, feeCapPercent)
      })),
      pollInterval: "100 millis",
      retry: Schedule.spaced("100 millis"),
      isFinal: StellarSubmission.isFinal,
      payloadOf: (key, payload): StellarSubmission.StellarSubmissionPayload => {
        switch (payload) {
          case "Succeeds":
            return { operations: planned.get(key) ?? payments(key, OPERATIONS) }
          // classic operations are not simulated: a payment to an account that does not exist fails in its ledger
          case "FailsInBlock":
            return {
              operations: [...payments(key, OPERATIONS - 1), payment(Keypair.random().publicKey(), stroops(1))]
            }
          // no transaction holds more than 100 operations: `prepare` fails with a `StellarSignerError`
          case "FailsAtPrepare":
            return { operations: payments(key, 101) }
        }
      },
      attemptOf: ({ fee, hash, sequence }) => ({ hash, sequence, fee }),
      answerOf,
      refusals: {
        // what a validator answers while it holds another transaction of the account
        retryable: new StellarRelayer.StellarBroadcastError({
          reason: new StellarRelayer.TryAgainLater(),
          cause: "a broadcast the story makes fail"
        }),
        final: new StellarRelayer.StellarBroadcastError({
          reason: new StellarRelayer.Refused({ code: "txMalformed", operations: [] }),
          cause: "a broadcast the story makes fail for good"
        })
      },
      layer: Layer.succeedContext(workflowChain),
      direct: Layer.succeedContext(chain),
      until
    })
    const provided = <A, E>(
      effect: Effect.Effect<A, E, StellarRelayer.StellarRelayer | StellarRpc.StellarRpc>
    ): Effect.Effect<A> => effect.pipe(Effect.orDie, Effect.provide(chain))
    const latestLedger = provided(Effect.gen(function*() {
      return (yield* (yield* StellarRpc.StellarRpc).getLatestLedger).sequence
    }))
    const send = (signed: StellarXdr.StellarTransactionEnvelopeXdr) =>
      provided(Effect.gen(function*() {
        return nodeAnswerOf(yield* (yield* StellarRpc.StellarRpc).sendTransaction({ transaction: signed }))
      }))
    const account = (address: string) =>
      provided(Effect.gen(function*() {
        const { entries: [entry] } = yield* (yield* StellarRpc.StellarRpc).getLedgerEntries({
          keys: [accountKey(address)]
        })
        const data = entry === undefined ? undefined : xdr.LedgerEntryData.fromXdr(entry.xdr, "base64")
        if (data?.type !== "account") return yield* Effect.die(new Error(`account ${address} does not exist`))
        return { balance: BigInt(data.account.balance.toString()), sequence: BigInt(data.account.seqNum.toString()) }
      }))
    // A transaction of `from` that is no attempt, in a ledger: the fee payer of the session pays it when there is
    // one, as `from` then holds no balance for a fee
    const land = (
      what: string,
      from: StellarSigner.StellarSigner,
      operations: Arr.NonEmptyReadonlyArray<StellarXdr.StellarOperationXdr>,
      sequence?: bigint
    ) =>
      provided(Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        const own = yield* relayer.sign({
          signer: from,
          operations,
          sequence,
          ...(feePayer === undefined ? {} : { fees: { fee: BigInt(0) } })
        })
        const signed = feePayer === undefined
          ? own
          : yield* relayer.feeBump({ signer: feePayer, signed: own.signed, fees: { fee: FEE } })
        yield* relayer.broadcast(signed)
        const status = yield* relayer.awaitConfirmation({ ...signed, poll })
        if (status._tag !== "Confirmed") return yield* Effect.die(new Error(`${what} ended ${status._tag}`))
      }))
    const firstOf = (key: string) =>
      Effect.suspend(() => {
        const [first] = executions.attempts(key)
        return first === undefined
          ? Effect.die(new Error(`no attempt was signed for ${key}`))
          : Effect.succeed(executions.raw(first))
      })
    const lastOf = (key: string) =>
      Effect.suspend(() => {
        const last = Arr.last(executions.attempts(key))
        return last._tag === "None"
          ? Effect.die(new Error(`no attempt was signed for ${key}`))
          : Effect.succeed(executions.raw(last.value))
      })
    // the transaction every attempt of the key carries: the first attempt, or the one its fee bump wraps
    const feeBump = (key: string, fee: bigint) =>
      provided(Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        return yield* relayer.feeBump({
          signer: accounts.bank,
          signed: innerOf((yield* firstOf(key)).signed),
          fees: { fee }
        })
      }))
    let held = false
    const limit = (operations: number) =>
      adminUrl === ""
        ? Effect.die(new Error("the world lacks HoldInQueue: the story must list it in `requires`"))
        : provided(setLedgerLimit(operations))
    yield* Effect.addFinalizer(() => held ? limit(LEDGER_LIMIT) : Effect.void)
    const lacking = Effect.die(new Error("the world lacks FeePayer: the story must list it in `requires`"))
    const node: Node = {
      source: signer,
      feePayer,
      account,
      feeBump: (attempt) => {
        const envelope = TransactionBuilder.fromXDR(executions.raw(attempt).signed, Networks.STANDALONE)
        return envelope instanceof FeeBumpTransaction
          ? {
            feeSource: envelope.feeSource,
            fee: BigInt(envelope.fee),
            innerFee: BigInt(envelope.innerTransaction.fee)
          }
          : undefined
      },
      sendPaidBySource: provided(Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        const own = yield* relayer.sign({
          signer,
          operations: [payment(accounts.bank.address, stroops(amountOf("a payment the account pays the fee of")))]
        })
        return yield* send(own.signed)
      })),
      // the fee of the payment is the base fee of the network, which a ledger charges for one operation
      drainFeePayer: feePayer === undefined ? lacking : provided(Effect.gen(function*() {
        const relayer = yield* StellarRelayer.StellarRelayer
        const { balance } = yield* account(feePayer.address)
        const kept = BigInt(Number(MINIMUM_BALANCE) * 10_000_000) + FEE
        const signed = yield* relayer.sign({
          signer: feePayer,
          operations: [
            StellarXdr.fromOperation(Operation.payment({
              destination: accounts.bank.address,
              asset: Asset.native(),
              amount: stroops(Number(balance - kept))
            }))
          ],
          fees: { fee: FEE }
        })
        yield* relayer.broadcast(signed)
        const status = yield* relayer.awaitConfirmation({ ...signed, poll })
        if (status._tag !== "Confirmed") {
          return yield* Effect.die(new Error(`the fee payer kept its balance: ${status._tag}`))
        }
      })),
      fundFeePayer: feePayer === undefined ? lacking : accounts.pay(feePayer.address, REFILL),
      raw: executions.raw,
      hold: Effect.suspend(() => {
        held = true
        return limit(HELD_LIMIT)
      }),
      letThrough: Effect.suspend(() => Effect.andThen(limit(LEDGER_LIMIT), Effect.sync(() => void (held = false)))),
      send: (attempt) => Effect.suspend(() => send(executions.raw(attempt).signed)),
      refusal: (attempt) =>
        Effect.suspend(() => submission.broadcast(executions.raw(attempt))).pipe(
          Effect.match({
            onSuccess: () => undefined,
            onFailure: (error) => ({ error, final: StellarSubmission.isFinal(error, "broadcast") })
          }),
          Effect.provide(chain)
        ),
      sendAnother: (key, at) =>
        provided(Effect.gen(function*() {
          const relayer = yield* StellarRelayer.StellarRelayer
          const { sequence } = yield* firstOf(key)
          // signed by the account alone, in both worlds: a validator answers for the account before it reads the fee
          const another = yield* relayer.sign({
            signer,
            operations: [payment(accounts.bank.address, stroops(amountOf(`another payment at ${at} of ${key}`)))],
            sequence: at === "SameSequence" ? sequence : sequence + BigInt(1)
          })
          return yield* send(another.signed)
        })),
      sendFeeBump: (key, fee) => Effect.flatMap(feeBump(key, fee), ({ signed }) => send(signed)),
      plan: Effect.fnUntraced(function*(key, operation) {
        // with a fee payer, the other account holds what the signer it will add costs, and pays its own token
        if (operation === "Unauthorized") other = yield* (paid ? accounts.takeWithRoomForASigner : accounts.take)
        const refused = other === undefined || operation === "Malformed"
          // `CREATE_ACCOUNT_MALFORMED`: the destination is the source account
          ? StellarXdr.fromOperation(Operation.createAccount({ destination: signer.address, startingBalance: "1" }))
          : payment(accounts.bank.address, stroops(amountOf(key)), other.address)
        // in the middle: a validator stops at the first operation it refuses
        const [before, after] = Arr.splitAt(payments(key, OPERATIONS - 1), REFUSED_OPERATION)
        planned.set(key, [...before, refused, ...after] as Arr.NonEmptyArray<StellarXdr.StellarOperationXdr>)
      }),
      authorize: Effect.suspend(() =>
        other === undefined
          ? Effect.die(new Error("the story planned no Unauthorized operation"))
          : land("the transaction that adds the signer", other, [
            StellarXdr.fromOperation(Operation.setOptions({ signer: { ed25519PublicKey: signer.address, weight: 1 } }))
          ])
      ),
      broadcasts: (attempt) => broadcasts.get(attempt.hash) ?? 0,
      transaction: (hash) =>
        provided(Effect.gen(function*() {
          return yield* (yield* StellarRpc.StellarRpc).getTransaction({ hash: StellarTransactionHash.make(hash) })
        })),
      latestLedger
    }
    const session = {
      ...executions,
      // the ledgers come by themselves: the next one
      produceBlock: Effect.gen(function*() {
        const head = yield* latestLedger
        yield* executions.until("the next ledger", Effect.map(latestLedger, (latest) => latest > head))
      }),
      dropFromPool: () => World.lacking("DropFromPool"),
      raiseMinimumFee: () => World.lacking("RaiseMinimumFee"),
      reorganise: World.lacking("Reorganise"),
      // Only a fee bump takes the place of a transaction a validator queues: the rival wraps the transaction of the
      // key in a fee bump another account pays, of `percent` of the fee of the last attempt in total
      outbid: Effect.fnUntraced(function*(key, percent) {
        const last = yield* lastOf(key)
        const rival = yield* feeBump(key, percentOf(last.fee, percent) / BigInt(OPERATIONS + 1))
        const answer = yield* send(rival.signed)
        if (answer.status !== "PENDING") {
          return yield* Effect.die(new Error(`the node answered ${answer.status} ${answer.code ?? ""} to the rival`))
        }
        return rival.hash
      }),
      // Waits for the ledger after the `maxLedger` of every attempt, which is when a node reads them as `Expired`.
      // None of them is at the node: each one is withheld, or its execution has not started a broadcast
      passValidity: Effect.fnUntraced(function*(key) {
        const attempts = executions.attempts(key)
        if (attempts.length === 0) return yield* Effect.die(new Error(`no attempt was signed for ${key}`))
        const unsent = executions.activities.of(key).every(({ name }) => !name.startsWith("broadcast/"))
        if (!unsent && !attempts.every(executions.isWithheld)) {
          return yield* Effect.die(new Error(`an attempt of ${key} is not withheld: a ledger could take it`))
        }
        const end = attempts.reduce(
          (highest, attempt) => {
            const { maxLedger } = executions.raw(attempt)
            return maxLedger > highest ? maxLedger : highest
          },
          BigInt(0)
        ) + BigInt(options.confirmations ?? 0)
        yield* executions.until(`the end of the validity of ${key}`, Effect.map(latestLedger, (latest) => latest > end))
      }),
      // another payment of the account, signed at the sequence number of the attempt the story withheld
      useSequence: (key) =>
        Effect.flatMap(firstOf(key), ({ sequence }) =>
          land(
            "the foreign transaction",
            signer,
            [payment(accounts.bank.address, stroops(amountOf(`foreign at the sequence number of ${key}`)))],
            sequence
          ))
    } satisfies World.Session
    nodes.set(session, node)
    return session
  })

// the hash of no transaction: what the node answers for it is what a node answers for a transaction it never saw
const NO_TRANSACTION = { hash: "0".repeat(64) }

const latestLedgerOf = async (frozen: FaultProxy.Frozen) =>
  Schema.decodeUnknownSync(Schema.Struct({ sequence: Schema.Number }))(await frozen("getLatestLedger")).sequence

// What `Provider.withProxy` needs of Stellar RPC: the methods `StellarRelayer` sends for each role, and the reads a
// node that lags answers from its own latest ledger. Every answer of Stellar RPC that reads the ledger carries the
// latest ledger of the node, so a lagging node shows its own. The sequence number of an account is read with its
// ledger entry
export const provider: Provider.Options = {
  upstream: url,
  // the `latestLedger` of `getTransaction` and of `getLedgerEntries`
  headInAnswers: true,
  methods: {
    broadcast: ["sendTransaction"],
    sequence: ["getLedgerEntries"],
    prepare: {
      absent: "`prepare` sends no request for a classic payment at the fee this world sets: the ledger entry of the" +
        " account, which it shares with the read of the sequence number, is read by `sign`"
    },
    transaction: ["getTransaction"],
    freeze: [{ method: "getLatestLedger" }, { method: "getHealth" }, {
      method: "getTransaction",
      params: NO_TRANSACTION
    }],
    stale: {
      getLatestLedger: "Frozen",
      getHealth: "Frozen",
      getLedgerEntries: {
        stamped: async (frozen, result) => ({ ...(result as object), latestLedger: await latestLedgerOf(frozen) })
      },
      getTransaction: { unknown: (frozen) => frozen("getTransaction", NO_TRANSACTION) }
    }
  }
}

const worldOf = (name: string, feePayer: boolean): Core.Definition<Capability, World.World> => ({
  name,
  ...capabilitiesOf(feePayer),
  live: true,
  disabled: url === "" ? "QUICKSTART_RPC_URL is not set" : undefined,
  layer: Layer.effect(
    World.World,
    Effect.gen(function*() {
      const accounts = yield* makeAccounts(feePayer)
      return World.World.of({ name, ...declaration, open: open(accounts, feePayer) })
    })
  ).pipe(Layer.provide(chainOf(0)))
})

// The world of the shared stories and of the stories of this package. The shared runner takes it as a
// `World.Definition`, as it only reads the capabilities of its own stories
export const quickstartWorld = worldOf("Stellar quickstart", false)

// The same node and the same stories, for an account that holds no XLM above its minimum balance and whose fees
// another account pays: the `feePayer` of `StellarSubmission.make`
export const feePayerWorld = worldOf("Stellar quickstart with a fee payer", true)
