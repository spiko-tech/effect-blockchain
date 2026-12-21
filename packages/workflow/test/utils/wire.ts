// What the test process and its runner processes share: the options a runner is started with, and the JSON form of
// the calls a runner makes to the simulated chain, which lives in the test process as a node lives outside a runner.
// This file and `runner.ts` are run by `node` itself, which only removes the types: relative imports, no enum.

export interface RunnerOptions {
  // the database of the world
  readonly postgres: string
  // the URL of the chain server of the test process
  readonly chain: string
  // the port other runners reach this runner at, on 127.0.0.1
  readonly port: number
  readonly lane: "Counter" | "Lease" | "None"
  readonly policy: {
    readonly rebroadcastAfterMillis: number
    readonly replaceAfterMillis: number
    readonly maxAttempts: number
  }
  // the delay between two deliveries of a hook that failed
  readonly hookRetryMillis: number
  // makes every `DurableClock.sleep` a durable clock, which suspends the execution, instead of a wait in memory
  readonly durableClocks: boolean
}

export const runnerOptionsVariable = "WORKFLOW_RUNNER_OPTIONS"

// The settings of the runners and of the client. The defaults suit a deployment: 35 seconds before the shards of a
// lost runner are taken, 10 seconds between two reads of the storage. The lock expiration is also the idle timeout of
// the PostgreSQL session that holds the shard locks, so it stays well above a stall of a loaded machine
export const shardingConfig = {
  shardsPerGroup: 12,
  shardLockExpiration: "8 seconds",
  shardLockRefreshInterval: "1 second",
  refreshAssignmentsInterval: "500 millis",
  runnerHealthCheckInterval: "1 second",
  entityMessagePollInterval: "500 millis",
  entityReplyPollInterval: "100 millis",
  entityTerminationTimeout: "500 millis",
  sendRetryInterval: "50 millis"
} as const

export type ChainMethod =
  | "prepare"
  | "floor"
  | "sign"
  | "broadcast"
  | "observe"
  | "replace"
  | "fill"
  // a point of a hook: `hook:<Event>:before` runs before the hook writes, `hook:<Event>:after` before it commits
  | `hook:${string}`

export interface ChainCall {
  readonly runner: number
  readonly method: ChainMethod
  // the business key of the execution
  readonly key: string
  readonly params: unknown
}

export type ChainAnswer =
  | { readonly _tag: "Ok"; readonly value: unknown }
  | { readonly _tag: "ChainError"; readonly reason: string }
  | { readonly _tag: "Unreplaceable"; readonly reason: "FeeCapReached" | "NotReplaceableYet" }

// JSON has neither `bigint` nor `undefined`, and the attempts hold both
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
