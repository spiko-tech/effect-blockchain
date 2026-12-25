// The world the exploration runs on: the simulated chain of one lane, with two accounts, the real `TransactionWorkflow`
// of `Executions.ts` over it, and the faults a sequence injects between the workflow and the node. A sequence has its
// own chain, engine, sequencer and test clock, and every method of its session returns once the executions sleep on
// that clock or are done, so that a sequence is the same each time it is played.
import * as Confirmations from "@effect-blockchain/core/Confirmations"
import * as Submission from "@effect-blockchain/core/Submission"
import * as SimulatedChain from "@effect-blockchain/core/test/utils/simulatedChain"
import { hashing } from "@effect-blockchain/workflow/test/utils/harness"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Scheduler from "effect/Scheduler"
import type * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import type * as Core from "../core/Story.ts"
import * as Executions from "../Executions.ts"
import * as SimulatedWorld from "../SimulatedWorld.ts"
import type * as World from "../World.ts"

export type Lane = Submission.Lane["_tag"]

// what a sequence starts from: the depth of a confirmed block and the policy of the workflow
export interface Config {
  // blocks under the head before a block is confirmed
  readonly confirmations: number
  // seconds
  readonly rebroadcastAfter: number
  readonly replaceAfter: number
  readonly feeMultiplier: number
  // the fee cap in percent of the market fee, `null` for none
  readonly feeCapPercent: number | null
  readonly maxAttempts: number
}

export const accounts = ["alice", "bob"] as const

// the business keys a sequence submits: three of one account, which share its lane, and one of another account
export const keys = ["alice/payment-1", "alice/payment-2", "alice/payment-3", "bob/payment-1"] as const

export const accountOf = (key: string): string => key.split("/")[0] ?? ""

// the key of the transaction that `rest` submits for an account once every execution ended
const probeOf = (account: string) => `${account}/next`

// what `prepare` answers and the lowest fee a block takes, until a sequence raises it
export const MARKET_FEE = BigInt(100)

// the blocks after the head that an attempt of a `Lease` or a `None` lane can enter
export const VALIDITY = 10

// the seconds `rest` gives the executions to end, with a block every second, and then gives the next transaction of
// each account
export const REST_SECONDS = 600

export interface AttemptState extends World.Attempt {
  // its number among the attempts of its key, 0 for a filler
  readonly number: number
  readonly status: World.Status
  // the block it is in, when it is in one
  readonly block: bigint | undefined
  // the node took it at least once: another node can hold it, and send it again
  readonly reached: boolean
  // a broadcast of it is kept from the node, and can still reach it
  readonly kept: boolean
  // the node holds it outside a block
  readonly pooled: boolean
}

export interface ExecutionState {
  readonly key: string
  readonly account: string
  readonly started: boolean
  readonly ended: boolean
  readonly outcome: World.Outcome | undefined
  readonly attempts: ReadonlyArray<AttemptState>
  readonly filler: AttemptState | undefined
  readonly events: ReadonlyArray<World.Event>
  readonly allocations: ReadonlyArray<World.Allocation>
  // the journal names of its activities, for the report of an execution that does not end
  readonly activities: ReadonlyArray<World.Activity>
}

export interface State {
  readonly lane: Lane
  readonly config: Config
  readonly head: bigint
  // the blocks above the last confirmed one: a reorganisation goes no deeper
  readonly unconfirmed: number
  // every key of `keys`, started or not, and the keys `rest` submitted
  readonly executions: ReadonlyArray<ExecutionState>
  // the journal names used twice in one run of a workflow body
  readonly reused: ReadonlyArray<string>
  // the executions the runner stopped in the middle of an activity and did not resume yet
  readonly stopped: number
  // `undefined` until `rest` ran. `seconds`: how long the executions took to end, or `REST_SECONDS`
  readonly rest: { readonly seconds: number; readonly probes: ReadonlyArray<string> } | undefined
}

