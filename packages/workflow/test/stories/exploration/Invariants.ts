// What holds of the transaction workflow whatever the chain, its node, the network and the operator do: each
// invariant is one sentence of `docs/concepts.md`, checked on the state the exploration observes after every step.
import type * as Explore from "../core/Explore.ts"
import type * as World from "../World.ts"
import * as Exploration from "./World.ts"

type Invariant = Explore.Invariant<Exploration.State>

const inBlock = (attempt: Exploration.AttemptState) =>
  attempt.status === "Included" || attempt.status === "Confirmed" || attempt.status === "Failed"

// The transaction is in no block and can still enter one. The chain rules it out once its sequence is used in a
// confirmed block or its validity is passed at one. A transaction the node never took, and that no kept broadcast
// carries, can reach no block
export const canStillLand = (attempt: Exploration.AttemptState) =>
  !inBlock(attempt) && attempt.status !== "SequenceTaken" && attempt.status !== "Expired" &&
  (attempt.reached || attempt.kept)

const nameOf = (attempt: Exploration.AttemptState) =>
  `${attempt.number === 0 ? "the filler" : `attempt ${attempt.number}`} (${attempt.hash}, ${attempt.status})`

const transactionsOf = (execution: Exploration.ExecutionState) => [
  ...execution.attempts,
  ...(execution.filler === undefined ? [] : [execution.filler])
]

// what the hooks were told and what the engine ran for an execution, for the report of one that does not end
const traceOf = (execution: Exploration.ExecutionState) =>
  `hooks: ${execution.events.map((event) => event._tag).join(", ") || "none"}; activities: ${
    execution.activities.map((activity) => `${activity.name}${activity.ended ? "" : " (running)"}`).slice(-6).join(", ")
  }`

const perExecution = (
  check: (execution: Exploration.ExecutionState, state: Exploration.State) => ReadonlyArray<string>
) =>
(state: Exploration.State) => state.executions.flatMap((execution) => check(execution, state))

export const ends: Invariant = {
  sentence: `every execution ends within ${Exploration.REST_SECONDS} seconds once the faults stop, a block is ` +
    "produced every second and the caller fills the sequences an outcome reports as a `Gap`",
  holds: "atTheEnd",
  check: perExecution((execution, state) =>
    execution.started && !execution.ended
      ? [
        `the execution of ${execution.key} is still running ${state.rest?.seconds ?? 0} seconds and blocks later (${
          traceOf(execution)
        })`
      ]
      : []
  )
}

export const oneTransactionOnTheChain: Invariant = {
  sentence: "at most one transaction of a business key is in a block of the chain, whatever its replacements",
  check: perExecution((execution) => {
    const landed = transactionsOf(execution).filter(inBlock)
    return landed.length > 1 ? [`${execution.key} has ${landed.map(nameOf).join(" and ")} in a block`] : []
  })
}

export const outcomeMatchesTheChain: Invariant = {
  sentence: "the outcome of an execution matches the chain: `Confirmed` and `Failed` name the attempt that is in a " +
    "confirmed block and that block, and no other outcome is given while a transaction of the execution is in a block or can " +
    "still enter one, but the filler of a `Filled` sequence",
  check: perExecution((execution) => {
    const { key, outcome } = execution
    if (outcome === undefined) return []
    if (outcome._tag === "Confirmed" || outcome._tag === "Failed") {
      const landed = execution.attempts.find((attempt) => attempt.hash === outcome.hash)
      return landed?.status === outcome._tag && landed.block === outcome.block
        ? []
        : [
          `${key} ended ${outcome._tag} with ${outcome.hash} in block ${outcome.block}, which is ${
            landed === undefined ? "none of its attempts" : `${landed.status} in block ${landed.block}`
          }`
        ]
    }
    const filled = "sequence" in outcome && outcome.sequence === "Filled"
    return [
      ...transactionsOf(execution).flatMap((attempt) => {
        if (filled && attempt.number === 0) return []
        if (inBlock(attempt)) return [`${key} ended ${outcome._tag} while ${nameOf(attempt)} is in a block`]
        return canStillLand(attempt) ? [`${key} ended ${outcome._tag} while ${nameOf(attempt)} can still land`] : []
      }),
      ...(filled && execution.filler?.status !== "Confirmed"
        ? [
          `${key} ended ${outcome._tag} with its sequence Filled, and its filler is ${
            execution.filler?.status ?? "not signed"
          }`
        ]
        : [])
    ]
  })
}

const endOf = (execution: Exploration.ExecutionState) =>
  execution.allocations.find((allocation) => allocation._tag !== "Allocated")

