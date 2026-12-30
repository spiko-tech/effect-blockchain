// The part of a process-kill session every chain shares, in the test process: a database per session, the runner
// processes, and a client of the cluster that stores requests and signals and reads results, as a process that runs
// no execution. A world adds its node to it. `Executions.ts` is its sibling for a workflow run in the test process.
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as NodeClusterSocket from "@effect/platform-node/NodeClusterSocket"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as SqlClient from "effect/sql/SqlClient"
import * as ChildProcess from "node:child_process"
import { randomBytes } from "node:crypto"
import * as Fs from "node:fs"
import * as Http from "node:http"
import type * as Net from "node:net"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Wire from "./Wire.ts"
import type * as World from "./World.ts"

// the PostgreSQL server of the sessions: the one of the other suites of the package
export const postgresUrl = process.env.WORKFLOW_POSTGRES_URL ?? ""

// One workflow of the session, for one account, as the entry script of the chain builds it too
export interface Workflow<Payload> {
  readonly account: World.Account
  readonly transactions: TransactionWorkflow.TransactionWorkflow<string, Payload, any, any, any, any, any>
  readonly attemptOf: (attempt: any) => World.Attempt
  readonly payloadOf: (key: string) => Payload
}

export interface Options<Chain, Payload> {
  // the entry script of the chain, which `node` runs
  readonly entry: string
  // what the entry script reads of the chain
  readonly chain: Chain
  readonly settings: Wire.Settings
  readonly workflows: ReadonlyArray<Workflow<Payload>>
}

export const settings: Wire.Settings = {
  // one hour: only a step of the story moves an attempt
  rebroadcastAfterMillis: 3_600_000,
  replaceAfterMillis: 3_600_000,
  maxAttempts: 5,
  feeMultiplier: 1.25,
  pollIntervalMillis: 50,
  retryMillis: 50,
  hookRetryMillis: 50
}

type Shared = Omit<World.Session, "produceBlock" | "pool" | "landed" | "nextSequence">

// every runner process this test process started and that may still run
const started = new Set<ChildProcess.ChildProcess>()

// the process ids of the runners that outlived their session: none, unless the harness is at fault
export const leftAlive = (): ReadonlyArray<number> =>
  [...started].flatMap((child) => child.exitCode === null && child.signalCode === null ? [child.pid ?? 0] : [])

const pg = (url: string) => PgClient.layer({ url: Redacted.make(url), maxConnections: 5 })

const listen = (server: Http.Server) =>
  Effect.callback<number>((resume) => {
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed((server.address() as Net.AddressInfo).port)))
  })

// a port nothing listens on: a server takes one from the system and leaves it
const freePort = Effect.gen(function*() {
  const server = Http.createServer()
  const port = yield* listen(server)
  yield* Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)))
  return port
})

// The lines of a file the runners append to. A file that is just created is empty, and has no line
const linesOf = (file: string): ReadonlyArray<string> =>
  Fs.existsSync(file) ? Fs.readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : []

// waits in real time
export const until = (what: string, condition: Effect.Effect<boolean>, seconds = 30) =>
  condition.pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("20 millis") }),
    Effect.timeoutOrElse({
      duration: `${seconds} seconds`,
      orElse: () => Effect.die(new Error(`${what} did not come within ${seconds} seconds`))
    }),
    Effect.asVoid
  )

interface Row {
  readonly idempotency_key: string
  readonly business_key: string
  readonly tag: World.Recorded["tag"]
  readonly hash?: string | null
  readonly sequence?: string | null
  readonly filler?: boolean | null
  readonly body: string
  readonly runner: number
}

