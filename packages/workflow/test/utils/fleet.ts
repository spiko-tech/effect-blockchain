// What the multi-runner tests share. The test process holds the simulated chain and serves it over HTTP, starts and
// kills the runners (`runner.ts`, one `node` process each), and sends executions and signals as a process that runs no
// execution: a client of the cluster. Every call a runner makes to the chain passes here, where a test holds it, fails
// it, or reads which runner made it.
import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as NodeClusterSocket from "@effect/platform-node/NodeClusterSocket"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as Arr from "effect/Array"
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import * as SqlClient from "effect/sql/SqlClient"
import * as ChildProcess from "node:child_process"
import * as Http from "node:http"
import type * as Net from "node:net"
import * as Path from "node:path"
import * as Postgres from "./postgres.ts"
import * as Wire from "./wire.ts"

export interface FleetOptions extends SimulatedChain.SimulatedChainOptions {
  readonly rebroadcastAfter?: Duration.Input | undefined
  readonly replaceAfter?: Duration.Input | undefined
  readonly maxAttempts?: number | undefined
  readonly hookRetry?: Duration.Input | undefined
  readonly durableClocks?: boolean | undefined
}

// one call a runner made to the chain, once the chain answered it
export interface Recorded {
  readonly runner: number
  readonly method: Wire.ChainMethod
  readonly key: string
  // the hash a `sign`, `replace` or `fill` answered, or the one a `broadcast` carried
  readonly hash: string | undefined
  readonly sequence: bigint | undefined
  readonly failed: boolean
}

export interface HookRow {
  readonly idempotency_key: string
  readonly business_key: string
  readonly tag: string
  readonly hash: string | null
  readonly runner: number
}

interface Gate {
  readonly key: string | undefined
  readonly held: Deferred.Deferred<Wire.ChainCall>
  readonly released: Deferred.Deferred<void>
}

const pg = (database: string) =>
  PgClient.layer({
    url: Redacted.make(Object.assign(new URL(Postgres.url), { pathname: `/${database}` }).toString()),
    maxConnections: 10
  })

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

