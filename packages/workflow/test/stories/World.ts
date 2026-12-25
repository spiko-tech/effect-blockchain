// What a behaviour story of the transaction workflow needs from a chain and its node, in terms no chain owns: a
// `World` opens one `Session` per story, a new account with its own `TransactionWorkflow`, engine and sequencer. A
// world declares the capabilities it has, and the reason for each one it lacks. `README.md` tells how to write one.
import type * as Submission from "@effect-blockchain/core/Submission"
import type * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import type * as Core from "./core/Story.ts"
import type * as FaultProxy from "./FaultProxy.ts"

// What a world can do. A story names the ones it requires. `README.md` states what each one promises
export type Capability =
  // the lane of the account, of which a world has one. `Sequences` comes with a `Counter` and with a `Lease` lane
  | "CounterLane"
  | "LeaseLane"
  | "NoneLane"
  | "Sequences"
  // the node closes a block only when the story asks, so a transaction sent to it stays out of the chain until then
  | "ManualBlocks"
  // the node shows the transactions it holds outside a block, so an attempt can be read as `Pending`
  | "VisiblePool"
  // a transaction paying more replaces the transaction of the same sequence the node holds
  | "ReplaceByFee"
  // a sequence left unused holds the later ones back, and the chain has `fill`
  | "FillSequence"
  | "DropFromPool"
  | "RaiseMinimumFee"
  | "Reorganise"
  // an attempt carries an expiry, and the world can let the chain pass it
  | "Expiry"
  // the world can keep the broadcasts of an attempt from the node while the workflow believes they succeeded
  | "WithholdBroadcast"
  // a broadcast fails with an error that is not final, before the node takes the transaction or after it
  | "RefuseBroadcast"
  // a broadcast fails with an error the `isFinal` of the chain accepts
  | "RefuseBroadcastForGood"
  // a transaction passes `prepare` and fails in its block
  | "FailInBlock"
  // `prepare` fails with an error the `isFinal` of the chain accepts
  | "FailAtPrepare"
  // a transaction of the account that is no attempt of the workflow lands at the sequence of one
  | "ForeignTransaction"
  // a provider stands between the workflow and the node, and the story makes its requests fail
  | "ProviderFaults"
  // that provider can answer its reads as a node that stopped following the chain
  | "StaleProvider"
  // the chain layer has two endpoints, each behind a provider of its own
  | "TwoEndpoints"
  // `prepare` sends a read no other step sends, which the provider can fail alone
  | "PrepareReads"
  // The answer of the node to the read of a transaction carries the head of the node that answered, so an answer of
  // a node that lags behind another one of its provider shows it
  | "HeadInAnswers"

export const capabilities: ReadonlyArray<Capability> = [
  "CounterLane",
  "LeaseLane",
  "NoneLane",
  "Sequences",
  "ManualBlocks",
  "VisiblePool",
  "ReplaceByFee",
  "FillSequence",
  "DropFromPool",
  "RaiseMinimumFee",
  "Reorganise",
  "Expiry",
  "WithholdBroadcast",
  "RefuseBroadcast",
  "RefuseBroadcastForGood",
  "FailInBlock",
  "FailAtPrepare",
  "ForeignTransaction",
  "ProviderFaults",
  "StaleProvider",
  "TwoEndpoints",
  "PrepareReads",
  "HeadInAnswers"
]

// the decision of a world of a real node that `Provider.withProxy` does not decorate
export const withoutProvider = {
  ProviderFaults: "this world has no proxy in front of its node",
  StaleProvider: "this world has no proxy in front of its node",
  TwoEndpoints: "this world has no proxy in front of its node",
  PrepareReads: "this world has no proxy in front of its node",
  HeadInAnswers: "this world has no proxy in front of its node"
} as const

type Lane = Submission.Lane["_tag"]

const laneCapabilities: Record<Lane, ReadonlyArray<Capability>> = {
  Counter: ["CounterLane", "Sequences"],
  Lease: ["LeaseLane", "Sequences"],
  None: ["NoneLane"]
}

