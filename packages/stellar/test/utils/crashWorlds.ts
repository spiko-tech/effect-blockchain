// The world of the process-kill stories on the local Stellar network: the runners are `crashRunner.ts` processes over
// `StellarSubmission`, and the session reads the ledgers of the node of `quickstart.ts`. It runs when
// `QUICKSTART_RPC_URL` and `WORKFLOW_POSTGRES_URL` are set.
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import * as StellarSigner from "@effect-blockchain/stellar/StellarSigner"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import * as Processes from "@effect-blockchain/workflow/test/stories/crash/Processes"
import * as World from "@effect-blockchain/workflow/test/stories/crash/World"
import * as Shared from "@effect-blockchain/workflow/test/stories/World"
import { Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Path from "node:path"
import * as CrashChain from "./crashChain.ts"
import * as Quickstart from "./quickstart.ts"

const name = "Stellar quickstart"

const declaration = World.withEngine(Shared.declare({
  lane: "Lease",
  present: [],
  absent: {
    ManualBlocks:
      "the local network closes a ledger every second, and a validator behind Stellar RPC has no manual close",
    VisiblePool: "Stellar RPC only knows the transactions of closed ledgers: `observe` never answers `Pending`",
    ReplaceByFee: "a fee bump enters the ledger its transaction would have entered: no story can send it in between",
    FillSequence: "a sequence number no transaction used leaves no gap: `StellarSubmission` has no `fill`",
    DropFromPool: "a runner process reaches the node by itself: the story stands between them nowhere",
    RaiseMinimumFee: "the base fee changes by a network upgrade, which every suite sharing the node would pay",
    Reorganise: "a closed ledger is never reverted",
    Expiry: "the story cannot keep an attempt of a runner process from the node until its last ledger",
    WithholdBroadcast: "a runner process reaches the node by itself",
    RefuseBroadcast: "a runner process reaches the node by itself",
    RefuseBroadcastForGood: "a runner process reaches the node by itself",
    FailInBlock: "the stories of a killed runner submit payments that succeed",
    FailAtPrepare: "the stories of a killed runner submit payments that succeed",
    ForeignTransaction: "the stories of a killed runner send no transaction of their own"
  }
}))

const stroops = (amount: bigint) => `0.${amount.toString().padStart(7, "0")}`

// Friendbot serves two requests at once and holds a third one for 30 seconds: it funds one account per suite, which
// creates the two accounts of each session with 5 lumens each, a thousand sessions for the 10000 it received
const makeBank = Effect.gen(function*() {
  const bank = Keypair.random()
  yield* Effect.tryPromise(async () => {
    const response = await fetch(new URL(`/friendbot?addr=${bank.publicKey()}`, Quickstart.url))
    if (!response.ok) throw new Error(`friendbot did not fund ${bank.publicKey()}`)
  }).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced("500 millis") }), Effect.orDie)
  return {
    address: bank.publicKey(),
    signer: yield* Effect.orDie(StellarSigner.fromPrivateKey({ key: Redacted.make(bank.secret()) }))
  }
})