export const make = Effect.fnUntraced(function*<Chain, Payload>(options: Options<Chain, Payload>) {
  const database = `crash_${randomBytes(6).toString("hex")}`
  const admin = Context.get(yield* Layer.build(Layer.orDie(pg(postgresUrl))), SqlClient.SqlClient)
  yield* Effect.orDie(Effect.acquireRelease(
    admin`CREATE DATABASE ${admin(database)}`,
    () => Effect.ignore(admin`DROP DATABASE ${admin(database)} WITH (FORCE)`)
  ))
  const url = Object.assign(new URL(postgresUrl), { pathname: `/${database}` }).toString()

  // The client of the cluster: it stores requests and signals for the runners, reads their replies, and is assigned
  // no shard
  const client = yield* Layer.build(
    ClusterWorkflowEngine.layer.pipe(
      Layer.provideMerge(
        NodeClusterSocket.layer({
          clientOnly: true,
          storage: "sql",
          shardingConfig: { ...Wire.shardingConfig, runnerAddress: Option.none() }
        }).pipe(Layer.orDie)
      ),
      Layer.provideMerge(Layer.orDie(pg(url)))
    )
  )
  const sql = Context.get(client, SqlClient.SqlClient)
  const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof ClusterWorkflowEngine.layer>>) =>
    Effect.provide(effect, client as Context.Context<Layer.Success<typeof ClusterWorkflowEngine.layer>>)
  yield* Effect.orDie(Effect.forEach(Wire.tables, (table) => sql.unsafe(table), { discard: true }))

  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => Fs.mkdtempSync(Path.join(Os.tmpdir(), "crash-runner-"))),
    (directory) => Effect.sync(() => Fs.rmSync(directory, { recursive: true, force: true }))
  )
  const deaths = Path.join(directory, "deaths")
  const stored = Path.join(directory, "stored")

  const workflowOf = (key: string) => {
    const account = key.startsWith("bob/") ? "bob" : "alice"
    const workflow = options.workflows.find((each) => each.account === account)
    if (workflow === undefined) throw new Error(`the session has no account ${account}`)
    return workflow
  }
  const idOf = (key: string) => workflowOf(key).transactions.executionId(key)

  const runners = new Map<number, { readonly process: ChildProcess.ChildProcess; readonly output: Array<string> }>()
  const gone = (child: ChildProcess.ChildProcess) => child.exitCode !== null || child.signalCode !== null
  const runnerOf = (pid: number) => {
    const runner = runners.get(pid)
    if (runner === undefined) throw new Error(`${pid} is no runner of this session`)
    return runner
  }
  const exited = (pid: number) =>
    Effect.callback<void>((resume) => {
      const child = runnerOf(pid).process
      if (gone(child)) return resume(Effect.void)
      child.once("exit", () => resume(Effect.void))
    })
  // the address of the last runner started while none was alive
  let port: number | undefined
  const keys: Array<string> = []

  // every runner is gone when the session closes, however the story ended
  yield* Effect.addFinalizer(() =>
    Effect.forEach([...runners.keys()], (pid) =>
      Effect.suspend(() => {
        const child = runnerOf(pid).process
        if (!gone(child)) {
          child.kill("SIGCONT")
          child.kill("SIGKILL")
        }
        return Effect.andThen(exited(pid), Effect.sync(() => void started.delete(child)))
      }), { discard: true })
  )

  // `WORKFLOW_RUNNER_LOGS`: what stops an execution, read while the runners are alive. A message that is not
  // answered and whose claim (`last_read`) no runner holds any more is read again 10 minutes later, and a session
  // that stays in a transaction keeps its row locks (effect 4.2.0, `cluster/SqlMessageStorage.ts`)
  yield* Effect.addFinalizer((exit) =>
    Effect.gen(function*() {
      if (Exit.isSuccess(exit) || process.env.WORKFLOW_RUNNER_LOGS === undefined) return
      const lines = (rows: ReadonlyArray<object>) => rows.map((row) => JSON.stringify(row)).join("\n")
      const unanswered = yield* sql`
        SELECT message_id, CAST(last_read AS TEXT) AS claimed_at FROM cluster_messages
        WHERE processed = FALSE ORDER BY rowid
      `
      const sessions = yield* sql`
        SELECT application_name, state, CAST(pg_blocking_pids(pid) AS TEXT) AS blocked_by,
          CAST(xact_start AS TEXT) AS in_transaction_since, LEFT(query, 120) AS query
        FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL
      `
      console.log(`--- messages not answered\n${lines(unanswered)}\n--- sessions in a transaction\n${lines(sessions)}`)
    }).pipe(Effect.ignoreCause)
  )

  const startRunner: Shared["startRunner"] = Effect.fnUntraced(function*({ killAt } = {}) {
    const alone = [...runners.values()].every((runner) => gone(runner.process))
    if (port === undefined || !alone) port = yield* freePort
    const runnerOptions: Wire.RunnerOptions<Chain> = {
      postgres: url,
      port,
      settings: options.settings,
      chain: options.chain,
      deaths,
      stored,
      killAt: killAt === undefined
        ? undefined
        : { activity: killAt.activity, side: killAt.side, execution: yield* idOf(killAt.key), stop: killAt.stop }
    }
    const output: Array<string> = []
    const child = ChildProcess.spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", options.entry],
      {
        env: { ...process.env, [Wire.runnerOptionsVariable]: JSON.stringify(runnerOptions) },
        stdio: ["pipe", "pipe", "pipe"]
      }
    )
    const pid = child.pid ?? 0
    started.add(child)
    runners.set(pid, { process: child, output })
    const ready = yield* Deferred.make<void, string>()
    child.stdout.on("data", (chunk: Buffer) => {
      output.push(chunk.toString())
      if (chunk.toString().includes(Wire.ready)) Deferred.doneUnsafe(ready, Exit.void)
    })
    child.stderr.on("data", (chunk: Buffer) => void output.push(chunk.toString()))
    child.on("exit", (code, signal) => {
      if (process.env.WORKFLOW_RUNNER_LOGS !== undefined) console.log(`--- runner ${pid}\n${output.join("")}`)
      Deferred.doneUnsafe(ready, Exit.fail(`the runner stopped (${code ?? signal}) before it was ready`))
    })
    // a runner that dies at a kill point of an execution already stored may do so before it is ready
    yield* Deferred.await(ready).pipe(
      Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.fail("the runner was not ready in 60 s") }),
      Effect.catch((error) =>
        killAt !== undefined && child.signalCode === "SIGKILL"
          ? Effect.void
          : Effect.die(new Error(`${error}\n${output.join("")}`))
      )
    )
    return pid
  })

  const rows = (table: "hook_events" | "hook_deliveries", key: string) =>
    Effect.map(
      Effect.orDie(sql<Row>`SELECT * FROM ${sql(table)} WHERE business_key = ${key} ORDER BY id`),
      (rows) => rows
    )
  const recorded = (rows: ReadonlyArray<Row>): ReadonlyArray<World.Recorded> =>
    rows.map((row) => ({
      idempotencyKey: row.idempotency_key,
      key: row.business_key,
      tag: row.tag,
      hash: row.hash ?? undefined,
      body: row.body,
      runner: row.runner
    }))

  const session: Shared = {
    startRunner,
    killRunner: (pid) =>
      Effect.suspend(() => {
        const child = runnerOf(pid).process
        if (!gone(child)) {
          child.kill("SIGCONT")
          child.kill("SIGKILL")
        }
        return exited(pid)
      }),
    death: (pid) =>
      Effect.gen(function*() {
        const { output, process: child } = runnerOf(pid)
        yield* exited(pid).pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () =>
              Effect.die(new Error(`the runner did not reach its kill point in 30 seconds\n${output.join("")}`))
          })
        )
        const lines = linesOf(deaths)
        const point = lines.map((line) => JSON.parse(line) as Wire.KillPoint & { readonly runner: number })
          .find((each) => each.runner === pid)
        if (child.signalCode !== "SIGKILL" || point === undefined) {
          return yield* Effect.die(
            new Error(
              `the runner stopped (${child.exitCode ?? child.signalCode}) outside its kill point\n${output.join("")}`
            )
          )
        }
        return point
      }),
    stored: (key) =>
      Effect.map(
        idOf(key),
        (id) =>
          linesOf(stored).flatMap((line) => {
            const [execution, activity] = JSON.parse(line) as [string, string]
            return execution === id ? [activity] : []
          })
      ),
    stoppedAt: (pid) =>
      Effect.gen(function*() {
        const written = () =>
          linesOf(deaths)
            .map((line) => JSON.parse(line) as Wire.KillPoint & { readonly runner: number })
            .find((each) => each.runner === pid)
        yield* until(`the stop of the runner ${pid}`, Effect.sync(() => written() !== undefined))
        if (gone(runnerOf(pid).process)) return yield* Effect.die(new Error(`the runner ${pid} did not stop: it ended`))
        return written()!
      }),
    releaseClaims: (key) =>
      Effect.flatMap(idOf(key), (id) =>
        Effect.orDie(sql`
          UPDATE cluster_messages SET last_read = NULL
          WHERE entity_id = ${id} AND processed = FALSE AND last_read IS NOT NULL
        `)).pipe(Effect.asVoid),
    freezeRunner: (pid) => Effect.sync(() => void runnerOf(pid).process.kill("SIGSTOP")),
    wakeRunner: (pid) => Effect.sync(() => void runnerOf(pid).process.kill("SIGCONT")),
    runners: () => [...runners].flatMap(([pid, runner]) => gone(runner.process) ? [] : [pid]),
    output: (pid) => runnerOf(pid).output.join(""),
    submit: (key) =>
      Effect.suspend(() => {
        const { payloadOf, transactions } = workflowOf(key)
        keys.push(key)
        return Effect.asVoid(run(transactions.workflow.execute({ key, payload: payloadOf(key) }, { discard: true })))
      }),
    cancel: (key) => Effect.suspend(() => run(TransactionWorkflow.cancel(workflowOf(key).transactions, { key }))),
    bump: (key, attempt) =>
      Effect.suspend(() => run(TransactionWorkflow.bump(workflowOf(key).transactions, { key, attempt }))),
    keys: () => [...keys],
    outcome: (key) =>
      Effect.gen(function*() {
        const { attemptOf, transactions } = workflowOf(key)
        const result = yield* run(transactions.workflow.poll(yield* idOf(key)))
        if (Option.isNone(result) || result.value._tag !== "Complete") return Option.none()
        if (!Exit.isSuccess(result.value.exit)) {
          return yield* Effect.die(new Error(`the execution of ${key} failed: ${String(result.value.exit.cause)}`))
        }
        const outcome = result.value.exit.value as TransactionWorkflow.Outcome<any, any, any, any>
        return Option.some<World.Outcome>({
          _tag: outcome._tag,
          attempts: "attempts" in outcome ? outcome.attempts.map(attemptOf) : [],
          ...("hash" in outcome ? { hash: String(outcome.hash) } : {}),
          ...("sequence" in outcome
            ? {
              sequence: outcome.sequence,
              filler: outcome.filler === undefined ? undefined : attemptOf(outcome.filler)
            }
            : {})
        })
      }),
    events: (key) => Effect.map(rows("hook_events", key), recorded),
    deliveries: (key) => Effect.map(rows("hook_deliveries", key), recorded),
    signed: (key) =>
      Effect.map(
        rows("hook_events", key),
        (rows) =>
          rows.flatMap((row) =>
            row.tag === "Signed" && typeof row.hash === "string"
              ? [{
                key,
                hash: row.hash,
                sequence: typeof row.sequence === "string" ? BigInt(row.sequence) : undefined,
                filler: row.filler === true
              }]
              : []
          )
      ),
    allocations: Effect.gen(function*() {
      const ids = new Map<string, string>()
      for (const key of keys) ids.set(yield* idOf(key), key)
      // the table is created by the first runner
      const exists = yield* Effect.orDie(
        sql`SELECT 1 FROM information_schema.tables WHERE table_name = 'transaction_workflow_allocations'`
      )
      if (exists.length === 0) return []
      const rows = yield* Effect.orDie(
        sql<{ readonly key: string; readonly sequence: string | null; readonly state: World.Allocation["state"] }>`
          SELECT allocation_key AS key, CAST(sequence AS TEXT) AS sequence, state
          FROM transaction_workflow_allocations ORDER BY transaction_workflow_allocations.sequence, allocation_key
        `
      )
      return rows.map((row) => ({
        key: ids.get(row.key),
        sequence: row.sequence === null ? undefined : BigInt(row.sequence),
        state: row.state
      }))
    }),
    until
  }
  return session
})