export interface Session {
  readonly observe: Effect.Effect<State>
  readonly start: (key: string, payload?: World.Payload) => Effect.Effect<void>
  readonly cancel: (key: string) => Effect.Effect<void>
  readonly bump: (key: string, attempt: number) => Effect.Effect<void>
  // closes one block with what the node holds and can land
  readonly produceBlock: Effect.Effect<void>
  // lets the test clock pass, a second at a time
  readonly pass: (seconds: number) => Effect.Effect<void>
  // the node forgets what it holds of the key outside a block
  readonly dropFromPool: (key: string) => Effect.Effect<void>
  readonly setMinimumFee: (percent: number) => Effect.Effect<void>
  // The last `depth` blocks are replaced by as many empty ones, so the head and the last confirmed block stay where
  // they are. Their transactions return to the pool. With `forget`, the node forgets the ones of the executions
  readonly reorganise: (depth: number, forget: boolean) => Effect.Effect<void>
  // empty blocks, until no attempt signed so far for the key can enter one
  readonly passValidity: (key: string) => Effect.Effect<void>
  // every broadcast of the attempt number `attempt` of the key succeeds for the workflow and is kept from the node
  readonly withhold: (key: string, attempt: number) => Effect.Effect<void>
  // the kept broadcasts of the key reach the node, which may refuse them by now
  readonly deliver: (key: string) => Effect.Effect<void>
  // The next `count` broadcasts that are not withheld do what `refusal` says. A `Final` refusal is answered only for
  // a transaction the node never received: `isFinal` promises that no node took it
  readonly refuseBroadcasts: (count: number, refusal: World.Refusal) => Effect.Effect<void>
  // a transaction of the account that is no attempt lands at its next sequence, in a block of its own
  readonly useNextSequence: (account: string) => Effect.Effect<void>
  // another signer of the account sends a transaction at the sequence of the last attempt of the key, paying
  // `percent` of its fee: the node takes it or refuses it
  readonly outbid: (key: string, percent: number) => Effect.Effect<void>
  // another node sends the attempt again, which the node of the workflow took once: it takes it or refuses it
  readonly resurface: (key: string, attempt: number) => Effect.Effect<void>
  // The runner stops in the middle of the next `count` broadcast activities: the node answered, and the answer is in
  // no journal. The execution of each one stays stopped until `restart`, or until a signal wakes it
  readonly stopAtBroadcasts: (count: number) => Effect.Effect<void>
  // the runner resumes the executions it stopped from their journals, which run the stopped activity again
  readonly restart: Effect.Effect<void>
  // The faults stop: the minimum fee is the market fee again, the kept broadcasts reach the node, no broadcast is
  // refused and the runner resumes what it stopped. A block is then produced every second until every execution ended, while the caller fills the sequences
  // that an outcome reports as a `Gap`. The next transaction of each account is then submitted and given the same
  // time
  readonly rest: Effect.Effect<void>
}

export class ExplorationWorld extends Context.Service<ExplorationWorld, {
  readonly name: string
  readonly lane: Lane
  readonly capabilities: ReadonlySet<World.Capability>
  readonly absent: Partial<Record<World.Capability, string>>
  readonly open: (config: Config) => Effect.Effect<Session, never, Scope.Scope>
}>()("@effect-blockchain/workflow/test/stories/exploration/World") {}

export type Definition = Core.Definition<World.Capability, ExplorationWorld>

// How many tasks the fibers of a sequence gave to their scheduler. The fibers of the engine take no other way to run
// again: the chain and the engine are in memory, and the clock is the test clock
const Tasks = Context.Reference<{ count: number }>(
  "@effect-blockchain/workflow/test/stories/exploration/Tasks",
  { defaultValue: () => ({ count: 0 }) }
)

const counting = (parent: Scheduler.Scheduler, tasks: { count: number }): Scheduler.Scheduler => ({
  executionMode: parent.executionMode,
  shouldYield: (fiber) => parent.shouldYield(fiber),
  makeDispatcher: () => {
    const dispatcher = parent.makeDispatcher()
    return {
      scheduleTask: (task, priority) => {
        tasks.count += 1
        dispatcher.scheduleTask(task, priority)
      },
      flush: () => dispatcher.flush()
    }
  }
})

