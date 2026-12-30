// The part of a process-kill session every chain shares, in the test process: a database per session, the runner
// processes, and a client of the cluster that stores requests and signals and reads results, as a process that runs
// no execution. A world adds its node to it. `Executions.ts` is its sibling for a workflow run in the test process.
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as NodeClusterSocket from "@effect/platform-node/NodeClusterSocket"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
import * as EntityId from "effect/cluster/EntityId"
import * as Sharding from "effect/cluster/Sharding"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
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
  // `STORY_CRASH_SHARDING` by default
  readonly sharding?: Wire.ShardingOverrides | undefined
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

export const shardsPerGroup = (sharding: Wire.ShardingOverrides = Wire.shardingOverrides()): number =>
  sharding.shardsPerGroup ?? 300

// `shardLockExpiration` of the sessions, 35 seconds by default in `ShardingConfig`
export const lockExpirationMillis = (sharding: Wire.ShardingOverrides = Wire.shardingOverrides()): number =>
  Duration.toMillis(Duration.fromInputUnsafe(sharding.shardLockExpiration ?? "35 seconds"))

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

// The lines of a file the runners append to. A file that is just created is empty, and has no line. A read can see
// the start of a line a runner is appending (Linux grows the file page by page during one `write`): what follows the
// last newline is not a line yet
const linesOf = (file: string): ReadonlyArray<string> =>
  Fs.existsSync(file) ? Fs.readFileSync(file, "utf8").split("\n").slice(0, -1).filter((line) => line !== "") : []

// How long a wait may last, in seconds: 30, and longer when the shard locks expire later than in `Wire.shardingConfig`,
// as with `STORY_CRASH_SHARDING=defaults`, since the executions of a killed runner wait for that
export const patienceSeconds = (): number => Math.max(30, Math.ceil(lockExpirationMillis() / 1000) * 3)

// waits in real time
export const until = (what: string, condition: Effect.Effect<boolean>, seconds = patienceSeconds()) =>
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

// how a runner left the cluster, and when the signal was sent
interface Left {
  readonly how: "Killed" | "Stopped"
  readonly at: number
}

// SIGTERM must end a runner within this time: the termination grace period of a pod is 30 seconds by default
const gracePeriodSeconds = 30