export const allocationEndsOnce: Invariant = {
  sentence: "the sequence or the lease of an execution is given back or released once, and never while a " +
    "transaction of the execution can still land",
  check: perExecution((execution, state) => {
    if (state.lane === "None") return []
    const { key } = execution
    const allocated = execution.allocations.filter((allocation) => allocation._tag === "Allocated")
    const ended = execution.allocations.filter((allocation) => allocation._tag !== "Allocated")
    return [
      ...(ended.length > 1 ? [`the allocation of ${key} ended ${ended.length} times`] : []),
      ...(execution.ended && (allocated.length > 0 || execution.attempts.length > 0) && ended.length === 0
        ? [`${key} ended and its allocation is still held`]
        : []),
      ...(ended.length > 0
        ? transactionsOf(execution).flatMap((attempt) =>
          // a block that is not confirmed can leave the chain, and give its transaction back to the pool
          canStillLand(attempt) || attempt.status === "Included"
            ? [`the allocation of ${key} ended while ${nameOf(attempt)} can still land`]
            : []
        )
        : [])
    ]
  })
}

export const noSequenceHeldTwice: Invariant = {
  sentence: "no sequence of an account is held by two executions at once, and a sequence is given to a second " +
    "execution only once the first one gave it back unused",
  check: (state) => {
    if (state.lane === "None") return []
    const holders = state.executions.flatMap((execution) => {
      const sequence = execution.attempts[0]?.sequence
      const given = execution.allocations.find((allocation) => allocation._tag === "Allocated")
      return sequence === undefined || given === undefined
        ? []
        : [{ execution, sequence, given, end: endOf(execution) }]
    })
    return holders.flatMap((first) =>
      holders.flatMap((second) => {
        if (
          first.execution.account !== second.execution.account || first.sequence !== second.sequence ||
          first.given.order >= second.given.order
        ) return []
        const pair = `${first.execution.key} and ${second.execution.key}`
        if (first.end === undefined || first.end.order > second.given.order) {
          return [`${pair} hold sequence ${first.sequence} of ${first.execution.account} at once`]
        }
        return first.end._tag === "Abandoned"
          ? []
          : [`${pair} both used sequence ${first.sequence}, which ${first.execution.key} did not give back`]
      })
    )
  }
}

export const noGap: Invariant = {
  sentence: "once every execution ended, the next transaction of each account lands: no sequence is left unused " +
    "behind a used one, but the ones an outcome reports as a `Gap`",
  holds: "atTheEnd",
  check: (state) =>
    (state.rest?.probes ?? []).flatMap((key) => {
      const probe = state.executions.find((execution) => execution.key === key)
      return probe?.outcome?._tag === "Confirmed"
        ? []
        : [
          `${key}, submitted once every execution ended, ${
            probe?.outcome === undefined ? "does not end" : `ended ${probe.outcome._tag}`
          } (${probe === undefined ? "not started" : traceOf(probe)})`
        ]
    })
}

// the events of one execution, read against the state machine of `TransactionHooks.TransactionEvent`
const hookProblems = (execution: Exploration.ExecutionState, lane: Exploration.Lane): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const { key } = execution
  const fail = (event: World.Event, problem: string) => void problems.push(`${key}: ${event._tag} ${problem}`)
  // the transactions signed so far, by hash: `number` is 0 for the filler
  const signed = new Map<string, { readonly number: number; announced: boolean; readonly afterExpiry: boolean }>()
  const hashes: Array<string> = []
  let prepared = false
  let attempts = 0
  let filler = false
  let included: { readonly hash: string | undefined; readonly block: bigint | undefined } | undefined
  let stuck = false
  let expired = false
  let final: World.Event | undefined

  execution.events.forEach((event, index) => {
    if (final !== undefined) return fail(event, `was emitted after the final event ${final._tag}`)
    if (event._tag === "Prepared") {
      if (index > 0) fail(event, "is not the first event")
      prepared = true
      return
    }
    if (event._tag === "Rejected") {
      if (index > 0) fail(event, "follows another event")
      final = event
      return
    }
    // a cancel read while `prepare` is retried ends the execution before `Prepared`
    if (!prepared && !(event._tag === "Cancelled" && index === 0)) fail(event, "was emitted before Prepared")
    const hash = event._tag === "Signed" ? event.signed?.hash : event.hash
    const known = hash === undefined ? undefined : signed.get(hash)
    if (event._tag === "Signed") {
      if (hash === undefined || signed.has(hash)) return fail(event, "names a transaction that is already signed")
      if (filler) fail(event, "follows the filler: nothing is signed once the sequence is being filled")
      if (event.filler === true) {
        filler = true
        if (lane !== "Counter") fail(event, "names a filler, and only a Counter lane has one")
        signed.set(hash, { number: 0, announced: false, afterExpiry: false })
      } else {
        attempts += 1
        if (stuck && !expired) fail(event, "names a replacement, signed after Stuck")
        signed.set(hash, { number: attempts, announced: false, afterExpiry: expired })
        hashes.push(hash)
        expired = false
      }
    }
    if (event.attempt !== attempts) {
      fail(event, `carries attempt ${event.attempt} when ${attempts} attempts are signed`)
    }
    switch (event._tag) {
      case "Broadcast":
      case "Replaced": {
        if (known === undefined || known.number === 0) return fail(event, "names no attempt signed before it")
        if (known.announced) fail(event, "announces an attempt a second time")
        known.announced = true
        // an attempt signed after an expiry replaces none: the ones before it can no longer land
        const replaces = known.number > 1 && !known.afterExpiry
        if (event._tag === "Broadcast" && replaces) fail(event, "announces a replacement")
        if (event._tag === "Replaced" && !replaces) fail(event, "announces an attempt that replaces none")
        if (event._tag === "Replaced" && event.replaced !== hashes[known.number - 2]) {
          fail(event, "does not name the attempt signed before the replacement")
        }
        return
      }
      case "Included":
        if (known === undefined) fail(event, "names no transaction signed before it")
        if (included !== undefined) fail(event, "follows an Included without a Reorganized")
        included = { hash, block: event.block }
        return
      case "Reorganized":
        if (included?.hash !== hash) fail(event, "names a transaction that was not included")
        included = undefined
        return
      case "Expired":
        if (lane === "Counter") fail(event, "was emitted on a Counter lane, whose attempts do not expire")
        if (attempts === 0) fail(event, "was emitted before any attempt")
        if (included !== undefined) fail(event, "follows an Included without a Reorganized")
        expired = true
        return
      case "Stuck":
        if (stuck) fail(event, "was emitted twice")
        stuck = true
        return
      case "Confirmed":
      case "Failed":
        if (known === undefined || known.number === 0) fail(event, "names no attempt signed before it")
        if (included !== undefined && (included.hash !== hash || included.block !== event.block)) {
          fail(event, "follows the Included of another transaction or block without a Reorganized")
        }
        final = event
        return
      case "SequenceTaken":
      case "Cancelled":
      case "Abandoned":
        // the filler of a `Filled` sequence stays in its block
        if (included !== undefined && !(event.sequence === "Filled" && signed.get(included.hash ?? "")?.number === 0)) {
          fail(event, "follows an Included without a Reorganized")
        }
        final = event
    }
  })

  const { outcome } = execution
  if (outcome !== undefined) {
    if (final === undefined) problems.push(`${key}: ended ${outcome._tag} and the hooks were told no final event`)
    else if (
      final._tag !== outcome._tag || ("hash" in outcome && outcome.hash !== final.hash) ||
      ("sequence" in outcome && outcome.sequence !== final.sequence)
    ) problems.push(`${key}: ended ${outcome._tag} and the final event is ${final._tag}`)
  }
  return problems
}