const open = (
  bank: Effect.Success<typeof makeBank>,
  chain: Context.Context<StellarRelayer.StellarRelayer | StellarRpc.StellarRpc>
) =>
  Effect.fnUntraced(function*() {
    const provided = <A, E>(
      effect: Effect.Effect<A, E, StellarRelayer.StellarRelayer | StellarRpc.StellarRpc>
    ): Effect.Effect<A> => effect.pipe(Effect.orDie, Effect.provide(chain))
    const keys = World.accounts.map((account) => ({ account, keypair: Keypair.random() }))
    const options: CrashChain.Options = {
      node: "quickstart",
      url: Quickstart.url,
      accounts: keys.map(({ account, keypair }) => ({ name: account, secret: keypair.secret() })),
      fee: "100"
    }
    const addressOf = (account: World.Account) => {
      const found = keys.find((each) => each.account === account)
      if (found === undefined) throw new Error(`no account ${account}`)
      return found.keypair.publicKey()
    }
    // the ledgers from this one hold the transactions of the session
    const from = yield* provided(Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signed = yield* relayer.sign({
        signer: bank.signer,
        operations: [
          StellarXdr.fromOperation(
            Operation.createAccount({ destination: addressOf("alice"), startingBalance: "5" })
          ),
          StellarXdr.fromOperation(Operation.createAccount({ destination: addressOf("bob"), startingBalance: "5" }))
        ]
      })
      yield* relayer.broadcast(signed)
      const status = yield* relayer.awaitConfirmation({ ...signed, poll: Quickstart.poll })
      if (status._tag !== "Confirmed") {
        return yield* Effect.die(new Error(`the accounts were not created: ${status._tag}`))
      }
      return status.block
    }))

    // Each key pays its own amount, which names it on the chain
    const amounts = new Map<string, bigint>()
    const amountOf = (key: string) => {
      const amount = amounts.get(key) ?? BigInt(amounts.size + 1)
      amounts.set(key, amount)
      return amount
    }
    const keyOf = (account: World.Account, amount: string) =>
      [...amounts].find(([key, each]) => stroops(each) === amount && World.accountOf(key) === account)?.[0]

    const workflows = CrashChain.workflowsOf(options, Processes.settings)
    const processes = yield* Processes.make({
      entry: Path.join(import.meta.dirname, "crashRunner.ts"),
      chain: options,
      settings: Processes.settings,
      workflows: workflows.map(({ account, attemptOf, transactions }) => ({
        account: account as World.Account,
        transactions,
        attemptOf,
        intentOf: (key: string) => ({ operations: [Quickstart.payment(bank.address, stroops(amountOf(key)))] as const })
      }))
    })

    const latestLedger = provided(Effect.gen(function*() {
      return (yield* (yield* StellarRelayer.StellarRelayer).fetchSequence({
        address: bank.signer.address
      })).ledger
    }))

    const session: World.Session = {
      ...processes,
      // the ledgers come by themselves: the next one
      produceBlock: Effect.gen(function*() {
        const head = yield* latestLedger
        yield* processes.until("the next ledger", Effect.map(latestLedger, (latest) => latest > head))
      }),
      pool: () => Effect.die(new Error("Stellar RPC does not show the queue of the validator")),
      landed: (account) =>
        provided(Effect.gen(function*() {
          const rpc = yield* StellarRpc.StellarRpc
          const landed: Array<World.Landed> = []
          let page = yield* rpc.getTransactions({ startLedger: from, limit: 200 })
          while (true) {
            for (const transaction of page.transactions) {
              const envelope = TransactionBuilder.fromXDR(transaction.envelopeXdr, Networks.STANDALONE)
              const inner = "innerTransaction" in envelope ? envelope.innerTransaction : envelope
              if (inner.source !== addressOf(account)) continue
              const [operation] = inner.operations
              landed.push({
                hash: transaction.hash,
                sequence: BigInt(inner.sequence),
                key: operation?.type === "payment" ? keyOf(account, operation.amount) : undefined
              })
            }
            if (page.transactions.length < 200) return landed
            page = yield* rpc.getTransactions({ cursor: page.cursor, limit: 200 })
          }
        })),
      // the sequence number of the next transaction of the account
      nextSequence: (account) =>
        provided(Effect.gen(function*() {
          const relayer = yield* StellarRelayer.StellarRelayer
          const { sequence } = yield* relayer.fetchSequence({
            address: workflows.find((each) => each.account === account)!.signer.address
          })
          return sequence === undefined ? undefined : sequence + BigInt(1)
        }))
    }
    return session
  })

const missing = [
  ...(Quickstart.url === "" ? ["QUICKSTART_RPC_URL"] : []),
  ...(Processes.postgresUrl === "" ? ["WORKFLOW_POSTGRES_URL"] : [])
]

export const quickstartWorld: World.Definition = {
  name,
  ...declaration,
  live: true,
  disabled: missing.length === 0
    ? undefined
    : `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set`,
  layer: Layer.effect(
    World.World,
    Effect.gen(function*() {
      const chain = yield* Effect.context<StellarRelayer.StellarRelayer | StellarRpc.StellarRpc>()
      return World.World.of({ name, ...declaration, open: open(yield* makeBank, chain) })
    })
  ).pipe(Layer.provide(Layer.orDie(Quickstart.layer)))
}