// Gives a sequence its own test clock, and counts the tasks of its fibers. `TestClock.layer` wraps the scheduler it
// finds (effect 4.2.0, `testing/TestClock.ts`, `TrackingScheduler`), and this one wraps that one
export const isolate = <A, R>(run: Effect.Effect<A, never, R>): Effect.Effect<A, never, R> =>
  Effect.gen(function*() {
    const tasks = { count: 0 }
    const scheduler = yield* Scheduler.Scheduler
    return yield* run.pipe(
      Effect.provideService(Tasks, tasks),
      Effect.provideService(Scheduler.Scheduler, counting(scheduler, tasks))
    )
  }).pipe(Effect.provide(Layer.fresh(TestClock.layer())))

// Waits until the fibers of the sequence all sleep on the test clock or are done: two turns of the event loop in a
// row gave no task to the scheduler. A fiber that a promise resumes, as the digest of an execution id does, runs in
// the microtasks of a turn, so it has run or given a task by the next one
const settle = Effect.flatMap(Tasks, (tasks) =>
  Effect.promise(async () => {
    let seen = -1
    for (let quiet = 0; quiet < 2;) {
      await new Promise((resolve) => setImmediate(resolve))
      if (tasks.count === seen) quiet += 1
      else {
        quiet = 0
        seen = tasks.count
      }
    }
  }))

const second = Effect.andThen(TestClock.adjust("1 second"), settle)

// What `Executions.ts` waits for with the clock of a story, as a `cancel` to be read, is not waited for here: an
// execution that is already ending, or that the runner stopped, reads no `cancel`, and a step of a sequence lets no
// time pass on its own. The executions have run as far as they can without the clock
const until = () => (_what: string, _condition: Effect.Effect<boolean>) => settle

const percentOf = (fee: bigint, percent: number) => fee * BigInt(Math.round(percent)) / BigInt(100)

const outcomes = { Succeeds: "Success", FailsInBlock: "FailsInBlock", FailsAtPrepare: "Reverts" } as const

const unavailable = new SimulatedChain.SimulatedChainError({ reason: "Unavailable" })

