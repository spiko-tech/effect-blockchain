// The worlds of the process-kill stories on a real EVM node: the runners are `crashRunner.ts` processes over
// `EvmSubmission`, and the session drives the node of `worlds.ts`. A world runs when the variable of its node and
// `WORKFLOW_POSTGRES_URL` are set.
import * as Processes from "@effect-blockchain/workflow/test/stories/crash/Processes"
import * as World from "@effect-blockchain/workflow/test/stories/crash/World"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Path from "node:path"
import { generatePrivateKey } from "viem/accounts"
import { TO } from "./anvil.ts"
import * as CrashChain from "./crashChain.ts"
import * as Worlds from "./worlds.ts"

const hex = (value: bigint) => `0x${value.toString(16)}`

const ether = (value: number) => BigInt(value) * BigInt(10) ** BigInt(18)

interface Transaction {
  readonly hash: string
  readonly from: string
  readonly nonce: string
  readonly value: string
}

const open = (node: Worlds.Node) =>
  Effect.fnUntraced(function*() {
    const call = Worlds.callOf(node.url)
    yield* Effect.acquireRelease(node.hold, () => node.restore)
    const chain: CrashChain.Options = {
      node: node.name,
      url: node.url,
      network: typeof node.network === "string"
        ? node.network
        : { name: node.network.name, chainId: Number(node.network.chainId), confirmations: 0 },
      accounts: World.accounts.map((name) => ({ name, key: generatePrivateKey() })),
      fees: {
        maxFeePerGas: Worlds.MARKET.maxFeePerGas.toString(),
        maxPriorityFeePerGas: Worlds.MARKET.maxPriorityFeePerGas.toString()
      }
    }
    const workflows = CrashChain.workflowsOf(chain, Processes.settings)
    const addressOf = (account: World.Account) => {
      const workflow = workflows.find((each) => each.account === account)
      if (workflow === undefined) throw new Error(`no account ${account}`)
      return workflow.signer.address
    }
    for (const { signer } of workflows) yield* node.fund(signer.address, ether(100))
    // the blocks after this one hold the transactions of the session
    const from = BigInt(yield* call<string>("eth_blockNumber", []))

    // Each key transfers its own amount, which names it on the chain: a filler transfers nothing
    const amounts = new Map<string, bigint>()
    const amountOf = (key: string) => {
      const amount = amounts.get(key) ?? BigInt(amounts.size + 1)
      amounts.set(key, amount)
      return amount
    }
    const keyOf = (account: World.Account, value: bigint) =>
      [...amounts].find(([key, amount]) => amount === value && World.accountOf(key) === account)?.[0]

    const processes = yield* Processes.make({
      entry: Path.join(import.meta.dirname, "crashRunner.ts"),
      chain,
      settings: Processes.settings,
      workflows: workflows.map(({ account, attemptOf, transactions }) => ({
        account: account as World.Account,
        transactions,
        attemptOf,
        payloadOf: (key: string) => ({ to: TO, value: amountOf(key) })
      }))
    })

    const session: World.Session = {
      ...processes,
      produceBlock: node.produceBlock,
      // `txpool_content` of go-ethereum, which Anvil has too: the pending and the queued transactions by sender
      pool: (account) =>
        Effect.map(
          call<Record<"pending" | "queued", Record<string, Record<string, { readonly hash: string }>>>>(
            "txpool_content",
            []
          ),
          (content) =>
            [content.pending, content.queued].flatMap((by) =>
              Object.entries(by).flatMap(([sender, transactions]) =>
                sender.toLowerCase() === addressOf(account).toLowerCase()
                  ? Object.values(transactions).map(({ hash }) => hash)
                  : []
              )
            )
        ),
      landed: (account) =>
        Effect.gen(function*() {
          const head = BigInt(yield* call<string>("eth_blockNumber", []))
          const landed: Array<World.Landed> = []
          for (let number = from + BigInt(1); number <= head; number++) {
            const block = yield* call<{ readonly transactions: ReadonlyArray<Transaction> }>(
              "eth_getBlockByNumber",
              [hex(number), true]
            )
            for (const transaction of block.transactions) {
              if (transaction.from.toLowerCase() !== addressOf(account).toLowerCase()) continue
              landed.push({
                hash: transaction.hash,
                sequence: BigInt(transaction.nonce),
                key: keyOf(account, BigInt(transaction.value))
              })
            }
          }
          return landed
        }),
      nextSequence: (account) =>
        Effect.map(call<string>("eth_getTransactionCount", [addressOf(account), "latest"]), BigInt)
    }
    return session
  })

const definitionOf = (node: (url: string) => Worlds.Node, variable: string): World.Definition => {
  const made = node(process.env[variable] ?? "")
  const missing = [
    ...((process.env[variable] ?? "") === "" ? [variable] : []),
    ...(Processes.postgresUrl === "" ? ["WORKFLOW_POSTGRES_URL"] : [])
  ]
  const { name } = made
  const declaration = World.withEngine(made.declaration)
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

export const anvilWorld: World.Definition = definitionOf(Worlds.anvil, "ANVIL_RPC_URL")

export const gethWorld: World.Definition = definitionOf(Worlds.geth, "GETH_RPC_URL")
