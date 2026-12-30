// One runner as its own process. The entry script of a chain, as `packages/evm/test/utils/crashRunner.ts`, calls
// `main` with the workflows of its accounts over the real `Submission` of the chain. The runner is wired as the
// runner of an application is: `ClusterWorkflowEngine` over `NodeClusterSocket` with SQL storage,
// `Sequencer.layerSql` and a transactional hook, all on one `PgClient`. It reaches the node of the chain by itself.
//
// A runner started with a kill point kills itself there with SIGKILL: no finalizer runs, no transaction is closed.
// SIGTERM stops it as it stops a pod: `NodeRuntime.runMain` interrupts the layer, whose finalizers hand the shards
// to the other runners. With the `Client` role the process is a member of the cluster that runs no execution.
import * as NodeClusterSocket from "@effect/platform-node/NodeClusterSocket"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine"
import * as RunnerAddress from "effect/cluster/RunnerAddress"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as SqlClient from "effect/sql/SqlClient"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import * as Fs from "node:fs"
import * as Readline from "node:readline"
import * as Sequencer from "../../../src/Sequencer.ts"
import * as TransactionHooks from "../../../src/TransactionHooks.ts"
import * as TransactionWorkflow from "../../../src/TransactionWorkflow.ts"
import * as Wire from "./Wire.ts"

// One workflow the runner hosts, for one account. `attemptOf` is what a row of the hooks stores of a signed attempt
export interface Hosted<R> {
  readonly transactions: TransactionWorkflow.TransactionWorkflow<string, any, any, any, any, any, R>
  readonly attemptOf: (attempt: any) => { readonly hash: string; readonly sequence: bigint | undefined }
}

export const options = <Chain>(): Wire.RunnerOptions<Chain> =>
  JSON.parse(process.env[Wire.runnerOptionsVariable] ?? "") as Wire.RunnerOptions<Chain>

// what `TransactionWorkflow.make` takes beside the name and the submission
export const settingsOf = (settings: Wire.Settings) => ({
  policy: {
    rebroadcastAfter: Duration.millis(settings.rebroadcastAfterMillis),
    replaceAfter: Duration.millis(settings.replaceAfterMillis),
    feeMultiplier: settings.feeMultiplier,
    feeCap: undefined,
    maxAttempts: settings.maxAttempts
  },
  pollInterval: Duration.millis(settings.pollIntervalMillis),
  retry: Schedule.spaced(Duration.millis(settings.retryMillis)),
  hookRetry: Schedule.spaced(Duration.millis(settings.hookRetryMillis))
})

// `kill -9` of the runner by itself. The line is in the file before the signal: the test reads where the runner died
let stopped = false
const die = (deaths: string, point: Wire.KillPoint): void => {
  if (point.stop === true) {
    if (stopped) return
    stopped = true
    Fs.appendFileSync(deaths, `${JSON.stringify({ ...point, runner: process.pid })}\n`)
    // the process runs on from here once it receives SIGCONT
    process.kill(process.pid, "SIGSTOP")
    return
  }
  Fs.appendFileSync(deaths, `${JSON.stringify({ ...point, runner: process.pid })}\n`)
  process.kill(process.pid, "SIGKILL")
  // the signal ends the process before this wait does
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error("the runner survived SIGKILL")
}