// The capabilities of a world, from its lane, the other ones it has and the reason for each one it lacks. It throws
// when a capability is neither present nor given a reason, or is both: a world accounts for every capability
export const declare = (options: {
  readonly lane: Lane
  readonly present: ReadonlyArray<Exclude<Capability, "CounterLane" | "LeaseLane" | "NoneLane" | "Sequences">>
  readonly absent: Partial<Record<Capability, string>>
}): Pick<Core.Capabilities<Capability>, "capabilities" | "absent"> => {
  const present = new Set<Capability>([...laneCapabilities[options.lane], ...options.present])
  const lanes = `the account is on a ${options.lane} lane`
  const absent: Partial<Record<Capability, string>> = {
    ...(options.lane === "Counter" ? {} : { CounterLane: lanes }),
    ...(options.lane === "Lease" ? {} : { LeaseLane: lanes }),
    ...(options.lane === "None"
      ? { Sequences: "a transaction of a None lane carries no sequence" }
      : { NoneLane: lanes }),
    ...options.absent
  }
  for (const capability of capabilities) {
    const reason = absent[capability]
    if (present.has(capability) && reason !== undefined) {
      throw new Error(`${capability} is declared both present and absent (${reason})`)
    }
    if (!present.has(capability) && reason === undefined) {
      throw new Error(`${capability} is neither present nor absent with a reason`)
    }
  }
  return { capabilities: present, absent }
}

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
  // when the event was recorded, among the events and the allocations of the session: a higher one came later
  readonly order: number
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

// One activity of an execution, by its journal name, as `observe/1/1`. `ended`: it gave its result, which is
// `result`. An activity that a signal interrupted, as an observation, never ends
export interface Activity {
  readonly name: string
  readonly ended: boolean
  readonly result: unknown
}

