// What a process-kill story needs from a chain and its node: a `World` opens one `Session` per story, with new
// accounts, a database of its own and no runner. The runners are processes the story starts and kills. The story
// reaches them through the database only, and drives the node itself. `../README.md` tells how to write a world.
import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import type * as Core from "../core/Story.ts"
import type * as Shared from "../World.ts"
import type * as Wire from "./Wire.ts"

// The capabilities of the transaction layer, which a world of a node declares for both kinds of stories, and
// `FencedRunners`: a runner that lost its executions to another one writes nothing more to their journal
export type Capability = Shared.Capability | "FencedRunners"

// Adds `FencedRunners` to the capabilities of a node. It is a property of the engine of the runners, and it is
// absent: `STORY_CRASH_UNFENCED` declares it present, to run its stories while working on it
export const withEngine = (
  declaration: Pick<Core.Capabilities<Shared.Capability>, "capabilities" | "absent">
): Pick<Core.Capabilities<Capability>, "capabilities" | "absent"> =>
  process.env.STORY_CRASH_UNFENCED !== undefined
    ? { capabilities: new Set<Capability>([...declaration.capabilities, "FencedRunners"]), absent: declaration.absent }
    : {
      capabilities: declaration.capabilities,
      absent: {
        ...declaration.absent,
        FencedRunners: "`ClusterWorkflowEngine` of effect 4.2.0 does not fence a runner that stopped for longer than " +
          "`shardLockExpiration` and runs again: it still writes to the journal of an execution another runner " +
          "took, and a later replay honours one `bump` twice (about 1 run in 9 on a busy machine). " +
          "`STORY_CRASH_UNFENCED=1` runs the story"
      }
    }

// the accounts of a session. A key names its account before a slash, as `bob/payment-1`, and is of `alice` otherwise
export const accounts = ["alice", "bob"] as const
export type Account = typeof accounts[number]
export const accountOf = (key: string): Account => key.startsWith("bob/") ? "bob" : "alice"

export interface Attempt {
  readonly hash: string
  readonly sequence: bigint | undefined
}

// the outcome of an execution, as the engine stores it
export interface Outcome {
  readonly _tag: "Confirmed" | "Failed" | "SequenceTaken" | "Rejected" | "Cancelled" | "Abandoned"
  readonly hash?: string
  readonly attempts: ReadonlyArray<Attempt>
  readonly sequence?: TransactionHooks.SequenceDisposition
  readonly filler?: Attempt | undefined
}

// One hook event as a runner recorded it. A row of `events` committed with the journal entry of its hook activity,
// and a row of `deliveries` is one call of the handler, whatever became of its activity
export interface Recorded {
  readonly idempotencyKey: string
  readonly key: string
  readonly tag: TransactionHooks.TransactionEvent["_tag"]
  readonly hash: string | undefined
  // the event as the handler received it
  readonly body: string
  // the process that recorded it
  readonly runner: number
}

// the attempt of a `Signed` event that committed
export interface Signed extends Attempt {
  readonly key: string
  readonly filler: boolean
}

// one row of the sequencer. `key` is the business key of its execution, `undefined` for an execution no step named
export interface Allocation {
  readonly key: string | undefined
  readonly sequence: bigint | undefined
  readonly state: "Held" | "Released" | "Abandoned"
}

// One transaction of an account in a block of the canonical chain. `key` is the business key whose payload it
// carries, `undefined` for a transaction that carries none, as a filler
export interface Landed {
  readonly hash: string
  readonly sequence: bigint | undefined
  readonly key: string | undefined
}

// where a story kills a runner: an activity of the execution of `key`, and the side of its record
export interface KillAt {
  readonly key: string
  readonly activity: string
  readonly side: Wire.Side
  // the runner stops there with SIGSTOP instead of dying
  readonly stop?: boolean | undefined
}

// One time the activities of an execution went from a runner to another one. `how` tells why the first one gave
// it: it was killed, it received SIGTERM, it stopped running for a while, or the shards were assigned again while
// it ran. `millis` is how long the execution had no runner
export interface Handover {
  readonly key: string
  readonly from: number
  readonly to: number
  readonly how: "Killed" | "Stopped" | "Frozen" | "Rebalanced"
  readonly millis: number
  // the last line of the trace of the first runner, as `Interrupt of observe/1`, and the time the second one started
  readonly after: string
  readonly at: number
  // the trace of the execution in the 90 seconds before and after that time
  readonly later: ReadonlyArray<string>
}