export const make = Effect.fnUntraced(function*(options: FleetOptions) {
  const database = Postgres.prefix("fleet")
  const admin = Context.get(yield* Layer.build(pg("postgres")), SqlClient.SqlClient)
  yield* Effect.orDie(Effect.acquireRelease(
    admin`CREATE DATABASE ${admin(database)}`,
    () => Effect.ignore(admin`DROP DATABASE ${admin(database)} WITH (FORCE)`)
  ))
  const url = Object.assign(new URL(Postgres.url), { pathname: `/${database}` }).toString()

  const chain = yield* SimulatedChain.make(options)
  const policy = yield* Submission.makePolicy({
    rebroadcastAfter: options.rebroadcastAfter ?? "2 seconds",
    replaceAfter: options.replaceAfter ?? "10 minutes",
    maxAttempts: options.maxAttempts ?? 5
  })
  // the definition the runners have: this process runs none of its steps
  const transactions = TransactionWorkflow.make({ name: "Simulated", submission: chain.submission, policy })

  // The client of the cluster: it stores requests and signals for the runners and reads their replies, and is assigned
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
      Layer.provideMerge(pg(database))
    )
  )
  const sql = Context.get(client, SqlClient.SqlClient)
  const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof ClusterWorkflowEngine.layer>>) =>
    Effect.provide(effect, client as Context.Context<Layer.Success<typeof ClusterWorkflowEngine.layer>>)

  yield* Effect.orDie(sql`
    CREATE TABLE hook_events (
      id BIGSERIAL PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      business_key TEXT NOT NULL,
      tag TEXT NOT NULL,
      hash TEXT,
      attempt INT NOT NULL,
      runner INT NOT NULL
    )
  `)

  const recorded: Array<Recorded> = []
  // a broadcast that reached the chain before the `Signed` hook of its attempt was committed
  const unannounced: Array<string> = []
  const gates = new Map<string, Array<Gate>>()
  const failures = new Map<string, number>()

  // holds the call when a gate of this point is armed for its key, until the test releases it
  const pass = (point: string, call: Wire.ChainCall) =>
    Effect.suspend(() => {
      const armed = gates.get(point) ?? []
      const gate = armed.find((each) => each.key === undefined || each.key === call.key)
      if (gate === undefined) return Effect.void
      gates.set(point, armed.filter((each) => each !== gate))
      return Effect.andThen(Deferred.succeed(gate.held, call), Deferred.await(gate.released))
    })

  const announced = (hash: string) =>
    Effect.map(
      Effect.orDie(sql`SELECT 1 FROM hook_events WHERE tag = 'Signed' AND hash = ${hash}`),
      (rows) => rows.length > 0
    )

  const { submission } = chain
  const execute = (
    call: Wire.ChainCall
  ): Effect.Effect<unknown, SimulatedChain.SimulatedChainError | Submission.Unreplaceable> => {
    const params = call.params as any
    switch (call.method) {
      case "prepare":
        return submission.prepare(params.payload)
      case "floor": {
        const lane = submission.lane(params.payload)
        return lane._tag === "None" ? Effect.die("no floor on a None lane") : lane.floor
      }
      case "sign":
        return submission.sign(params)
      case "broadcast":
        return submission.broadcast(params.attempt)
      case "observe":
        return submission.observe(params)
      case "replace":
        return submission.replace({ ...params, policy })
      case "fill": {
        const { fill } = submission
        return fill === undefined ? Effect.die("no fill on this lane") : fill({ ...params, policy })
      }
      default:
        return Effect.void
    }
  }

  const dead = (pid: number) => {
    const runner = runners.get(pid)
    return runner !== undefined && (runner.process.exitCode !== null || runner.process.signalCode !== null)
  }

  const handle = Effect.fnUntraced(function*(call: Wire.ChainCall) {
    const hook = call.method.startsWith("hook:")
    // read when the call arrives, held or not: the row must be committed before the runner calls the node
    if (call.method === "broadcast") {
      const { hash } = (call.params as any).attempt
      if (!(yield* announced(hash))) unannounced.push(hash)
    }
    yield* pass(hook ? call.method : `${call.method}:before`, call)
    // a runner killed while its call was held before the chain never made the call
    if (!hook && dead(call.runner)) return { _tag: "ChainError", reason: "Unavailable" } satisfies Wire.ChainAnswer
    const left = failures.get(call.method) ?? 0
    const exit = left > 0
      ? Exit.fail(new SimulatedChain.SimulatedChainError({ reason: "Unavailable" }))
      : yield* Effect.exit(execute(call))
    if (left > 0) failures.set(call.method, left - 1)
    const value = Exit.isSuccess(exit) ? exit.value as any : undefined
    const params = call.params as any
    recorded.push({
      runner: call.runner,
      method: call.method,
      key: call.key,
      hash: call.method === "broadcast" ? params.attempt.hash : value?.hash,
      sequence: call.method === "floor" ? value : value?.sequence,
      failed: Exit.isFailure(exit)
    })
    if (!hook) yield* pass(`${call.method}:after`, call)
    if (Exit.isSuccess(exit)) return { _tag: "Ok", value: exit.value } satisfies Wire.ChainAnswer
    const error = yield* Effect.flip(exit)
    return error instanceof Submission.Unreplaceable
      ? { _tag: "Unreplaceable", reason: error.reason._tag } satisfies Wire.ChainAnswer
      : { _tag: "ChainError", reason: error.reason } satisfies Wire.ChainAnswer
  })

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Http.createServer((request, response) => {
        const chunks: Array<Buffer> = []
        request.on("data", (chunk: Buffer) => chunks.push(chunk))
        request.on("end", () => {
          const call = Wire.decode(Buffer.concat(chunks).toString()) as Wire.ChainCall
          // the runner of a held call may be gone when it is answered
          Effect.runPromise(handle(call)).then(
            (answer) => response.end(Wire.encode(answer)),
            () => response.destroy()
          )
        })
        request.on("error", () => undefined)
        response.on("error", () => undefined)
      })
    ),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections()
        server.close()
      })
  )
  const chainUrl = `http://127.0.0.1:${yield* listen(server)}`

  const runners = new Map<number, { readonly process: ChildProcess.ChildProcess; readonly output: Array<string> }>()

  // Starts a runner process and waits until its layer is built. The scope of the world kills it
  const start = Effect.gen(function*() {
    const runnerOptions: Wire.RunnerOptions = {
      postgres: url,
      chain: chainUrl,
      port: yield* freePort,
      lane: options.lane,
      policy: {
        rebroadcastAfterMillis: Duration.toMillis(policy.rebroadcastAfter),
        replaceAfterMillis: Duration.toMillis(policy.replaceAfter),
        maxAttempts: policy.maxAttempts
      },
      hookRetryMillis: Duration.toMillis(Duration.fromInputUnsafe(options.hookRetry ?? "100 millis")),
      durableClocks: options.durableClocks === true
    }
    const output: Array<string> = []
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        ChildProcess.spawn(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", Path.join(import.meta.dirname, "runner.ts")],
          {
            env: { ...process.env, [Wire.runnerOptionsVariable]: JSON.stringify(runnerOptions) },
            stdio: ["pipe", "pipe", "pipe"]
          }
        )
      ),
      (child) =>
        Effect.sync(() => {
          child.kill("SIGKILL")
          if (process.env.WORKFLOW_RUNNER_LOGS !== undefined) {
            console.log(`--- runner ${child.pid}\n${output.join("")}`)
          }
        })
    )
    const ready = yield* Deferred.make<void, string>()
    child.stdout.on("data", (chunk: Buffer) => {
      output.push(chunk.toString())
      if (chunk.toString().includes("ready")) Deferred.doneUnsafe(ready, Exit.void)
    })
    child.stderr.on("data", (chunk: Buffer) => void output.push(chunk.toString()))
    child.on("exit", (code, signal) => {
      Deferred.doneUnsafe(ready, Exit.fail(`the runner stopped (${code ?? signal}) before it was ready`))
    })
    yield* Deferred.await(ready).pipe(
      Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.fail("the runner was not ready in 60 s") }),
      Effect.catch((error) => Effect.die(new Error(`${error}\n${output.join("")}`)))
    )
    const pid = child.pid ?? 0
    runners.set(pid, { process: child, output })
    return pid
  })

  // `kill -9`: the process runs no finalizer and closes no transaction. Returns once the process is gone
  const kill = (pid: number) =>
    Effect.callback<void>((resume) => {
      const runner = runners.get(pid)
      if (runner === undefined || runner.process.exitCode !== null || runner.process.signalCode !== null) {
        return resume(Effect.void)
      }
      runner.process.once("exit", () => resume(Effect.void))
      runner.process.kill("SIGKILL")
    })

  // SIGSTOP and SIGCONT: the process stays and runs nothing, and its connections stay open until the other side
  // closes them
  const signal = (pid: number, name: "SIGSTOP" | "SIGCONT") =>
    Effect.sync(() => void runners.get(pid)?.process.kill(name))

  const payload = (key: string) => ({ key, payload: { sender: "alice", id: key, outcome: "Success" as const } })

  const hookRows = (key?: string) =>
    Effect.orDie(
      key === undefined
        ? sql<HookRow>`SELECT idempotency_key, business_key, tag, hash, runner FROM hook_events ORDER BY id`
        : sql<HookRow>`
          SELECT idempotency_key, business_key, tag, hash, runner FROM hook_events
          WHERE business_key = ${key} ORDER BY id
        `
    )

  return {
    chain,
    transactions,
    recorded,
    payload,
    run,
    start,
    kill,
    freeze: (pid: number) => signal(pid, "SIGSTOP"),
    wake: (pid: number) => signal(pid, "SIGCONT"),
    // the transactions the sequencer recorded for a key, in order
    attempts: (key: string) =>
      Effect.orDie(Effect.flatMap(
        run(transactions.executionId(key)),
        (id) =>
          sql<{ readonly position: number; readonly kind: string; readonly hash: string }>`
            SELECT position, kind, hash FROM transaction_workflow_attempts
            WHERE submission_key = ${id} ORDER BY position
          `
      )),
    alive: () =>
      [...runners].filter(([, runner]) => runner.process.exitCode === null && runner.process.signalCode === null)
        .map(([pid]) => pid),
    output: (pid: number) => (runners.get(pid)?.output ?? []).join(""),
    // Arms a gate at `point` (`<method>:before`, `<method>:after`, `hook:<Event>:before` or `hook:<Event>:after`): the
    // next call there, of `key` when it is given, waits. `held` answers that call, and with it the runner that made it
    gate: (point: string, key?: string) =>
      Effect.gen(function*() {
        const gate: Gate = {
          key,
          held: yield* Deferred.make<Wire.ChainCall>(),
          released: yield* Deferred.make<void>()
        }
        gates.set(point, [...(gates.get(point) ?? []), gate])
        return {
          held: Deferred.await(gate.held).pipe(
            Effect.timeoutOrElse({
              duration: "90 seconds",
              orElse: () => Effect.die(new Error(`no call was held at ${point} within 90 s`))
            })
          ),
          release: Effect.asVoid(Deferred.succeed(gate.released, undefined))
        }
      }),
    // fails the next `count` calls of `method` with `Unavailable`, whichever execution makes them
    fail: (method: Wire.ChainMethod, count: number) => Effect.sync(() => void failures.set(method, count)),
    // the calls the chain answered, failed ones included
    calls: (method: Wire.ChainMethod, key?: string) =>
      recorded.filter((each) => each.method === method && (key === undefined || each.key === key)),
    execute: (key: string) => run(transactions.workflow.execute(payload(key))),
    submit: (key: string) => run(transactions.workflow.execute(payload(key), { discard: true })),
    poll: (key: string) => run(Effect.flatMap(transactions.executionId(key), (id) => transactions.workflow.poll(id))),
    cancel: (key: string) => run(TransactionWorkflow.cancel(transactions, { key })),
    bump: (key: string, attempt: number) => run(TransactionWorkflow.bump(transactions, { key, attempt })),
    hookRows,
    tags: (key: string) => Effect.map(hookRows(key), (rows) => rows.map((row) => row.tag)),
    allocations: Effect.orDie(sql<{ readonly key: string; readonly sequence: string | null; readonly state: string }>`
      SELECT allocation_key AS key, CAST(sequence AS TEXT) AS sequence, state FROM transaction_workflow_allocations
      ORDER BY transaction_workflow_allocations.sequence
    `),
    // What must hold whatever happened to the runners, over every execution of the world: an attempt reached the
    // chain only after its `Signed` hook was committed, each event wrote one row, and no sequence was signed for two
    // business keys
    invariants: Effect.gen(function*() {
      const rows = yield* hookRows()
      const written = Arr.groupBy(rows, (row) => row.idempotency_key)
      const twice = Object.entries(written).filter(([, each]) => each.length > 1).map(([, each]) =>
        `${each[0].business_key} ${each[0].tag} x${each.length}`
      )
      const owners = new Map<string, Set<string>>()
      for (const each of recorded) {
        if (each.failed || each.sequence === undefined || each.method === "floor") continue
        if (each.method !== "sign" && each.method !== "replace" && each.method !== "fill") continue
        const keys = owners.get(each.sequence.toString()) ?? new Set()
        owners.set(each.sequence.toString(), keys.add(each.key))
      }
      const shared = [...owners].filter(([, keys]) => keys.size > 1).map(([sequence, keys]) =>
        `${sequence}: ${[...keys].join(", ")}`
      )
      return { unannounced: [...unannounced], twice, shared }
    })
  }
})

export type Fleet = Effect.Success<ReturnType<typeof make>>

export const sound = { unannounced: [], twice: [], shared: [] }

export const scopedWorld = <A, E>(
  options: FleetOptions,
  body: (fleet: Fleet) => Effect.Effect<A, E, Scope.Scope>
) => Effect.scoped(Effect.flatMap(make(options), body))