// What the sequencer did for an execution on a lane with sequences. `Allocated` is recorded when `allocate` answers,
// `Released` and `Abandoned` when the sequencer is asked: an allocation with a higher `order` than an end was given
// after it
export interface Allocation {
  readonly _tag: "Allocated" | "Released" | "Abandoned"
  // on the same scale as the `order` of an `Event`
  readonly order: number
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
  | {
    readonly _tag: "SequenceTaken"
    readonly block: bigint
    // the transaction that used the sequence, on a chain whose adapter names it
    readonly usedBy?: string
    readonly attempts: ReadonlyArray<Attempt>
  }
  | { readonly _tag: "Rejected" }
  | {
    readonly _tag: "Cancelled"
    readonly attempts: ReadonlyArray<Attempt>
    readonly sequence: TransactionHooks.SequenceDisposition
    readonly filler: Attempt | undefined
  }
  | {
    readonly _tag: "Abandoned"
    // every attempt expired, or the chain step named failed with a final error
    readonly cause: { readonly _tag: "Expired" } | { readonly _tag: "StepFailed"; readonly step: Submission.Step }
    readonly attempts: ReadonlyArray<Attempt>
    readonly sequence: TransactionHooks.SequenceDisposition
    readonly filler: Attempt | undefined
  }

// What the node answers to a broadcast, once the adapter of the chain has read it. `Refused` is any other refusal
export type Answer = "Accepted" | "ReplacementUnderpriced" | "InvalidSequence" | "FeeTooLow" | "Refused"

// What the transaction of a business key does. `FailsInBlock` needs `FailInBlock`, and `FailsAtPrepare` needs
// `FailAtPrepare`
export type Payload = "Succeeds" | "FailsInBlock" | "FailsAtPrepare"

// What an injected broadcast does. `Retryable`: the node did not take the transaction, and the error is not final.
// `AnswerLost`: the node took it, and the same error is answered. `Final`: the node did not take it, and the
// `isFinal` of the chain accepts the error. `Swallowed`: the broadcast succeeds and nothing was sent
export type Refusal = "Retryable" | "AnswerLost" | "Final" | "Swallowed"

// The requests of the workflow a step names, whatever the chain calls them. `Broadcast` sends a transaction,
// `Sequence` reads the next sequence of the account for an allocation, `Prepare` is a read only `prepare` makes,
// `Transaction` reads one transaction by its hash, and `Any` is every request
export type ProviderRole = "Broadcast" | "Sequence" | "Prepare" | "Transaction" | "Any"

// What a session scripts of the provider between its workflow and the node: `ProviderFaults`, `StaleProvider` and
// `TwoEndpoints`. An `endpoint` is the place of an endpoint in the list of the chain layer, from 0: every endpoint
// when it is not given
export interface Provider {
  // how many endpoints the chain layer has
  readonly endpoints: number
  // the requests one call of the chain layer sends to an endpoint that keeps failing, before it gives up
  readonly requestsPerCall: number
  // The next `times` requests of the role fail with `fault` at each endpoint, and every later one when `times` is
  // not given
  readonly fail: (
    role: ProviderRole,
    fault: FaultProxy.Fault,
    options?: { readonly times?: number | undefined; readonly endpoint?: number | undefined }
  ) => Effect.Effect<void>
  // `StaleProvider`: every endpoint answers its reads as a node that stopped following the chain now. With `only`,
  // that node answers the reads of the role alone, and the node of the world the other ones
  readonly lag: (only?: ProviderRole) => Effect.Effect<void>
  // `StaleProvider`: the reads of every endpoint alternate between the node and a node that stopped following the
  // chain now, and `first` answers the next one
  readonly alternate: (first: "Live" | "Stale") => Effect.Effect<void>
  // every endpoint forwards every request again: no fault is left, and the node answers the reads
  readonly recover: Effect.Effect<void>
  // the requests of the role an endpoint received since the session opened
  readonly received: (role: ProviderRole, endpoint?: number) => ReadonlyArray<FaultProxy.Received>
}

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
  // `Signed` hook waits for `release` before it answers, so the first attempt is signed and not sent. A key started
  // twice joins the execution it already has
  readonly start: (
    key: string,
    options?: { readonly holdBeforeBroadcast?: boolean | undefined; readonly payload?: Payload | undefined }
  ) => Effect.Effect<void>
  readonly release: (key: string) => Effect.Effect<void>
  // Runs the effect once, when the sequencer is next asked for a sequence and before it reads the chain: `prepare` is
  // over by then, so a fault it starts meets the reads of the allocation and of the steps after it
  readonly beforeNextAllocation: (effect: Effect.Effect<void>) => Effect.Effect<void>
  // Sends the `cancel` signal, and returns once the execution took it into account or ended: what the chain does next
  // meets a cancelled execution. It returns at once for an execution that is not started or that is held, which reads
  // the signal later
  readonly cancel: (key: string) => Effect.Effect<void>
  // sends the `bump` signal for the attempt number `attempt`
  readonly bump: (key: string, attempt: number) => Effect.Effect<void>
  // waits for the execution to end. It dies when two starts of the key did not answer the same outcome
  readonly outcome: (key: string) => Effect.Effect<Outcome>
  // the keys started, and whether each execution ended
  readonly executions: () => ReadonlyArray<{ readonly key: string; readonly ended: boolean }>
  // the attempts signed for the key, in order, without its filler
  readonly attempts: (key: string) => ReadonlyArray<Attempt>
  readonly filler: (key: string) => Attempt | undefined
  readonly events: (key: string) => ReadonlyArray<Event>
  // `of`: the activities of the execution of the key, in the order the workflow started them. `names` and `reused`:
  // the journal names the engine was asked for in the whole session, and the ones asked twice in one run of a
  // workflow body. A step reads `of`, and the end check reads the other two
  readonly activities: {
    readonly of: (key: string) => ReadonlyArray<Activity>
    readonly names: () => ReadonlyArray<string>
    readonly reused: () => ReadonlyArray<string>
  }
  // what the sequencer did for the execution of the key, in order: nothing on a `None` lane
  readonly allocations: (key: string) => ReadonlyArray<Allocation>

