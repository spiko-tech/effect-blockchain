// The part of a `World.Session` every chain shares: the real `TransactionWorkflow` over the `Submission` of a chain,
// on the memory engine and the memory sequencer, with hooks that record every event. Its `broadcast` passes through
// this module, which is where an attempt is withheld from the node and a broadcast is made to fail. Its sequencer
// passes through it as well, which is where an allocation is recorded. A world adds its node to it.
import type * as Submission from "@effect-blockchain/core/Submission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import { recordActivities } from "@effect-blockchain/workflow/test/utils/harness"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import type * as Schedule from "effect/Schedule"
import * as Tracer from "effect/Tracer"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import * as Provider from "./Provider.ts"
import type * as World from "./World.ts"

export interface Options<Payload, Prepared, A extends Submission.Attempt<Hash, unknown>, Hash, Reason, E, R> {
  // the tag of the workflow
  readonly name: string
  readonly submission: Submission.Submission<Payload, Prepared, A, Hash, Reason, E, R>
  readonly policy: Submission.Policy
  readonly pollInterval?: Duration.Input | undefined
  readonly retry?: Schedule.Schedule<unknown> | undefined
  readonly isFinal?: ((error: E, step: TransactionWorkflow.Step) => boolean) | undefined
  // The payload of a business key: every key sends the same kind of transaction, which succeeds, fails in its block
  // or fails at `prepare`. A world that lacks `FailInBlock` or `FailAtPrepare` is never asked for that one
  readonly payloadOf: (key: string, payload: World.Payload) => Payload
  readonly attemptOf: (attempt: A) => World.Attempt
  // the answer of the node that a broadcast error carries
  readonly answerOf: (error: E) => Exclude<World.Answer, "Accepted">
  // The errors an injected broadcast fails with: `retryable` for `RefuseBroadcast`, which `isFinal` must refuse, and
  // `final` for `RefuseBroadcastForGood`, which `isFinal` must accept at the `broadcast` step
  readonly refusals?: { readonly retryable?: E | undefined; readonly final?: E | undefined } | undefined
  // Runs in the `Signed` hook of each attempt of a key, before its broadcast: where a world changes the state of the
  // chain so that a signed transaction fails in its block
  readonly onSigned?: ((key: string, payload: World.Payload, attempt: A) => Effect.Effect<void>) | undefined
  // The services of the chain, and what the engine needs beside them: what the workflow runs on. In a world behind a
  // provider it is built on the endpoints of `Provider.Current`
  readonly layer: Layer.Layer<R>
  // The same services on the node itself, which `statusOf`, `broadcastAgain`, `nextSequence` and `deliver` run on:
  // `layer` by default, and the layer without the provider in a world that has one
  readonly direct?: Layer.Layer<R> | undefined
  // waits in the time of the world
  readonly until: (
    spans: () => number
  ) => (what: string, condition: Effect.Effect<boolean>) => Effect.Effect<void>
}

type Shared = Pick<
  World.Session,
  | "start"
  | "release"
  | "beforeNextAllocation"
  | "cancel"
  | "bump"
  | "outcome"
  | "executions"
  | "attempts"
  | "filler"
  | "events"
  | "activities"
  | "allocations"
  | "statusOf"
  | "broadcastAgain"
  | "nextSequence"
  | "withhold"
  | "deliver"
  | "refuseBroadcasts"
  | "until"
  | "provider"
>

export interface Executions<A> extends Shared {
  // the attempt of the chain behind a `World.Attempt`
  readonly raw: (attempt: World.Attempt) => A
  // whether the broadcasts of the attempt are kept from the node now
  readonly isWithheld: (attempt: World.Attempt) => boolean
}

// two outcomes of one key are the same when they print the same
const print = (value: unknown): string =>
  JSON.stringify(value, (_, each) => typeof each === "bigint" ? `${each}n` : each)