const open = (lane: Lane) =>
  Effect.fnUntraced(function*(config: Config) {
    const chain = yield* SimulatedChain.make({
      lane,
      confirmations: config.confirmations,
      validity: lane === "Counter" ? undefined : VALIDITY,
      minFee: MARKET_FEE
    })
    type Attempt = SimulatedChain.SimulatedAttempt
    // the hashes the node took at least once, and the ones it was sent, taken or not
    const reached = new Set<string>()
    const sent = new Set<string>()
    // the attempts whose broadcasts are kept from the node, as `<key> <number>`, and the broadcasts kept so far
    const withheld = new Set<string>()
    const kept = new Map<string, { readonly key: string; readonly attempt: Attempt }>()
    const refusals: Array<World.Refusal> = []
    // how many broadcast activities the runner still stops in, and how to resume each execution it stopped
    let stops = 0
    const stopped: Array<Effect.Effect<void>> = []
    let rivals = 0
    let rest: State["rest"]
    const ended = new Map<string, World.Outcome>()

    const send = (attempt: Attempt) =>
      Effect.suspend(() => {
        sent.add(attempt.hash)
        return Effect.tap(chain.submission.broadcast(attempt), () => Effect.sync(() => void reached.add(attempt.hash)))
      })

    // the key and the number of an attempt, `undefined` for a filler: its `Signed` hook was entered before any broadcast
    const ownerOf = (hash: string) => {
      for (const key of executions.executions().map((each) => each.key)) {
        const index = executions.attempts(key).findIndex((attempt) => attempt.hash === hash)
        if (index >= 0) return { key, number: index + 1 }
      }
      return undefined
    }

    const executions: Executions.Executions<Attempt> = yield* Executions.make({
      name: "Simulated",
      submission: {
        ...chain.submission,
        // where a broadcast is kept from the node, lost or refused
        broadcast: (attempt) =>
          Effect.suspend(() => {
            const owner = ownerOf(attempt.hash)
            if (owner !== undefined && withheld.has(`${owner.key} ${owner.number}`)) {
              kept.set(attempt.hash, { key: owner.key, attempt })
              return Effect.void
            }
            const refusal = refusals.shift()
            switch (refusal) {
              case undefined:
                return send(attempt)
              case "Swallowed":
                return Effect.void
              case "Retryable":
                return Effect.fail(unavailable)
              case "AnswerLost":
                return Effect.andThen(send(attempt), Effect.fail(unavailable))
              case "Final":
                return sent.has(attempt.hash)
                  ? send(attempt)
                  : Effect.fail(new SimulatedChain.SimulatedChainError({ reason: "SimulationFailed" }))
            }
          }).pipe(
            Effect.exit,
            // Where the runner stops: the activity suspends its run as a durable sleep does, so the memory engine
            // keeps no result for it and runs it again when the execution is resumed (effect 4.2.0,
            // `workflow/WorkflowEngine.ts`, `activityExecute`)
            Effect.flatMap((exit) =>
              Effect.contextWith((context: Context.Context<never>) => {
                const instance = Context.getOption(context, WorkflowEngine.WorkflowInstance)
                const engine = Context.getOption(context, WorkflowEngine.WorkflowEngine)
                if (stops === 0 || instance._tag === "None" || engine._tag === "None") return exit
                stops -= 1
                stopped.push(engine.value.resume(instance.value.workflow, instance.value.executionId))
                return Workflow.suspend(instance.value)
              })
            )
          )
      },
      policy: yield* Effect.orDie(Submission.makePolicy({
        rebroadcastAfter: `${config.rebroadcastAfter} seconds`,
        replaceAfter: `${config.replaceAfter} seconds`,
        feeMultiplier: config.feeMultiplier,
        maxAttempts: config.maxAttempts,
        feeCap: config.feeCapPercent === null ? undefined : percentOf(MARKET_FEE, config.feeCapPercent)
      })),
      // as the worlds of `SimulatedWorld.ts`: `SimulationFailed` is the final error of a broadcast
      isFinal: (error, step) => step === "prepare" || (step === "broadcast" && error.reason === "SimulationFailed"),
      payloadOf: (key, payload): SimulatedChain.SimulatedPayload => ({
        sender: accountOf(key),
        id: key,
        outcome: outcomes[payload]
      }),
      attemptOf: ({ fee, hash, sequence }) => ({ hash, sequence, fee }),
      answerOf: ({ reason }) =>
        reason === "ReplacementUnderpriced" ? reason : reason === "InvalidNonce" ? "InvalidSequence" : "Refused",
      layer: hashing,
      until
    })

    const payloadOf = (key: string): SimulatedChain.SimulatedPayload => ({
      sender: accountOf(key),
      id: key,
      outcome: "Success"
    })
    // the status of one attempt alone and its block, read for its own account
    const statusOf = (key: string, attempt: World.Attempt) =>
      Effect.map(
        Effect.orDie(chain.submission.observe({
          payload: payloadOf(key),
          attempts: [executions.raw(attempt)],
          sequence: attempt.sequence
        })),
        (observation): { readonly status: World.Status; readonly block: bigint | undefined } => ({
          status: observation._tag,
          block: "block" in observation ? observation.block : undefined
        })
      )
    const last = (key: string) => {
      const attempts = executions.attempts(key)
      return attempts[attempts.length - 1]
    }
    const running = (key: string) => executions.executions().find((each) => each.key === key)
    const allEnded = () => executions.executions().every((each) => each.ended)

    const observe = Effect.gen(function*() {
      const head = yield* chain.head
      const pool = new Set(yield* chain.mempool)
      const attemptOf = Effect.fnUntraced(function*(key: string, attempt: World.Attempt, number: number) {
        return {
          ...attempt,
          number,
          ...(yield* statusOf(key, attempt)),
          reached: reached.has(attempt.hash),
          kept: kept.has(attempt.hash),
          pooled: pool.has(attempt.hash)
        } satisfies AttemptState
      })
      const states: Array<ExecutionState> = []
      for (const key of [...keys, ...(rest?.probes ?? [])]) {
        const execution = running(key)
        const filler = executions.filler(key)
        const outcome = execution?.ended === true ? yield* outcomeOf(key) : undefined
        states.push({
          key,
          account: accountOf(key),
          started: execution !== undefined,
          ended: execution?.ended === true,
          outcome,
          attempts: yield* Effect.forEach(
            executions.attempts(key),
            (attempt, index) => attemptOf(key, attempt, index + 1)
          ),
          filler: filler === undefined ? undefined : yield* attemptOf(key, filler, 0),
          events: executions.events(key),
          allocations: executions.allocations(key),
          activities: executions.activities.of(key)
        })
      }
      return {
        lane,
        config,
        head,
        unconfirmed: Number(head - Confirmations.lastConfirmedBlock(head, config.confirmations)),
        executions: states,
        reused: executions.activities.reused(),
        stopped: stopped.length,
        rest
      } satisfies State
    })

    const outcomeOf = Effect.fnUntraced(function*(key: string) {
      const outcome = ended.get(key) ?? (yield* executions.outcome(key))
      ended.set(key, outcome)
      return outcome
    })
    // The caller fills the sequences that an outcome reports as a `Gap`, and no other: a transaction of another
    // signer is sent at the sequence of the attempts or of the filler of that outcome. The same one is sent again
    // each time, and the node refuses it once the sequence is used
    const fillGaps = Effect.fnUntraced(function*() {
      for (const { key } of executions.executions().filter((each) => each.ended)) {
        const outcome = yield* outcomeOf(key)
        if (!("sequence" in outcome) || outcome.sequence !== "Gap") continue
        const sequence = outcome.attempts[0]?.sequence ?? outcome.filler?.sequence
        if (sequence === undefined) continue
        const filling = yield* Effect.orDie(chain.submission.sign({
          payload: { sender: accountOf(key), id: `gap of ${key}`, outcome: "Success" },
          prepared: { fee: MARKET_FEE },
          sequence,
          previous: []
        }))
        yield* Effect.ignore(chain.submission.broadcast(filling))
      }
    })
    // a block every second, until `done` or the end of the time of `rest`
    const blocksUntil = Effect.fnUntraced(function*(done: () => boolean) {
      yield* settle
      let seconds = 0
      while (seconds < REST_SECONDS && !done()) {
        yield* fillGaps()
        yield* chain.mine()
        yield* second
        seconds += 1
      }
      return seconds
    })

    const restart = Effect.suspend(() => Effect.forEach(stopped.splice(0), (resume) => resume, { discard: true }))

    return {
      observe,
      stopAtBroadcasts: (count) => Effect.sync(() => void (stops += count)),
      restart: Effect.andThen(restart, settle),
      start: (key, payload) => Effect.andThen(executions.start(key, { payload }), settle),
      cancel: (key) => Effect.andThen(executions.cancel(key), settle),
      bump: (key, attempt) => Effect.andThen(executions.bump(key, attempt), settle),
      produceBlock: Effect.andThen(chain.mine(), settle),
      pass: (seconds) => Effect.andThen(settle, Effect.repeat(second, { times: seconds - 1 })),
      dropFromPool: Effect.fnUntraced(function*(key) {
        const filler = executions.filler(key)
        const all = [...executions.attempts(key), ...(filler === undefined ? [] : [filler])]
        yield* Effect.forEach(all, ({ hash }) => chain.drop(hash), { discard: true })
      }),
      setMinimumFee: (percent) => chain.setMinFee(percentOf(MARKET_FEE, percent)),
      reorganise: Effect.fnUntraced(function*(depth, forget) {
        const first = (yield* chain.head) - BigInt(depth)
        // the transactions of the executions in the blocks that leave the chain
        const removed: Array<string> = []
        for (const { key } of executions.executions()) {
          const filler = executions.filler(key)
          for (const attempt of [...executions.attempts(key), ...(filler === undefined ? [] : [filler])]) {
            const observation = yield* Effect.orDie(chain.submission.observe({
              payload: payloadOf(key),
              attempts: [executions.raw(attempt)],
              sequence: attempt.sequence
            }))
            if (observation._tag === "Included" && observation.block > first) removed.push(attempt.hash)
          }
        }
        yield* chain.reorganise(depth)
        // The node forgets the transactions of the executions only. The signer of any other transaction sends it
        // again: a sequence it would leave unused holds every later one of a `Counter` lane back, for good
        if (forget) yield* Effect.forEach(removed, (hash) => chain.drop(hash), { discard: true })
        yield* Effect.repeat(chain.mine({ only: [] }), { times: depth - 1 })
        yield* settle
      }),
      passValidity: Effect.fnUntraced(function*(key) {
        const bounds = executions.attempts(key).flatMap((attempt) => executions.raw(attempt).validUntil ?? [])
        const end = bounds.reduce((highest, bound) => bound > highest ? bound : highest, BigInt(0)) +
          BigInt(config.confirmations)
        while ((yield* chain.head) < end) yield* chain.mine({ only: [] })
        yield* settle
      }),
      withhold: (key, attempt) => Effect.sync(() => void withheld.add(`${key} ${attempt}`)),
      deliver: Effect.fnUntraced(function*(key) {
        for (const entry of withheld) if (entry.startsWith(`${key} `)) withheld.delete(entry)
        for (const [hash, entry] of kept) {
          if (entry.key !== key) continue
          kept.delete(hash)
          yield* Effect.ignore(send(entry.attempt))
        }
        yield* settle
      }),
      refuseBroadcasts: (count, refusal) =>
        Effect.sync(() => {
          for (let index = 0; index < count; index++) refusals.push(refusal)
        }),
      useNextSequence: (account) => Effect.andThen(chain.mineForeign(account), settle),
      outbid: Effect.fnUntraced(function*(key, percent) {
        const attempt = last(key)
        if (attempt === undefined) return yield* Effect.die(new Error(`no attempt was signed for ${key}`))
        rivals += 1
        const rival = yield* Effect.orDie(chain.submission.sign({
          payload: { sender: accountOf(key), id: `rival-${rivals}`, outcome: "Success" },
          prepared: { fee: percentOf(attempt.fee, percent) },
          sequence: attempt.sequence,
          previous: []
        }))
        yield* Effect.ignore(chain.submission.broadcast(rival))
        yield* settle
      }),
      resurface: Effect.fnUntraced(function*(key, number) {
        const attempt = executions.attempts(key)[number - 1]
        if (attempt === undefined) return yield* Effect.die(new Error(`${key} has no attempt ${number}`))
        yield* Effect.ignore(send(executions.raw(attempt)))
        yield* settle
      }),
      rest: Effect.gen(function*() {
        refusals.length = 0
        withheld.clear()
        stops = 0
        yield* restart
        yield* chain.setMinFee(MARKET_FEE)
        for (const [hash, entry] of kept) {
          kept.delete(hash)
          yield* Effect.ignore(send(entry.attempt))
        }
        const seconds = yield* blocksUntil(allEnded)
        const probes: Array<string> = []
        if (allEnded()) {
          // what another signer left in the pool lands first: the next transaction of the account meets no rival
          yield* chain.mine()
          yield* second
          for (const account of accounts) {
            probes.push(probeOf(account))
            yield* executions.start(probeOf(account))
          }
          yield* blocksUntil(allEnded)
        }
        rest = { seconds, probes }
      })
    } satisfies Session
  })

const definitionOf = (lane: Lane): Definition => {
  const { absent, capabilities, name } = SimulatedWorld.definitionOf(lane)
  return {
    name,
    capabilities,
    absent,
    live: true,
    layer: Layer.succeed(ExplorationWorld, ExplorationWorld.of({ name, lane, capabilities, absent, open: open(lane) }))
  }
}

// One world per lane, with the capabilities the simulated chain declares in `SimulatedWorld.ts`. `live`: the runner
// gives no test clock, as each sequence has its own
export const definitions: ReadonlyArray<Definition> = [
  definitionOf("Counter"),
  definitionOf("Lease"),
  definitionOf("None")
]