  // reads one attempt alone, with the `observe` of the chain adapter, on the node itself
  readonly statusOf: (attempt: Attempt) => Effect.Effect<Status>
  // sends the attempt again with the `broadcast` of the chain adapter
  readonly broadcastAgain: (attempt: Attempt) => Effect.Effect<Answer>
  // the next sequence the node accepts for the account, `undefined` on a chain without sequences
  readonly nextSequence: Effect.Effect<bigint | undefined>

  // The chain goes one block further. With `ManualBlocks` it closes one block with what the node holds and can
  // land, and no block is produced otherwise. Without it, it waits for the next block of the node
  readonly produceBlock: Effect.Effect<void>
  // `DropFromPool`: the node forgets the attempt
  readonly dropFromPool: (attempt: Attempt) => Effect.Effect<void>
  // `RaiseMinimumFee`: the node now takes into a block only what pays `percent` of the fee the first attempts paid
  readonly raiseMinimumFee: (percent: number) => Effect.Effect<void>
  // `Reorganise`: the last block leaves the chain, and the node does not put its transactions back in its pool. A
  // real node has a block without them at that height afterwards: an adapter cannot tell a shorter chain from a node
  // that lags
  readonly reorganise: Effect.Effect<void>
  // `ReplaceByFee`: another signer of the account sends a transaction at the sequence of the last attempt of the key,
  // paying `percent` of its fee. It answers the hash
  readonly outbid: (key: string, percent: number) => Effect.Effect<string>
  // `Expiry`: returns once no attempt signed so far for the key can enter a block, and none of them did. A world
  // with `ManualBlocks` closes blocks that hold none of them. Any other world waits for the chain, and dies when one
  // of these attempts is not withheld
  readonly passValidity: (key: string) => Effect.Effect<void>
  // `WithholdBroadcast`: every broadcast of the attempt number `attempt` of the key succeeds for the workflow and
  // sends nothing, from now until `deliver`. It is called before the attempt is signed
  readonly withhold: (key: string, attempt: number) => Effect.Effect<void>
  // `WithholdBroadcast`: sends the withheld attempts of the key to the node, and withholds none of them any more
  readonly deliver: (key: string) => Effect.Effect<void>
  // The next `count` broadcasts of the session, which are not withheld, do what `refusal` says: `RefuseBroadcast`
  // for `Retryable` and `AnswerLost`, `RefuseBroadcastForGood` for `Final`, `WithholdBroadcast` for `Swallowed`
  readonly refuseBroadcasts: (count: number, refusal: Refusal) => Effect.Effect<void>
  // `ForeignTransaction`: a transaction of the account that is no attempt lands at the sequence of the first attempt
  // of the key, in a confirmed block. The story withholds the attempts of the key first, so the node holds no rival
  readonly useSequence: (key: string) => Effect.Effect<void>
  // the provider between the workflow and the node. Every method of it dies in a world without `ProviderFaults`
  readonly provider: Provider

  // Waits for `condition`, in the time of the world: the test clock on a simulated chain, real time on a node. It
  // dies naming `what` when the wait is too long
  readonly until: (what: string, condition: Effect.Effect<boolean>) => Effect.Effect<void>
}

export class World extends Context.Service<World, {
  readonly name: string
  readonly capabilities: ReadonlySet<Capability>
  // why the world lacks each capability that is not in `capabilities`
  readonly absent: Partial<Record<Capability, string>>
  readonly open: (options?: Options) => Effect.Effect<Session, never, Scope.Scope>
}>()("@effect-blockchain/workflow/test/stories/World") {}

// A world as the runner registers it. `live` runs its stories in real time. `disabled` is why it does not run here,
// such as a missing environment variable
export type Definition = Core.Definition<Capability, World>

// the session method of a capability the world lacks: no story reaches it, as a step checks the capability first
export const lacking = (capability: Capability): Effect.Effect<never> =>
  Effect.die(new Error(`the world lacks ${capability}`))