// The engine of the runner, which writes each activity it stored to the `stored` file, and kills the process at
// `point`. An activity runs its `executeEncoded` and the engine then stores what it answered (effect 4.2.0,
// `cluster/ClusterWorkflowEngine.ts`, the `activity` handler): `BeforeRecord` is the end of `executeEncoded`, and
// `AfterRecord` the answer of `activityExecute` to the workflow
const watched = (runner: Wire.RunnerOptions<unknown>) =>
  Layer.effect(
    WorkflowEngine.WorkflowEngine,
    Effect.map(WorkflowEngine.WorkflowEngine, (engine) =>
      WorkflowEngine.WorkflowEngine.of({
        ...engine,
        activityExecute: (activity, attempt) =>
          Effect.flatMap(WorkflowEngine.WorkflowInstance, (instance) => {
            const point = runner.killAt
            const trace = (what: Wire.Trace["what"]) =>
              Fs.appendFileSync(
                runner.trace,
                `${
                  JSON.stringify(
                    {
                      execution: instance.executionId,
                      activity: activity.name,
                      runner: process.pid,
                      at: Date.now(),
                      what
                    } satisfies Wire.Trace
                  )
                }\n`
              )
            trace("Start")
            const here = point !== undefined && activity.name === point.activity &&
              (point.execution === undefined || point.execution === instance.executionId)
            const dying: typeof activity = here && point.side === "BeforeRecord"
              ? Object.assign(Object.create(Object.getPrototypeOf(activity)), activity, {
                // an activity a signal interrupted did no work: only one that answered dies here
                executeEncoded: Effect.tap(activity.executeEncoded, () => Effect.sync(() => die(runner.deaths, point)))
              })
              : activity
            const traced: typeof activity = Object.assign(Object.create(Object.getPrototypeOf(dying)), dying, {
              executeEncoded: Effect.suspend(() => {
                trace("Run")
                return dying.executeEncoded
              }).pipe(
                Effect.onExit((exit) => Effect.sync(() => trace(Exit.hasInterrupts(exit) ? "Interrupt" : "Ran")))
              )
            })
            return Effect.tap(
              Effect.onInterrupt(engine.activityExecute(traced, attempt), () => Effect.sync(() => trace("Left"))),
              (result) =>
                Effect.sync(() => {
                  if (result._tag !== "Complete") return
                  trace("Stored")
                  Fs.appendFileSync(runner.stored, `${JSON.stringify([instance.executionId, activity.name])}\n`)
                  // an activity the journal already holds answers without running: it is no `BeforeRecord` point
                  if (here && point.side === "AfterRecord") die(runner.deaths, point)
                })
            )
          })
      }))
  )