export const make = Effect.fnUntraced(function*<
  Payload,
  Prepared,
  A extends Submission.Attempt<Hash, unknown>,
  Hash,
  Reason,
  E,
  R
>(options: Options<Payload, Prepared, A, Hash, Reason, E, R>) {
  type ChainEvent = TransactionHooks.TransactionEvent<A, Hash, Reason, E>
  const { attemptOf, payloadOf } = options
  const scope = yield* Effect.scope
  const provider = yield* Provider.Current
  const activities = recordActivities()
  const until = options.until(activities.spans)

  // the order of what the session records: the hook events and the allocations share it
  let recorded = 0
  const events: Array<{ readonly event: ChainEvent; readonly order: number }> = []
  const record = (event: ChainEvent) => Effect.sync(() => void events.push({ event, order: recorded++ }))
  // what the sequencer did, by execution id
  const allocations: Array<World.Allocation & { readonly executionId: string }> = []
  // the execution id of each key a step named
  const ids = new Map<string, string>()
  // Every attempt signed, by key and hash, from the moment its `Signed` hook is entered: a held execution has one
  // before its event is recorded
  const raws = new Map<string, { readonly key: string; readonly filler: boolean; readonly attempt: A }>()
  // the executions whose `Signed` hook waits: `reached` is done when the hook is entered
  const holds = new Map<
    string,
    { readonly reached: Deferred.Deferred<void>; readonly released: Deferred.Deferred<void> }
  >()
  const payloads = new Map<string, World.Payload>()
  // what `beforeNextAllocation` was given, run once when the sequencer is next asked for a sequence
  const beforeAllocation: Array<Effect.Effect<void>> = []
  // the attempt numbers of each key whose broadcasts are kept from the node, and the attempts kept so far
  const withheld = new Map<string, Set<number>>()
  const kept = new Map<string, Map<string, A>>()
  const refusals: Array<World.Refusal> = []

  const signed = (key: string, filler: boolean) =>
    [...raws.values()].flatMap((each) => each.key === key && each.filler === filler ? [attemptOf(each.attempt)] : [])
  // the key of an attempt and its number among the attempts of the key, `undefined` for a filler
  const numberOf = (hash: string) => {
    const owner = [...raws.values()].find((each) => attemptOf(each.attempt).hash === hash)
    if (owner === undefined || owner.filler) return undefined
    return { key: owner.key, number: signed(owner.key, false).findIndex((each) => each.hash === hash) + 1 }
  }
  const isWithheld = (hash: string) => {
    const owner = numberOf(hash)
    return owner !== undefined && withheld.get(owner.key)?.has(owner.number) === true
  }

  // the submission of the chain, whose broadcasts the story can withhold or make fail
  const submission: typeof options.submission = {
    ...options.submission,
    broadcast: (attempt) =>
      Effect.suspend(() => {
        const { hash } = attemptOf(attempt)
        const owner = numberOf(hash)
        if (owner !== undefined && isWithheld(hash)) {
          kept.set(owner.key, (kept.get(owner.key) ?? new Map<string, A>()).set(hash, attempt))
          return Effect.void
        }
        const refusal = refusals.shift()
        if (refusal === undefined) return options.submission.broadcast(attempt)
        if (refusal === "Swallowed") return Effect.void
        const error = refusal === "Final" ? options.refusals?.final : options.refusals?.retryable
        if (error === undefined) return Effect.die(new Error(`the world gave no error for a ${refusal} refusal`))
        return refusal === "AnswerLost"
          ? Effect.andThen(options.submission.broadcast(attempt), Effect.fail(error))
          : Effect.fail(error)
      })
  }
  const transactions = TransactionWorkflow.make({
    name: options.name,
    submission,
    policy: options.policy,
    pollInterval: options.pollInterval,
    retry: options.retry,
    isFinal: options.isFinal
  })

  const hooks = TransactionHooks.layer((event) => {
    if (!transactions.isEvent(event)) return Effect.die("an event of another workflow")
    if (event._tag !== "Signed") return record(event)
    raws.set(`${event.key} ${attemptOf(event.signed).hash}`, {
      key: event.key,
      filler: event.filler,
      attempt: event.signed
    })
    const hold = !event.filler && event.attempt === 1 ? holds.get(event.key) : undefined
    const held = hold === undefined
      ? Effect.void
      : Effect.andThen(Deferred.succeed(hold.reached, undefined), Deferred.await(hold.released))
    const changed = event.filler || options.onSigned === undefined
      ? Effect.void
      : options.onSigned(event.key, payloads.get(event.key) ?? "Succeeds", event.signed)
    return Effect.andThen(Effect.andThen(held, changed), record(event))
  })
  // The memory sequencer. An end is recorded before the sequencer is asked and an allocation after it answered, so
  // that an allocation recorded after an end was given after it
  const sequencer = Layer.effect(
    Sequencer.Sequencer,
    Effect.map(Sequencer.Sequencer, (inner) =>
      Sequencer.Sequencer.of({
        ...inner,
        allocate: (allocation) =>
          Effect.suspend(() => Effect.all(beforeAllocation.splice(0), { discard: true })).pipe(
            Effect.andThen(inner.allocate(allocation)),
            Effect.tap((sequence) =>
              Effect.sync(() => {
                if (sequence === undefined) return
                allocations.push({ _tag: "Allocated", executionId: allocation.key, order: recorded++ })
              })
            )
          ),
        release: (allocation) =>
          Effect.suspend(() => {
            allocations.push({ _tag: "Released", executionId: allocation.key, order: recorded++ })
            return inner.release(allocation)
          }),
        abandon: (allocation) =>
          Effect.suspend(() => {
            const order = recorded++
            return Effect.tap(inner.abandon(allocation), (reclaimed) =>
              Effect.sync(() => {
                if (reclaimed) allocations.push({ _tag: "Abandoned", executionId: allocation.key, order })
              }))
          })
      }))
  ).pipe(Layer.provide(Sequencer.layerMemory))
  const context = yield* Layer.buildWithScope(
    transactions.layer.pipe(
      Layer.provideMerge(WorkflowEngine.layerMemory),
      Layer.provideMerge(Layer.mergeAll(sequencer, hooks, Layer.succeed(Tracer.Tracer, activities.tracer))),
      Layer.provideMerge(options.layer)
    ),
    scope
  )
  // what a step reads the node with
  const direct = options.direct === undefined ? context : yield* Layer.buildWithScope(options.direct, scope)

  type Outcome = TransactionWorkflow.Outcome<A, Hash, Reason, E>
  // the fibers of each key: one per start
  const fibers = new Map<string, Array<Fiber.Fiber<Outcome>>>()
  const fibersOf = (key: string) => {
    const started = fibers.get(key)
    if (started === undefined) throw new Error(`no execution was started for ${key}`)
    return started
  }
  const outcomeOf = (outcome: Outcome): World.Outcome => {
    if (outcome._tag === "Rejected") return { _tag: "Rejected" }
    const attempts = outcome.attempts.map(attemptOf)
    switch (outcome._tag) {
      case "Confirmed":
      case "Failed":
        return { _tag: outcome._tag, hash: String(outcome.hash), block: outcome.block, attempts }
      case "SequenceTaken":
        return {
          _tag: "SequenceTaken",
          block: outcome.block,
          ...(outcome.usedBy === undefined ? {} : { usedBy: String(outcome.usedBy) }),
          attempts
        }
      case "Cancelled":
      case "Abandoned": {
        const rest = {
          attempts,
          sequence: outcome.sequence,
          filler: outcome.filler === undefined ? undefined : attemptOf(outcome.filler)
        }
        if (outcome._tag === "Cancelled") return { _tag: "Cancelled", ...rest }
        const cause = outcome.cause._tag === "Expired"
          ? { _tag: "Expired" as const }
          : { _tag: "StepFailed" as const, step: outcome.cause.step }
        return { _tag: "Abandoned", cause, ...rest }
      }
    }
  }
  const eventOf = (event: ChainEvent, order: number): World.Event => ({
    _tag: event._tag,
    key: event.key,
    order,
    attempt: event.attempt,
    ...("hash" in event ? { hash: String(event.hash) } : {}),
    ...("replaced" in event ? { replaced: String(event.replaced) } : {}),
    ...("block" in event ? { block: event.block } : {}),
    ...("reason" in event ? { reason: event.reason } : {}),
    ...("sequence" in event ? { sequence: event.sequence } : {}),
    ...(event._tag === "Signed" ? { signed: attemptOf(event.signed), filler: event.filler } : {})
  })
  const raw = (attempt: World.Attempt) => {
    const found = [...raws.values()].find((each) => attemptOf(each.attempt).hash === attempt.hash)
    if (found === undefined) throw new Error(`${attempt.hash} is no attempt of this session`)
    return found.attempt
  }
  const idOf = Effect.fnUntraced(function*(key: string) {
    const id = ids.get(key) ?? (yield* Effect.provide(transactions.executionId(key), context))
    ids.set(key, id)
    return id
  })
  const activitiesOf = (key: string) => {
    const id = ids.get(key)
    return id === undefined ? [] : activities.of(id)
  }
  // Whether the execution of the key took its `cancel` signal into account: the signal won the race of an
  // observation or of the wait for a lease, or an activity read it between two steps
  const tookCancel = (key: string) => {
    const id = ids.get(key)
    return id !== undefined && activities.took(id, "cancel")
  }
  // the lane and the status of an attempt do not read the payload
  const anyPayload = payloadOf("", "Succeeds")
  const lane = submission.lane(anyPayload)

  return {
    raw,
    isWithheld: (attempt) => isWithheld(attempt.hash),
    until,
    start: (key, { holdBeforeBroadcast = false, payload = "Succeeds" } = {}) =>
      Effect.gen(function*() {
        yield* idOf(key)
        if (holdBeforeBroadcast) {
          holds.set(key, { reached: yield* Deferred.make<void>(), released: yield* Deferred.make<void>() })
        }
        // a second start of a key sends the payload of the first one: the execution it joins already has it
        payloads.set(key, payloads.get(key) ?? payload)
        const fiber = yield* transactions.workflow.execute({
          key,
          payload: payloadOf(key, payloads.get(key) ?? payload)
        })
          .pipe(Effect.provide(context), Effect.forkIn(scope))
        fibers.set(key, [...(fibers.get(key) ?? []), fiber])
        const hold = holds.get(key)
        if (hold !== undefined) {
          yield* until(`the Signed hook of ${key}`, Effect.map(Deferred.isDone(hold.reached), (done) => done))
        }
      }),
    beforeNextAllocation: (effect) => Effect.sync(() => void beforeAllocation.push(effect)),
    release: (key) =>
      Effect.suspend(() => {
        const hold = holds.get(key)
        if (hold === undefined) return Effect.die(`the execution of ${key} is not held`)
        return Effect.asVoid(Deferred.succeed(hold.released, undefined))
      }),
    cancel: (key) =>
      Effect.gen(function*() {
        yield* idOf(key)
        yield* TransactionWorkflow.cancel(transactions, { key }).pipe(Effect.provide(context))
        const started = fibers.get(key)
        const hold = holds.get(key)
        if (started === undefined || (hold !== undefined && !(yield* Deferred.isDone(hold.released)))) return
        yield* until(
          `the cancel of ${key} to be read`,
          Effect.sync(() => tookCancel(key) || started.every((fiber) => fiber.pollUnsafe() !== undefined))
        )
      }),
    bump: (key, attempt) =>
      Effect.andThen(
        idOf(key),
        TransactionWorkflow.bump(transactions, { key, attempt }).pipe(Effect.provide(context))
      ),
    outcome: (key) =>
      Effect.gen(function*() {
        const started = fibersOf(key)
        yield* until(
          `the end of the execution of ${key}`,
          Effect.sync(() => started.every((fiber) => fiber.pollUnsafe() !== undefined))
        )
        const [first, ...others] = (yield* Effect.forEach(started, (fiber) => Fiber.join(fiber))).map(outcomeOf)
        if (first === undefined) return yield* Effect.die(new Error(`no execution was started for ${key}`))
        const different = others.find((other) => print(other) !== print(first))
        if (different !== undefined) {
          return yield* Effect.die(
            new Error(`two starts of ${key} answered ${print(first)} and ${print(different)}`)
          )
        }
        return first
      }),
    // an execution the closing scope interrupted did not end
    executions: () =>
      [...fibers].map(([key, started]) => ({
        key,
        ended: started.every((fiber) => {
          const exit = fiber.pollUnsafe()
          return exit !== undefined && Exit.isSuccess(exit)
        })
      })),
    attempts: (key) => signed(key, false),
    filler: (key) => signed(key, true)[0],
    events: (key) => events.flatMap(({ event, order }) => event.key === key ? [eventOf(event, order)] : []),
    activities: { of: activitiesOf, names: activities.names, reused: activities.reused },
    allocations: (key) =>
      allocations.flatMap(({ executionId, ...allocation }) => executionId === ids.get(key) ? [allocation] : [])
        .sort((a, b) => a.order - b.order),
    statusOf: (attempt) =>
      Effect.suspend(() =>
        submission.observe({ payload: anyPayload, attempts: [raw(attempt)], sequence: attempt.sequence })
      ).pipe(
        Effect.map((observation) => observation._tag),
        Effect.orDie,
        Effect.provide(direct)
      ),
    // sent to the node itself: a story reads the answer of the node, not an injected one
    broadcastAgain: (attempt) =>
      Effect.suspend(() => options.submission.broadcast(raw(attempt))).pipe(
        Effect.match({ onSuccess: () => "Accepted" as const, onFailure: options.answerOf }),
        Effect.provide(direct)
      ),
    nextSequence: lane._tag === "None"
      ? Effect.succeed(undefined)
      : lane.floor.pipe(Effect.orDie, Effect.provide(direct)),
    withhold: (key, attempt) =>
      Effect.sync(() => void withheld.set(key, (withheld.get(key) ?? new Set<number>()).add(attempt))),
    deliver: (key) =>
      Effect.suspend(() => {
        const attempts = [...(kept.get(key) ?? new Map<string, A>()).values()]
        withheld.delete(key)
        kept.delete(key)
        return Effect.forEach(attempts, (attempt) => options.submission.broadcast(attempt), { discard: true })
      }).pipe(Effect.orDie, Effect.provide(direct)),
    provider: provider?.control ?? Provider.none,
    refuseBroadcasts: (count, refusal) =>
      Effect.sync(() => {
        for (let index = 0; index < count; index++) refusals.push(refusal)
      })
  } satisfies Executions<A>
})