export const make = Effect.fnUntraced(function*<Chain, Payload>(options: Options<Chain, Payload>) {
  const sharding = options.sharding ?? Wire.shardingOverrides()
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
          shardingConfig: { ...sharding, runnerAddress: Option.none() }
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
  const trace = Path.join(directory, "trace")

  const workflowOf = (key: string) => {
    const account = key.startsWith("bob/") ? "bob" : "alice"
    const workflow = options.workflows.find((each) => each.account === account)
    if (workflow === undefined) throw new Error(`the session has no account ${account}`)
    return workflow
  }
  const idOf = (key: string) => workflowOf(key).transactions.executionId(key)

  interface Member {
    readonly process: ChildProcess.ChildProcess
    readonly output: Array<string>
    readonly role: "Runner" | "Client"
    // the port of a runner, 0 for a client
    readonly port: number
    left?: Left
    // the SIGSTOP and SIGCONT it received
    readonly pauses: Array<{ readonly from: number; to?: number }>
    // the commands of a client that wait for their answer
    readonly pending: Map<number, Deferred.Deferred<string | undefined, string>>
  }
  const runners = new Map<number, Member>()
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

  const spawn = Effect.fnUntraced(function*(
    member: Pick<Wire.RunnerOptions<Chain>, "role" | "port" | "killAt">
  ) {
    const runnerOptions: Wire.RunnerOptions<Chain> = {
      ...member,
      postgres: url,
      settings: options.settings,
      chain: options.chain,
      sharding,
      deaths,
      stored,
      trace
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
    const pending = new Map<number, Deferred.Deferred<string | undefined, string>>()
    runners.set(pid, { process: child, output, role: member.role ?? "Runner", port: member.port, pauses: [], pending })
    const ready = yield* Deferred.make<void, string>()
    let rest = ""
    child.stdout.on("data", (chunk: Buffer) => {
      output.push(chunk.toString())
      const lines = (rest + chunk.toString()).split("\n")
      rest = lines.pop() ?? ""
      for (const line of lines) {
        if (line.includes(Wire.ready)) Deferred.doneUnsafe(ready, Exit.void)
        if (!line.startsWith(Wire.reply)) continue
        const answer = JSON.parse(line.slice(Wire.reply.length)) as {
          readonly id: number
          readonly error?: string
          readonly outcome?: string
        }
        const waiting = pending.get(answer.id)
        pending.delete(answer.id)
        if (waiting !== undefined) {
          Deferred.doneUnsafe(
            waiting,
            answer.error === undefined ? Exit.succeed(answer.outcome) : Exit.fail(answer.error)
          )
        }
      }
    })
    child.stderr.on("data", (chunk: Buffer) => void output.push(chunk.toString()))
    child.on("exit", (code, signal) => {
      if (process.env.WORKFLOW_RUNNER_LOGS !== undefined) console.log(`--- runner ${pid}\n${output.join("")}`)
      Deferred.doneUnsafe(ready, Exit.fail(`the process stopped (${code ?? signal}) before it was ready`))
      for (const waiting of pending.values()) {
        Deferred.doneUnsafe(waiting, Exit.fail(`the client stopped (${code ?? signal}) before it answered`))
      }
    })
    // a runner that dies at a kill point of an execution already stored may do so before it is ready
    yield* Deferred.await(ready).pipe(
      Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.fail("the process was not ready in 60 s") }),
      Effect.catch((error) => {
        if (member.killAt !== undefined && child.signalCode === "SIGKILL") return Effect.void
        const report = new Error(`${error}\n${output.join("")}`)
        if (!output.join("").includes("EADDRINUSE")) return Effect.die(report)
        runners.delete(pid)
        started.delete(child)
        return Effect.fail(report)
      })
    )
    return pid
  })

  const alive = (role: Member["role"]) =>
    [...runners].flatMap(([pid, runner]) => runner.role !== role || gone(runner.process) ? [] : [pid])

  const startRunner: Shared["startRunner"] = Effect.fnUntraced(function*({ address, killAt } = {}) {
    const point = killAt === undefined
      ? undefined
      : { activity: killAt.activity, side: killAt.side, execution: yield* idOf(killAt.key), stop: killAt.stop }
    const at = (port: number) => spawn({ role: "Runner", port, killAt: point })
    if (address !== undefined) return yield* Effect.orDie(at(address))
    if (port !== undefined && alive("Runner").length === 0) return yield* Effect.orDie(at(port))
    // Between `freePort` and the `listen` of the runner, another process of the machine can take the port: the
    // runner then ends with EADDRINUSE, and another port is tried
    return yield* freePort.pipe(
      Effect.tap((free) => Effect.sync(() => void (port = free))),
      Effect.flatMap(at),
      Effect.retry({ times: 5 }),
      Effect.orDie
    )
  })

  const kill = (pid: number) =>
    Effect.suspend(() => {
      const runner = runnerOf(pid)
      if (!gone(runner.process)) {
        runner.left ??= { how: "Killed", at: Date.now() }
        runner.process.kill("SIGCONT")
        runner.process.kill("SIGKILL")
      }
      return exited(pid)
    })

  // SIGTERM, as the kubelet sends it to a pod that is replaced: the process ends by itself, with the code 0
  const stop = (pid: number) =>
    Effect.gen(function*() {
      const runner = runnerOf(pid)
      const at = Date.now()
      if (gone(runner.process)) return yield* Effect.die(new Error(`the process ${pid} is already gone`))
      runner.left = { how: "Stopped", at }
      runner.process.kill("SIGTERM")
      yield* exited(pid).pipe(
        Effect.timeoutOrElse({
          duration: `${gracePeriodSeconds} seconds`,
          orElse: () =>
            Effect.die(
              new Error(
                `the process ${pid} did not end within ${gracePeriodSeconds} seconds of SIGTERM\n${
                  runner.output.join("")
                }`
              )
            )
        })
      )
      // `NodeRuntime.runMain` ends a process that a signal interrupted with the code of the signal
      if (runner.process.signalCode !== null || ![0, 130, 143].includes(runner.process.exitCode ?? -1)) {
        return yield* Effect.die(
          new Error(
            `the process ${pid} ended with ${runner.process.exitCode ?? runner.process.signalCode} after SIGTERM\n${
              runner.output.join("")
            }`
          )
        )
      }
      if (runner.role === "Runner") stops.push(Date.now() - at)
      return Date.now() - at
    })

  let commands = 0
  // through a client process when `from` names one, and through the client of the test process otherwise
  const send = (from: number | undefined, command: Wire.Command, direct: Effect.Effect<void>) =>
    Effect.gen(function*() {
      if (from === undefined) return yield* direct
      const client = runnerOf(from)
      const answered = yield* Deferred.make<string | undefined, string>()
      client.pending.set(command.id, answered)
      client.process.stdin?.write(`${JSON.stringify(command)}\n`)
      yield* Deferred.await(answered).pipe(
        Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail("no answer in 30 seconds") }),
        Effect.catch((error) =>
          Effect.die(new Error(`the client ${from} did not store ${command._tag} of ${command.key}: ${error}`))
        )
      )
    })

  // the SIGTERM of the runners, with the milliseconds each took to end
  const stops: Array<number> = []
  // the outcomes a client process waits for, by key
  const awaited = new Map<string, Deferred.Deferred<string | undefined, string>>()

  const traces = (): ReadonlyArray<Wire.Trace> => linesOf(trace).map((line) => JSON.parse(line) as Wire.Trace)

  // The handovers of the session, read in the trace: each time the activities of an execution go from one runner
  // to another one. The time without a runner starts when the first one was killed or received SIGTERM, when it
  // was interrupted to give its shard, or at its last line otherwise
  const handovers = Effect.gen(function*() {
    const ids = new Map<string, string>()
    for (const key of keys) ids.set(yield* idOf(key), key)
    const last = new Map<string, Wire.Trace>()
    const found: Array<World.Handover> = []
    const sorted = [...traces()].sort((one, other) => one.at - other.at)
    for (const line of sorted) {
      const before = last.get(line.execution)
      last.set(line.execution, line)
      if (before === undefined || before.runner === line.runner || line.what !== "Start") continue
      const previous = runners.get(before.runner)
      const left = previous?.left
      const paused = previous?.pauses.find((pause) => pause.from <= line.at && before.at <= (pause.to ?? Infinity))
      const [how, since]: [World.Handover["how"], number] = left !== undefined && left.at <= line.at
        ? [left.how, Math.max(left.at, before.what === "Interrupt" || before.what === "Left" ? 0 : before.at)]
        : paused !== undefined
        ? ["Frozen", Math.max(paused.from, before.at)]
        : ["Rebalanced", before.at]
      found.push({
        key: ids.get(line.execution) ?? line.execution,
        from: before.runner,
        to: line.runner,
        how,
        millis: Math.max(0, line.at - since),
        after: `${before.what} of ${before.activity}`,
        at: line.at,
        // what the previous runner still wrote for this execution once the next one had started
        later: sorted.flatMap((each) =>
          each.execution === line.execution && each.at > line.at - 90_000 && each.at < line.at + 90_000
            ? [`${each.at - line.at} ms: ${each.what} of ${each.activity} in ${each.runner}`]
            : []
        )
      })
    }
    return found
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
    killRunner: kill,
    stopRunner: stop,
    addressOf: (pid) => runnerOf(pid).port,
    startClient: Effect.orDie(spawn({ role: "Client", port: 0 })),
    clients: () => alive("Client"),
    hosts: () => {
      const last = new Map<string, Wire.Trace>()
      for (const line of traces()) last.set(line.execution, line)
      const hosted = new Map<number, number>()
      for (const line of last.values()) hosted.set(line.runner, (hosted.get(line.runner) ?? 0) + 1)
      return hosted
    },
    hostOf: (key) =>
      Effect.map(idOf(key), (id) => {
        let host: number | undefined
        for (const line of traces()) if (line.execution === id) host = line.runner
        return host
      }),
    handovers,
    stops: () => [...stops],
    awaitOutcome: (key, from) =>
      Effect.gen(function*() {
        const { payloadOf, transactions } = workflowOf(key)
        const answered = yield* Deferred.make<string | undefined, string>()
        const id = commands++
        runnerOf(from).pending.set(id, answered)
        awaited.set(key, answered)
        if (!keys.includes(key)) keys.push(key)
        const command: Wire.Command = {
          id,
          _tag: "Await",
          workflow: transactions.workflow._tag,
          key,
          payload: Wire.encode(payloadOf(key))
        }
        runnerOf(from).process.stdin?.write(`${JSON.stringify(command)}\n`)
      }),
    awaited: (key) =>
      Effect.suspend(() => {
        const answered = awaited.get(key)
        if (answered === undefined) return Effect.die(new Error(`no client waits for the outcome of ${key}`))
        return Deferred.await(answered).pipe(
          Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.fail("no answer in 30 seconds") }),
          Effect.catch((error) => Effect.die(new Error(`the client did not receive the outcome of ${key}: ${error}`))),
          Effect.map((outcome) => outcome ?? "")
        )
      }),
    shardOf: (key) =>
      Effect.gen(function*() {
        const sharding = yield* Sharding.Sharding
        return sharding.getShardId(EntityId.make(yield* idOf(key)), "default").id
      }).pipe(Effect.provide(client as Context.Context<Sharding.Sharding>)),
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
    freezeRunner: (pid) =>
      Effect.sync(() => {
        runnerOf(pid).pauses.push({ from: Date.now() })
        runnerOf(pid).process.kill("SIGSTOP")
      }),
    wakeRunner: (pid) =>
      Effect.sync(() => {
        runnerOf(pid).process.kill("SIGCONT")
        const pause = runnerOf(pid).pauses.at(-1)
        if (pause !== undefined) pause.to = Date.now()
      }),
    runners: () => alive("Runner"),
    output: (pid) => runnerOf(pid).output.join(""),
    diagnostics: Effect.gen(function*() {
      const table = (title: string, rows: ReadonlyArray<object>) =>
        [`--- ${title}`, ...rows.map((row) => Wire.encode(row))].join("\n")
      return [
        `--- members: ${
          [...runners].map(([pid, each]) =>
            `${pid} ${each.role} :${each.port} ${
              gone(each.process) ? `gone (${each.left?.how ?? "by itself"})` : "alive"
            }`
          ).join(", ")
        }`,
        table("cluster_runners", yield* sql`SELECT *, NOW() AS now FROM cluster_runners`),
        table(
          "shard locks by session",
          yield* sql`
            SELECT l.pid, a.client_port, COUNT(*) AS locks FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE l.locktype = 'advisory' AND a.datname = current_database() GROUP BY l.pid, a.client_port
          `
        ),
        table(
          "cluster_messages that are not processed",
          yield* sql`
            SELECT shard_id, entity_type, entity_id, tag, kind, last_read, deliver_at FROM cluster_messages
            WHERE processed = FALSE ORDER BY rowid
          `
        ),
        // a session that stays in a transaction keeps its row locks, and the runner that takes its shards waits for them
        table(
          "sessions in a transaction",
          yield* sql`
            SELECT application_name, state, CAST(pg_blocking_pids(pid) AS TEXT) AS blocked_by, xact_start,
              LEFT(query, 120) AS query
            FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL
          `
        ),
        ...(process.env.WORKFLOW_RUNNER_LOGS === undefined ? [] : [table("trace", traces())])
      ].join("\n")
    }).pipe(Effect.catchCause((cause) => Effect.succeed(`no diagnostics: ${String(cause)}`))),
    submit: (key, from) =>
      Effect.suspend(() => {
        const { payloadOf, transactions } = workflowOf(key)
        const payload = payloadOf(key)
        if (!keys.includes(key)) keys.push(key)
        return send(
          from,
          { id: commands++, _tag: "Submit", workflow: transactions.workflow._tag, key, payload: Wire.encode(payload) },
          Effect.asVoid(run(transactions.workflow.execute({ key, payload }, { discard: true })))
        )
      }),
    cancel: (key, from) =>
      Effect.suspend(() => {
        const { transactions } = workflowOf(key)
        return send(
          from,
          { id: commands++, _tag: "Cancel", workflow: transactions.workflow._tag, key },
          run(TransactionWorkflow.cancel(transactions, { key }))
        )
      }),
    bump: (key, attempt, from) =>
      Effect.suspend(() => {
        const { transactions } = workflowOf(key)
        return send(
          from,
          { id: commands++, _tag: "Bump", workflow: transactions.workflow._tag, key, attempt },
          run(TransactionWorkflow.bump(transactions, { key, attempt }))
        )
      }),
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
