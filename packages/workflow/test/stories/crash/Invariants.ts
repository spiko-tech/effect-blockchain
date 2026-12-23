// What must hold once every execution of a session ended, whatever happened to its runners. Each line answered is
// one promise that broke. The stories check them at their end, and the randomized run after its last kill.
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as World from "./World.ts"

const twice = <A>(
  values: ReadonlyArray<A>
): ReadonlyArray<A> => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))]

export const check = Effect.fnUntraced(function*(
  session: World.Session,
  world: { readonly capabilities: ReadonlySet<World.Capability> }
) {
  const problems: Array<string> = []
  const keys = session.keys()
  const allocations = yield* session.allocations
  const signed = new Map<string, ReadonlyArray<World.Signed>>()
  // the keys whose execution gave its sequence back: `abandon` answered that no transaction can use it any more
  const gaveBack = new Set<string>()

  for (const key of keys) {
    const account = World.accountOf(key)
    const ended = yield* session.outcome(key)
    if (Option.isNone(ended)) {
      problems.push(`the execution of ${key} did not end`)
      continue
    }
    const outcome = ended.value
    const events = yield* session.events(key)
    const deliveries = yield* session.deliveries(key)
    const attempts = yield* session.signed(key)
    signed.set(key, attempts)

    // the hooks: one final event, which is the last one and tells the outcome
    const finals = events.filter((event) => TransactionHooks.isFinal({ _tag: event.tag }))
    const [final] = finals
    if (finals.length !== 1 || final === undefined) {
      problems.push(`${key} has ${finals.length} final events: ${finals.map((event) => event.tag).join(", ")}`)
    } else {
      if (final.tag !== outcome._tag) problems.push(`the final event of ${key} is ${final.tag}, not ${outcome._tag}`)
      if (outcome.hash !== undefined && final.hash !== outcome.hash) {
        problems.push(`the final event of ${key} names ${final.hash}, and its outcome ${outcome.hash}`)
      }
      if (events[events.length - 1] !== final) problems.push(`an event of ${key} follows its final event`)
    }
    // a transactional hook wrote once per event, and each event was delivered at least once, the same each time
    for (const idempotencyKey of twice(events.map((event) => event.idempotencyKey))) {
      problems.push(`the event ${idempotencyKey} of ${key} committed twice`)
    }
    for (const event of events) {
      const delivered = deliveries.filter((each) => each.idempotencyKey === event.idempotencyKey)
      if (delivered.length === 0) problems.push(`the ${event.tag} event of ${key} committed without a delivery`)
      if (delivered.some((each) => each.body !== event.body)) {
        problems.push(`the ${event.tag} event of ${key} was delivered with two contents`)
      }
    }
    for (const delivery of deliveries) {
      if (!events.some((event) => event.idempotencyKey === delivery.idempotencyKey)) {
        problems.push(`the ${delivery.tag} event of ${key} was delivered and never committed`)
      }
    }

    // the chain: one transaction of the key when it landed, none otherwise, and the stored hash is that one
    const landed = (yield* session.landed(account)).filter((each) => each.key === key)
    const expected = outcome._tag === "Confirmed" || outcome._tag === "Failed" ? 1 : 0
    if (landed.length !== expected) {
      problems.push(
        `${landed.length} transactions of ${key} are on the chain, for the outcome ${outcome._tag}: ${
          landed.map((each) => each.hash).join(", ")
        }`
      )
    }
    if (expected === 1 && landed[0] !== undefined && landed[0].hash !== outcome.hash) {
      problems.push(`the outcome of ${key} names ${outcome.hash}, and the chain holds ${landed[0].hash}`)
    }
    const hashes = attempts.filter((attempt) => !attempt.filler).map((attempt) => attempt.hash)
    if (outcome.attempts.map((attempt) => attempt.hash).join() !== hashes.join()) {
      problems.push(`the outcome of ${key} holds other attempts than its Signed events`)
    }
    for (const each of landed) {
      if (!hashes.includes(each.hash)) problems.push(`${each.hash} of ${key} is on the chain and no hook was told`)
    }
    if (outcome.sequence === "Released") gaveBack.add(key)
    if (outcome.sequence === "Gap") problems.push(`the sequence of ${key} is left as a gap`)
    if (outcome.sequence === "Filled") {
      const all = yield* session.landed(account)
      if (outcome.filler === undefined || !all.some((each) => each.hash === outcome.filler?.hash)) {
        problems.push(`the filler of ${key} is not on the chain`)
      }
    }
  }

  for (const account of World.accounts) {
    const mine = keys.filter((key) => World.accountOf(key) === account)
    if (mine.length === 0) continue
    const landed = yield* session.landed(account)
    if (world.capabilities.has("Sequences")) {
      const rows = allocations.filter((row) => row.key !== undefined && mine.includes(row.key))
      for (const row of rows) {
        if (row.state === "Held") problems.push(`the allocation of ${row.key} is still held`)
        if (row.state !== "Released" || row.sequence === undefined) continue
        const users = landed.filter((each) => each.sequence === row.sequence)
        if (users.length !== 1) {
          problems.push(`${users.length} transactions of ${account} use the sequence ${row.sequence} of ${row.key}`)
        }
      }
      for (const each of landed) {
        if (!rows.some((row) => row.state === "Released" && row.sequence === each.sequence)) {
          problems.push(`${each.hash} of ${account} is on the chain at a sequence that is not allocated`)
        }
      }
      // No sequence signed for two business keys. A sequence given back is allocated again: the key that gave it
      // back has no transaction on the chain and none in the node, which the lines above and below tell
      const owners = new Map<string, Set<string>>()
      for (const key of mine) {
        if (gaveBack.has(key)) continue
        for (const attempt of signed.get(key) ?? []) {
          if (attempt.sequence === undefined) continue
          owners.set(`${attempt.sequence}`, (owners.get(`${attempt.sequence}`) ?? new Set<string>()).add(key))
        }
      }
      for (const [sequence, users] of owners) {
        if (users.size > 1) {
          problems.push(`the sequence ${sequence} of ${account} is used by ${[...users].join(" and ")}`)
        }
      }
      const next = yield* session.nextSequence(account)
      const beyond = rows.filter((row) =>
        row.state === "Released" && row.sequence !== undefined && next !== undefined && row.sequence >= next
      )
      for (const row of beyond) problems.push(`the sequence ${row.sequence} of ${row.key} is unused on the chain`)
    }
    if (world.capabilities.has("VisiblePool")) {
      const pool = yield* session.pool(account)
      if (pool.length > 0) problems.push(`the node still holds ${pool.join(", ")} of ${account} outside a block`)
    }
  }
  return problems
})