export interface Session {
  // Starts a runner process on the storage of the session and waits until it is ready. With `killAt`, the runner
  // kills itself there. A runner started while none is alive takes the address of the last one, as a process that
  // is started again on its host. It answers the process id
  // `address` is the port of a runner that is gone, for a process started again where it was
  readonly startRunner: (
    options?: { readonly killAt?: KillAt | undefined; readonly address?: number | undefined }
  ) => Effect.Effect<number>
  // SIGTERM, as a pod that is replaced receives it: returns the milliseconds the process took to end, and dies when
  // it does not end by itself within the grace period
  readonly stopRunner: (runner: number) => Effect.Effect<number>
  // the port of a runner
  readonly addressOf: (runner: number) => number
  // Starts a member of the cluster that runs no execution, as the API process of an application, and answers its
  // process id: `submit`, `cancel` and `bump` take it as `from`. `killRunner` and `stopRunner` end it
  readonly startClient: Effect.Effect<number>
  readonly clients: () => ReadonlyArray<number>
  // the number of executions whose last activity ran in each runner
  readonly hosts: () => ReadonlyMap<number, number>
  // the runner in which the last activity of the execution of `key` ran, none before its first activity
  readonly hostOf: (key: string) => Effect.Effect<number | undefined>
  readonly handovers: Effect.Effect<ReadonlyArray<Handover>>
  // the milliseconds each runner that received SIGTERM took to end
  readonly stops: () => ReadonlyArray<number>
  // The client process `from` executes the workflow of `key` and waits for its outcome, as a caller of `execute`
  // that does not discard. `awaited` answers the tag of the outcome it received, and dies when it received none
  readonly awaitOutcome: (key: string, from: number) => Effect.Effect<void>
  readonly awaited: (key: string) => Effect.Effect<string>
  // the number of the shard of the execution of `key`, from 1
  readonly shardOf: (key: string) => Effect.Effect<number>
  // `kill -9` from outside: returns once the process is gone
  readonly killRunner: (runner: number) => Effect.Effect<void>
  // Waits until the runner killed itself, and answers the kill point it wrote before. It dies when the runner stopped
  // any other way
  readonly death: (runner: number) => Effect.Effect<Wire.KillPoint>
  // the activities of the execution of `key` whose result a runner stored, in order
  readonly stored: (key: string) => Effect.Effect<ReadonlyArray<string>>
  // waits until a runner started with a `stop` point wrote it, which it does before it stops
  readonly stoppedAt: (runner: number) => Effect.Effect<Wire.KillPoint>
  // SIGSTOP and SIGCONT: the process stays, runs nothing, and keeps its connections until the other side closes them
  readonly freezeRunner: (runner: number) => Effect.Effect<void>
  readonly wakeRunner: (runner: number) => Effect.Effect<void>
  // the runners alive, in the order they started
  readonly runners: () => ReadonlyArray<number>
  // what a runner printed
  readonly output: (runner: number) => string
  // what the engine stores of the session, for the report of a story that fails: the runners, the shard locks, the
  // messages that are not processed and the trace
  readonly diagnostics: Effect.Effect<string>

  // Stores the request of the execution of `key`, and returns without waiting for a runner
  // `from` is a client process, and the client of the test process when absent
  readonly submit: (key: string, from?: number) => Effect.Effect<void>
  readonly cancel: (key: string, from?: number) => Effect.Effect<void>
  readonly bump: (key: string, attempt: number, from?: number) => Effect.Effect<void>
  // the keys submitted
  readonly keys: () => ReadonlyArray<string>
  // the outcome the engine stores for `key`, none while the execution runs
  readonly outcome: (key: string) => Effect.Effect<Option.Option<Outcome>>
  readonly events: (key: string) => Effect.Effect<ReadonlyArray<Recorded>>
  readonly deliveries: (key: string) => Effect.Effect<ReadonlyArray<Recorded>>
  // the attempts and the filler whose `Signed` event committed, in order
  readonly signed: (key: string) => Effect.Effect<ReadonlyArray<Signed>>
  // every row of the sequencer, by sequence
  readonly allocations: Effect.Effect<ReadonlyArray<Allocation>>

  // as in a `World.Session` of the transaction layer
  readonly produceBlock: Effect.Effect<void>
  // `VisiblePool`: the hashes of the transactions of the account the node holds outside a block
  readonly pool: (account: Account) => Effect.Effect<ReadonlyArray<string>>
  // the transactions of the account in the blocks of the canonical chain since the session opened, in order
  readonly landed: (account: Account) => Effect.Effect<ReadonlyArray<Landed>>
  // the next sequence the chain accepts for the account, `undefined` on a chain without sequences
  readonly nextSequence: (account: Account) => Effect.Effect<bigint | undefined>

  // waits for `condition` in real time, and dies naming `what` when the wait is too long
  readonly until: (what: string, condition: Effect.Effect<boolean>) => Effect.Effect<void>
}

export class World extends Context.Service<World, {
  readonly name: string
  readonly capabilities: ReadonlySet<Capability>
  readonly absent: Partial<Record<Capability, string>>
  readonly open: () => Effect.Effect<Session, never, Scope.Scope>
}>()("@effect-blockchain/workflow/test/stories/crash/World") {}

export type Definition = Core.Definition<Capability, World>
