// What a behaviour story needs from a chain and its node, in terms no chain owns: a `World` opens one `Session` per
// story, a new account with its own `TransactionWorkflow`, engine and sequencer, on a node whose blocks the story
// produces by hand. A world declares the capabilities its node has, and the reason for each one it lacks.
import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"

// What a node can be asked to do beyond producing a block. A story names the ones it requires
export type Capability =
  // the node shows the transactions it holds outside a block, so an attempt can be read as `Pending`
  | "VisiblePool"
  // a transaction paying more replaces the pool transaction of the same sequence
  | "ReplaceByFee"
  // a sequence left unused holds the later ones back, and the chain has `fill`
  | "FillSequence"
  | "DropFromPool"
  | "RaiseMinimumFee"
  | "Reorganise"

export const capabilities: ReadonlyArray<Capability> = [
  "VisiblePool",
  "ReplaceByFee",
  "FillSequence",
  "DropFromPool",
  "RaiseMinimumFee",
  "Reorganise"
]

// One signed transaction of an execution. `fee` is what a replacement is priced from, in the unit of the chain
export interface Attempt {
  readonly hash: string
  readonly sequence: bigint | undefined
  readonly fee: bigint
}

// Where one attempt stands alone. `SequenceTaken`: its sequence is used in a confirmed block and it is in none
export type Status = "Pending" | "NotFound" | "Included" | "Confirmed" | "Failed" | "Expired" | "SequenceTaken"

// A hook event of the workflow with the hashes as strings, and the attempt of a `Signed` event
export interface Event {
  readonly _tag: TransactionHooks.TransactionEvent["_tag"]
  readonly key: string
  // the number of attempts signed when the event was emitted
  readonly attempt: number
  readonly hash?: string
  readonly replaced?: string
  readonly block?: bigint
  readonly reason?: unknown
  readonly sequence?: TransactionHooks.SequenceDisposition
  readonly signed?: Attempt
  readonly filler?: boolean
}

export type Outcome =
  | {
    readonly _tag: "Confirmed"
    readonly hash: string
    readonly block: bigint
    readonly attempts: ReadonlyArray<Attempt>
  }
  | {
    readonly _tag: "Failed"
    readonly hash: string
    readonly block: bigint
    readonly attempts: ReadonlyArray<Attempt>
  }
  | { readonly _tag: "SequenceTaken"; readonly block: bigint; readonly attempts: ReadonlyArray<Attempt> }
  | { readonly _tag: "Rejected" }
  | {
    readonly _tag: "Cancelled" | "Abandoned"
    readonly attempts: ReadonlyArray<Attempt>
    readonly sequence: TransactionHooks.SequenceDisposition
    readonly filler: Attempt | undefined
  }

// What the node answers to a broadcast, once the adapter of the chain has read it. `Refused` is any other refusal
export type Answer = "Accepted" | "ReplacementUnderpriced" | "InvalidSequence" | "FeeTooLow" | "Refused"

export interface Options {
  // blocks under the head before a block is confirmed, 0 by default
  readonly confirmations?: number | undefined
  // The policy of the workflow. Without `rebroadcastAfter` and `replaceAfter`, a world keeps both timers out of the
  // way of a story: only a step of the story then moves an attempt
  readonly policy?: {
    readonly rebroadcastAfter?: Duration.Input | undefined
    readonly replaceAfter?: Duration.Input | undefined
    readonly feeMultiplier?: number | undefined
    readonly maxAttempts?: number | undefined
    // the fee cap, in percent of the fee the first attempt pays
    readonly feeCapPercent?: number | undefined
  } | undefined
}

export interface Session {
  // Starts the execution of the workflow for the business key, in the background. With `holdBeforeBroadcast`, its
  // `Signed` hook waits for `release` before it answers, so the first attempt is signed and not sent
  readonly start: (key: string, options?: { readonly holdBeforeBroadcast?: boolean | undefined }) => Effect.Effect<void>
  readonly release: (key: string) => Effect.Effect<void>
  readonly cancel: (key: string) => Effect.Effect<void>
  // sends the `bump` signal for the attempt number `attempt`
  readonly bump: (key: string, attempt: number) => Effect.Effect<void>
  // waits for the execution to end
  readonly outcome: (key: string) => Effect.Effect<Outcome>
  // the keys started, and whether each execution ended
  readonly executions: () => ReadonlyArray<{ readonly key: string; readonly ended: boolean }>
  // the attempts signed for the key, in order, without its filler
  readonly attempts: (key: string) => ReadonlyArray<Attempt>
  readonly filler: (key: string) => Attempt | undefined
  readonly events: (key: string) => ReadonlyArray<Event>
  // the journal keys the engine was asked for, and the ones asked twice in one run of a workflow body
  readonly activities: { readonly names: () => ReadonlyArray<string>; readonly reused: () => ReadonlyArray<string> }

  // reads one attempt alone, with the `observe` of the chain adapter
  readonly statusOf: (attempt: Attempt) => Effect.Effect<Status>
  // sends the attempt again with the `broadcast` of the chain adapter
  readonly broadcastAgain: (attempt: Attempt) => Effect.Effect<Answer>
  // the next sequence the chain accepts for the account, `undefined` on a chain without sequences
  readonly nextSequence: Effect.Effect<bigint | undefined>

  // The node stops producing blocks by itself. `Story.make` calls it before anything else
  readonly holdBlocks: Effect.Effect<void>
  // closes one block with what the pool holds and can land
  readonly produceBlock: Effect.Effect<void>
  // `DropFromPool`: the node forgets the attempt
  readonly dropFromPool: (attempt: Attempt) => Effect.Effect<void>
  // `RaiseMinimumFee`: the node now takes into a block only what pays `percent` of the fee the first attempts paid
  readonly raiseMinimumFee: (percent: number) => Effect.Effect<void>
  // `Reorganise`: the last block leaves the chain, and the node does not put its transactions back in its pool
  readonly reorganise: Effect.Effect<void>
  // `ReplaceByFee`: another signer of the account sends a transaction at the sequence of the last attempt of the key,
  // paying `percent` of its fee. It answers the hash
  readonly outbid: (key: string, percent: number) => Effect.Effect<string>

  // Waits for `condition`, in the time of the world: the test clock on a simulated chain, real time on a node. It
  // dies naming `what` when the wait is too long
  readonly until: (what: string, condition: Effect.Effect<boolean>) => Effect.Effect<void>
}

export class World extends Context.Service<World, {
  readonly name: string
  readonly capabilities: ReadonlySet<Capability>
  // why the node lacks each capability that is not in `capabilities`
  readonly absent: Partial<Record<Capability, string>>
  readonly open: (options?: Options) => Effect.Effect<Session, never, Scope.Scope>
}>()("@effect-blockchain/workflow/test/stories/World") {}

// A world as the runner registers it. `live` runs its stories in real time. `disabled` is why it does not run here,
// such as a missing environment variable
export interface Definition {
  readonly name: string
  readonly capabilities: ReadonlySet<Capability>
  readonly absent: Partial<Record<Capability, string>>
  readonly live: boolean
  readonly disabled?: string | undefined
  readonly layer: Layer.Layer<World>
}