export const main = <Chain, R>(
  runner: Wire.RunnerOptions<Chain>,
  hosted: { readonly workflows: ReadonlyArray<Hosted<R>>; readonly layer: Layer.Layer<R> }
): void => {
  const pg = PgClient.layer({
    url: Redacted.make(runner.postgres),
    maxConnections: 10,
    applicationName: `crash-runner-${process.pid}`,
    startupParameters: { idle_in_transaction_session_timeout: Wire.idleInTransactionSessionTimeout }
  })

  const Runner = Layer.unwrap(Effect.gen(function*() {
    // a connection outside the transaction of a hook activity: what it writes stays when the activity is rolled back
    const outside = Context.get(yield* Layer.build(pg), SqlClient.SqlClient)

    const hooks = TransactionHooks.layerTransactional((event) =>
      Effect.gen(function*() {
        const workflow = hosted.workflows.find(({ transactions }) => transactions.isEvent(event))
        if (workflow === undefined) return yield* Effect.die("an event of another workflow")
        const sql = yield* SqlClient.SqlClient
        const body = Wire.encode(event)
        const signed = event._tag === "Signed" ? workflow.attemptOf(event.signed) : undefined
        yield* outside`
          INSERT INTO hook_deliveries (idempotency_key, workflow, business_key, tag, body, runner)
          VALUES (${event.idempotencyKey}, ${event.workflow}, ${event.key}, ${event._tag}, ${body}, ${process.pid})
        `
        yield* sql`
          INSERT INTO hook_events
            (idempotency_key, workflow, business_key, tag, attempt, hash, sequence, filler, body, runner)
          VALUES (
            ${event.idempotencyKey}, ${event.workflow}, ${event.key}, ${event._tag}, ${event.attempt},
            ${signed?.hash ?? ("hash" in event ? String(event.hash) : null)},
            ${signed?.sequence?.toString() ?? null}, ${event._tag === "Signed" ? event.filler : null}, ${body},
            ${process.pid}
          )
        `
      })
    )

    const Cluster = NodeClusterSocket.layer({
      storage: "sql",
      shardingConfig: {
        ...runner.sharding,
        runnerAddress: Option.some(RunnerAddress.RunnerAddress.make({ host: "127.0.0.1", port: runner.port }))
      }
    }).pipe(Layer.orDie)

    const Engine = watched(runner).pipe(Layer.provide(ClusterWorkflowEngine.layer))

    const [first, ...others] = hosted.workflows.map(({ transactions }) => transactions.layer)
    if (first === undefined) return yield* Effect.die("the runner hosts no workflow")
    return Layer.mergeAll(first, ...others).pipe(
      Layer.provide(hooks),
      Layer.provideMerge(Sequencer.layerSql({ pollInterval: "50 millis" })),
      Layer.provideMerge(Engine),
      Layer.provideMerge(Cluster),
      Layer.provideMerge(pg),
      Layer.provide(hosted.layer)
    )
  }))

  // The member of the cluster of an API process: it stores requests and signals, runs no execution, and is assigned
  // no shard. It builds no workflow layer, no sequencer and no hook
  const Client = ClusterWorkflowEngine.layer.pipe(
    Layer.provideMerge(
      NodeClusterSocket.layer({
        clientOnly: true,
        storage: "sql",
        shardingConfig: { ...runner.sharding, runnerAddress: Option.none() }
      }).pipe(Layer.orDie)
    ),
    Layer.provideMerge(Layer.orDie(pg))
  )

  const store = (command: Wire.Command) => {
    const workflow = hosted.workflows.find(({ transactions }) => transactions.workflow._tag === command.workflow)
    if (workflow === undefined) return Effect.die(`the client knows no workflow ${command.workflow}`)
    const { transactions } = workflow
    switch (command._tag) {
      case "Submit":
        return Effect.asVoid(
          transactions.workflow.execute({ key: command.key, payload: Wire.decode(command.payload) }, { discard: true })
        )
      case "Await":
        return Effect.map(
          transactions.workflow.execute({ key: command.key, payload: Wire.decode(command.payload) }),
          (outcome) => (outcome as { readonly _tag: string })._tag
        )
      case "Cancel":
        return TransactionWorkflow.cancel(transactions, { key: command.key })
      case "Bump":
        return TransactionWorkflow.bump(transactions, { key: command.key, attempt: command.attempt })
    }
  }

  // one command per line, each answered once it is stored
  const serve = Effect.gen(function*() {
    const context = yield* Effect.context<WorkflowEngine.WorkflowEngine>()
    Readline.createInterface({ input: process.stdin }).on("line", (line) => {
      const command = JSON.parse(line) as Wire.Command
      Effect.runFork(
        (store(command) as Effect.Effect<string | void, unknown, WorkflowEngine.WorkflowEngine>).pipe(
          Effect.provide(context),
          Effect.matchCause({
            onFailure: (cause) => ({ id: command.id, error: String(cause) }),
            onSuccess: (outcome) => ({ id: command.id, outcome: outcome ?? undefined })
          }),
          Effect.map((answer) => void console.log(`${Wire.reply}${JSON.stringify(answer)}`))
        )
      )
    })
  })

  // a process must not outlive the test process, whose end closes this pipe
  process.stdin.on("end", () => process.exit(0))
  process.stdin.resume()

  const ready = Layer.effectDiscard(Effect.sync(() => console.log(Wire.ready)))
  const Main = runner.role === "Client"
    ? Layer.effectDiscard(serve).pipe(Layer.provide(Client))
    : Layer.provide(Layer.empty, Runner)
  // SIGTERM interrupts the layer: its finalizers run before the process ends
  NodeRuntime.runMain(Layer.launch(Layer.provideMerge(ready, Main)) as Effect.Effect<never>)
}