export const hooksInOrder: Invariant = {
  sentence: "the hooks of an execution are told its events in the order a submission emits them, each carrying " +
    "the number of attempts signed so far, with one final event that mirrors the outcome and nothing after it",
  check: (state) => state.executions.flatMap((execution) => hookProblems(execution, state.lane))
}

// `Submission.bumpFee`: the fee times the multiplier, to the hundredth and rounded up, and at least one more
const bumped = (fee: bigint, multiplier: number) => {
  const raised = (fee * BigInt(Math.round(multiplier * 100)) + BigInt(99)) / BigInt(100)
  return raised > fee + BigInt(1) ? raised : fee + BigInt(1)
}

export const replacementsPayMore: Invariant = {
  sentence: "a replacement, and a filler that replaces an attempt, pays at least the fee of the attempt before it " +
    "times `feeMultiplier`, and never more than `feeCap`",
  check: perExecution((execution, state) => {
    const { feeCapPercent, feeMultiplier } = state.config
    const cap = feeCapPercent === null ? undefined : Exploration.MARKET_FEE * BigInt(feeCapPercent) / BigInt(100)
    // the attempts signed after an expiry replace none, and pay the fee of `prepare`
    const afterExpiry = new Set<string>()
    let expired = false
    for (const event of execution.events) {
      if (event._tag === "Expired") expired = true
      if (event._tag !== "Signed" || event.filler === true) continue
      if (expired && event.signed !== undefined) afterExpiry.add(event.signed.hash)
      expired = false
    }
    const replacements = [
      ...execution.attempts.flatMap((attempt, index) => {
        const previous = execution.attempts[index - 1]
        return previous === undefined || afterExpiry.has(attempt.hash) ? [] : [{ attempt, previous }]
      }),
      ...execution.attempts.slice(-1).flatMap((previous) =>
        execution.filler === undefined ? [] : [{ attempt: execution.filler, previous }]
      )
    ]
    return replacements.flatMap(({ attempt, previous }) => [
      ...(attempt.fee < bumped(previous.fee, feeMultiplier)
        ? [
          `${execution.key}: ${nameOf(attempt)} pays ${attempt.fee}, under ${
            bumped(previous.fee, feeMultiplier)
          }, which is ${previous.fee} times ${feeMultiplier}`
        ]
        : []),
      ...(cap !== undefined && attempt.fee > cap
        ? [`${execution.key}: ${nameOf(attempt)} pays ${attempt.fee}, above the cap of ${cap}`]
        : [])
    ])
  })
}

export const noActivityNameUsedTwice: Invariant = {
  sentence: "an execution uses each activity name for one step",
  check: (state) => state.reused.map((name) => `the activity name ${name} was used twice in one run`)
}

export const invariants: ReadonlyArray<Invariant> = [
  oneTransactionOnTheChain,
  outcomeMatchesTheChain,
  allocationEndsOnce,
  noSequenceHeldTwice,
  hooksInOrder,
  replacementsPayMore,
  noActivityNameUsedTwice,
  ends,
  noGap
]
