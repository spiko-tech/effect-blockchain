// What the test process and a runner process share: the options a runner starts with, the kill points and the tables
// the hooks of a runner write. `node` runs this file and `RunnerProcess.ts` as they are, removing the types only: relative
// imports, no enum.

import type * as Duration from "effect/Duration"

// Where a runner can be killed around one activity of an execution. An activity is durable once the engine stored its
// result, so its two sides are:
// - `BeforeRecord`: the activity did its work (the node answered, the sequencer or the hook wrote) and its result is
//   not stored. A new runner runs the activity again.
// - `AfterRecord`: the result is stored and the workflow has not started its next step. A new runner reads it back.
export type Side = "BeforeRecord" | "AfterRecord"

// One place where a runner kills itself with SIGKILL. `activity` is a journal name of `docs/concepts.md`, as
// `broadcast/1` or `hook:Confirmed/1`, and `execution` the execution id it must belong to, any execution when absent
export interface KillPoint {
  readonly activity: string
  readonly side: Side
  readonly execution?: string | undefined
  // the runner sends itself SIGSTOP there instead, once: it stops running, keeps its process and runs on at SIGCONT
  readonly stop?: boolean | undefined
}

export const describeKillPoint = ({ activity, side }: KillPoint): string =>
  side === "BeforeRecord" ? `after ${activity} ran and before its result is stored` : `after ${activity} is stored`

// what `TransactionWorkflow.make` takes beside the submission, in JSON
export interface Settings {
  readonly rebroadcastAfterMillis: number
  readonly replaceAfterMillis: number
  readonly maxAttempts: number
  readonly feeMultiplier: number
  readonly pollIntervalMillis: number
  // the delay between two tries of a chain step that failed
  readonly retryMillis: number
  // the delay between two deliveries of a hook that failed
  readonly hookRetryMillis: number
}

// One line of the trace file. A runner appends `Start` when the workflow of an execution asks for an activity in its
// process, which a replay does for each activity the journal holds, `Run` and `Ran` around the body of the activity,
// `Stored` once the engine stored the result, `Interrupt` when the body is interrupted and `Left` when the workflow
// is, as the engine does to hand its shard to another runner
export interface Trace {
  readonly execution: string
  readonly activity: string
  readonly runner: number
  readonly at: number
  readonly what: "Start" | "Run" | "Ran" | "Interrupt" | "Left" | "Stored"
}

// What a client process reads on its standard input, one JSON value per line. `payload` is `encode`d
export type Command =
  | {
    readonly id: number
    readonly _tag: "Submit"
    readonly workflow: string
    readonly key: string
    readonly payload: string
  }
  // joins the execution of `key` and answers its outcome once it ended, as a caller that waits for `execute`
  | {
    readonly id: number
    readonly _tag: "Await"
    readonly workflow: string
    readonly key: string
    readonly payload: string
  }
  | { readonly id: number; readonly _tag: "Cancel"; readonly workflow: string; readonly key: string }
  | {
    readonly id: number
    readonly _tag: "Bump"
    readonly workflow: string
    readonly key: string
    readonly attempt: number
  }

// the line a client process prints once a command is stored, followed by `{ id, error?, outcome? }` in JSON
export const reply = "crash-client-reply "

export interface RunnerOptions<Chain = unknown> {
  // `Client`: the process is a member of the cluster that runs no execution (`clientOnly`). It takes no address,
  // and stores the commands it reads on its standard input. A runner by default
  readonly role?: "Runner" | "Client" | undefined
  // overrides of `shardingConfig`, the same for every member of a session
  readonly sharding: ShardingOverrides
  // the file a runner appends a `Trace` line to
  readonly trace: string
  // the database of the session: the journal, the allocations and the rows of the hooks
  readonly postgres: string
  // the port other members of the cluster reach this runner at, on 127.0.0.1
  readonly port: number
  readonly settings: Settings
  // what the entry script of the chain reads: the node and the accounts
  readonly chain: Chain
  readonly killAt?: KillPoint | undefined
  // the file a runner appends its kill point to before it kills itself
  readonly deaths: string
  // the file a runner appends each activity to once the engine stored its result, as `[executionId, activity]`
  readonly stored: string
}

export const runnerOptionsVariable = "WORKFLOW_CRASH_RUNNER_OPTIONS"

// the line a runner prints once its layer is built
export const ready = "crash-runner-ready"

// The settings of the runners and of the client, as `test/utils/wire.ts` has them. The lock expiration is how long a
// runner that died stays a member of the cluster for a runner at another address: 35 seconds by default
export const shardingConfig = {
  shardsPerGroup: 12,
  shardLockExpiration: "8 seconds",
  shardLockRefreshInterval: "1 second",
  refreshAssignmentsInterval: "200 millis",
  runnerHealthCheckInterval: "1 second",
  entityMessagePollInterval: "200 millis",
  entityReplyPollInterval: "50 millis",
  entityTerminationTimeout: "500 millis",
  sendRetryInterval: "50 millis"
} as const

// `idle_in_transaction_session_timeout` of the sessions of a runner, in milliseconds. A runner that stops running
// inside a transaction keeps the row locks of that transaction, and the runner that takes its shards waits for them
// when it releases the claims of the first one: it gives up after one refresh interval, and the messages stay claimed
// for 10 minutes (effect 4.2.0, `resetShards` in `cluster/Sharding.ts`). PostgreSQL therefore ends such a session
// before the shard locks expire: the timeout is below `shardLockExpiration` minus `shardLockRefreshInterval`
export const idleInTransactionSessionTimeout = "4000"

// The tables of the hooks. `hook_events` is written through the `SqlClient` of the journal, in the transaction of
// the hook activity: one row per event that committed. `hook_deliveries` is written through another connection,
// which commits at once: one row per call of the handler, as an HTTP callback would count them
export const tables = [
  `CREATE TABLE IF NOT EXISTS hook_events (
    id BIGSERIAL PRIMARY KEY,
    idempotency_key TEXT NOT NULL,
    workflow TEXT NOT NULL,
    business_key TEXT NOT NULL,
    tag TEXT NOT NULL,
    attempt INT NOT NULL,
    hash TEXT,
    sequence TEXT,
    filler BOOLEAN,
    body TEXT NOT NULL,
    runner INT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS hook_deliveries (
    id BIGSERIAL PRIMARY KEY,
    idempotency_key TEXT NOT NULL,
    workflow TEXT NOT NULL,
    business_key TEXT NOT NULL,
    tag TEXT NOT NULL,
    body TEXT NOT NULL,
    runner INT NOT NULL
  )`
]

export type ShardingOverrides = Partial<
  { readonly [Key in keyof typeof shardingConfig]: Key extends "shardsPerGroup" ? number : Duration.Input }
>

// `STORY_CRASH_SHARDING=defaults` runs a session on the defaults of `ShardingConfig`, to measure what a deployment
// that sets nothing waits for. A JSON object overrides single settings
export const shardingOverrides = (environment: Record<string, string | undefined> = process.env): ShardingOverrides => {
  const value = environment.STORY_CRASH_SHARDING
  if (value === undefined || value === "") return shardingConfig
  if (value === "defaults") return {}
  return { ...shardingConfig, ...(JSON.parse(value) as ShardingOverrides) }
}

// JSON has neither `bigint` nor `undefined`, and an event holds both
export const encode = (value: unknown): string =>
  JSON.stringify(
    value,
    (_, each) =>
      typeof each === "bigint" ? { $bigint: each.toString() } : each === undefined ? { $undefined: true } : each
  )

const revive = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(revive)
  if (typeof value !== "object" || value === null) return value
  const record = value as Record<string, unknown>
  if (typeof record.$bigint === "string") return BigInt(record.$bigint)
  if (record.$undefined === true) return undefined
  return Object.fromEntries(Object.entries(record).map(([key, each]) => [key, revive(each)]))
}

export const decode = (text: string): unknown => revive(JSON.parse(text))
