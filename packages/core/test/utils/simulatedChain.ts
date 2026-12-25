// An in-memory chain implementing `Submission`, whose mempool and blocks a test drives by hand, to script what a
// submission must survive: a transaction dropped from the mempool, stuck on a low fee, an older attempt mined after
// its replacement, a reorganisation, an expiry, a foreign transaction using the sequence, and a broadcast failing
// after the node took the transaction. It only imports `effect` and the core modules.
import * as Confirmations from "@effect-blockchain/core/Confirmations"
import * as Submission from "@effect-blockchain/core/Submission"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

// `Success` lands, `Reverts` fails at `prepare`, and `FailsInBlock` passes `prepare` and fails in its block. `id`
// tells apart two payloads of one sender
export const SimulatedPayload = Schema.Struct({
  sender: Schema.String,
  id: Schema.String,
  outcome: Schema.Literals(["Success", "Reverts", "FailsInBlock"])
})
export type SimulatedPayload = typeof SimulatedPayload.Type

export const SimulatedPrepared = Schema.Struct({ fee: Schema.BigInt })
export type SimulatedPrepared = typeof SimulatedPrepared.Type

// `validUntil` is the last block that can hold the attempt, `undefined` on a chain built without `validity`
export const SimulatedAttempt = Schema.Struct({
  hash: Schema.String,
  signed: Schema.String,
  sequence: Schema.UndefinedOr(Schema.BigInt),
  fee: Schema.BigInt,
  validUntil: Schema.UndefinedOr(Schema.BigInt)
})
export type SimulatedAttempt = typeof SimulatedAttempt.Type

export const SimulatedObservation = Submission.Observation({ hash: Schema.String, reason: Schema.String })
export type SimulatedObservation = Submission.Observation<string, string>

export class SimulatedChainError extends Schema.TaggedError<SimulatedChainError>()("SimulatedChainError", {
  reason: Schema.Literals(["SimulationFailed", "InvalidNonce", "ReplacementUnderpriced", "Expired", "Unavailable"])
}) {}

export type SimulatedSubmission = Submission.Submission<
  SimulatedPayload,
  SimulatedPrepared,
  SimulatedAttempt,
  string,
  string,
  SimulatedChainError
>

export interface SimulatedChainOptions {
  // `Counter`: nonces, a mempool the node shows and replacement by fee, as on EVM and Starknet. `Lease`: sequence
  // numbers and no visible mempool, as on Stellar. `None`: no sequence and no visible mempool, as on Solana
  readonly lane: Submission.Lane["_tag"]
  // blocks under the head before a block is confirmed, 0 by default
  readonly confirmations?: number | undefined
  // blocks after the head that an attempt can enter, none by default: an attempt then never expires
  readonly validity?: number | undefined
  // the lowest fee `mine` takes from the mempool and the fee `prepare` answers, 100 by default
  readonly minFee?: bigint | undefined
}

export interface SimulatedChain {
  readonly submission: SimulatedSubmission
  readonly head: Effect.Effect<bigint>
  // the hashes the node holds outside a block
  readonly mempool: Effect.Effect<ReadonlyArray<string>>
  // Closes a block and returns its number. Without `only`, it takes every mempool transaction paying `minFee` that
  // can land. With `only`, it takes these hashes among every transaction ever broadcast, the ones the node dropped
  // or replaced included, and no other: an empty `only` closes an empty block
  readonly mine: (options?: { readonly only?: ReadonlyArray<string> | undefined }) => Effect.Effect<bigint>
  // makes the node forget a mempool transaction
  readonly drop: (hash: string) => Effect.Effect<void>
  readonly setMinFee: (fee: bigint) => Effect.Effect<void>
  // Removes the last `depth` blocks. Their transactions return to the mempool, or are forgotten with `drop`
  readonly reorganise: (depth: number, options?: { readonly drop?: boolean | undefined }) => Effect.Effect<void>
  // mines, in a new block, a transaction of `sender` that is no attempt and uses its next sequence
  readonly mineForeign: (sender: string) => Effect.Effect<string>
  // Fails the next `broadcast` with `Unavailable`. With `accepted`, the node takes the transaction first
  readonly failNextBroadcast: (options: { readonly accepted: boolean }) => Effect.Effect<void>
}

interface Transaction {
  readonly hash: string
  readonly sender: string
  readonly sequence: bigint | undefined
  readonly fee: bigint
  readonly validUntil: bigint | undefined
  readonly memo: string
}

interface Block {
  readonly number: bigint
  readonly transactions: ReadonlyArray<Transaction>
}

// the smallest fee raise a node takes to replace a mempool transaction: 10%, as geth
const REPLACEMENT_PERCENT = BigInt(110)

// the fee of a filler that replaces an attempt: the policy's raise, and at least the node's
const replacementFee = (fee: bigint, policy: Submission.Policy) =>
  Submission.bumpFee(fee, {
    feeMultiplier: Math.max(policy.feeMultiplier, Number(REPLACEMENT_PERCENT) / 100),
    feeCap: policy.feeCap
  })

const bigintOf = (field: string | undefined) => field === undefined || field === "" ? undefined : BigInt(field)

// FNV-1a over the signed payload: the same payload always has the same hash
const hashOf = (signed: string): string => {
  let hash = 0x811c9dc5
  for (let index = 0; index < signed.length; index++) {
    hash = Math.imul(hash ^ signed.charCodeAt(index), 0x01000193) >>> 0
  }
  return `0x${hash.toString(16).padStart(8, "0")}`
}

const encode = (transaction: Omit<Transaction, "hash">): string =>
  [
    transaction.sender,
    transaction.sequence ?? "",
    transaction.fee,
    transaction.validUntil ?? "",
    transaction.memo
  ].join("|")

const decode = (signed: string): Transaction => {
  const [sender = "", sequence, fee, validUntil, memo = ""] = signed.split("|")
  return {
    hash: hashOf(signed),
    sender,
    sequence: bigintOf(sequence),
    fee: bigintOf(fee) ?? BigInt(0),
    validUntil: bigintOf(validUntil),
    memo
  }
}

const attemptOf = (transaction: Omit<Transaction, "hash">): SimulatedAttempt => {
  const signed = encode(transaction)
  return {
    hash: hashOf(signed),
    signed,
    sequence: transaction.sequence,
    fee: transaction.fee,
    validUntil: transaction.validUntil
  }
}

const fail = (reason: SimulatedChainError["reason"]) => Effect.fail(new SimulatedChainError({ reason }))

export const make = (options: SimulatedChainOptions): Effect.Effect<SimulatedChain> =>
  Effect.sync(() => {
    const confirmations = options.confirmations ?? 0
    const sequenced = options.lane !== "None"
    let minFee = options.minFee ?? BigInt(100)
    let blocks: ReadonlyArray<Block> = []
    let foreign = 0
    const mempool = new Map<string, Transaction>()
    // every transaction a broadcast ever carried: another node, or a block producer, can still hold it
    const seen = new Map<string, Transaction>()
    const failures: Array<{ readonly accepted: boolean }> = []

    const head = () => BigInt(blocks.length)
    const confirmed = () => Confirmations.lastConfirmedBlock(head(), confirmations)
    const blockOf = (hash: string) =>
      blocks.find((block) => block.transactions.some((transaction) => transaction.hash === hash))
    // the next sequence of `sender` at the end of block `at`: sequences start at 0
    const nextSequence = (sender: string, at: bigint) =>
      BigInt(
        blocks.filter((block) => block.number <= at).flatMap((block) => block.transactions).filter((transaction) =>
          transaction.sender === sender && transaction.sequence !== undefined
        ).length
      )
    const expiryOf = () => options.validity === undefined ? undefined : head() + BigInt(options.validity)

    const mine: SimulatedChain["mine"] = ({ only } = {}) =>
      Effect.sync(() => {
        const number = head() + BigInt(1)
        const candidates = only === undefined
          ? [...mempool.values()].filter((transaction) => transaction.fee >= minFee)
          : only.flatMap((hash) => seen.get(hash) ?? [])
        // the lowest sequence first, then the highest fee
        const ordered = [...candidates].sort((a, b) =>
          Number((a.sequence ?? BigInt(0)) - (b.sequence ?? BigInt(0))) || Number(b.fee - a.fee)
        )
        const taken: Array<Transaction> = []
        for (const transaction of ordered) {
          const { hash, sender, sequence, validUntil } = transaction
          if (blockOf(hash) !== undefined || taken.some((each) => each.hash === hash)) continue
          if (validUntil !== undefined && number > validUntil) continue
          const used = taken.filter((each) => each.sender === sender && each.sequence !== undefined).length
          if (sequence !== undefined && sequence !== nextSequence(sender, head()) + BigInt(used)) continue
          taken.push(transaction)
        }
        blocks = [...blocks, { number, transactions: taken }]
        // the node forgets what can no longer land: a used sequence, a mined hash, a passed expiry
        for (const [hash, { sender, sequence, validUntil }] of mempool) {
          if (
            blockOf(hash) !== undefined ||
            (sequence !== undefined && sequence < nextSequence(sender, number)) ||
            (validUntil !== undefined && validUntil <= number)
          ) mempool.delete(hash)
        }
        return number
      })

    // what the node does with a transaction it receives
    const accept = (transaction: Transaction): Effect.Effect<void, SimulatedChainError> => {
      const { fee, hash, sender, sequence, validUntil } = transaction
      seen.set(hash, transaction)
      if (blockOf(hash) !== undefined || mempool.has(hash)) return Effect.void
      if (validUntil !== undefined && head() >= validUntil) return fail("Expired")
      if (sequence !== undefined) {
        const next = nextSequence(sender, head())
        // a `Lease` lane only takes the next sequence, as Stellar's `txBadSeq`
        if (sequence < next || (options.lane === "Lease" && sequence > next)) return fail("InvalidNonce")
        const rival = [...mempool.values()].find((each) => each.sender === sender && each.sequence === sequence)
        if (rival !== undefined) {
          if (fee * BigInt(100) < rival.fee * REPLACEMENT_PERCENT) return fail("ReplacementUnderpriced")
          mempool.delete(rival.hash)
        }
      }
      mempool.set(hash, transaction)
      return Effect.void
    }

    const statusOf = ({ hash, validUntil }: SimulatedAttempt): Confirmations.TransactionStatus<string> => {
      const block = blockOf(hash)
      if (block !== undefined) {
        if (block.number > confirmed()) return { _tag: "Included", block: block.number }
        return seen.get(hash)?.memo.endsWith(":FailsInBlock") === true
          ? { _tag: "Failed", block: block.number, reason: "reverted" }
          : { _tag: "Confirmed", block: block.number }
      }
      // only a `Counter` node shows its mempool
      if (options.lane === "Counter" && mempool.has(hash)) return { _tag: "Pending" }
      // every block that could hold the attempt is confirmed, and none does
      return validUntil !== undefined && confirmed() >= validUntil ? { _tag: "Expired" } : { _tag: "NotFound" }
    }

    const sign = (
      payload: SimulatedPayload,
      sequence: bigint | undefined,
      fee: bigint,
      validUntil: bigint | undefined,
      memo: string = payload.outcome
    ): Effect.Effect<SimulatedAttempt, SimulatedChainError> =>
      sequenced && sequence === undefined
        ? fail("InvalidNonce")
        : Effect.succeed(
          attemptOf({
            sender: payload.sender,
            sequence: sequenced ? sequence : undefined,
            fee,
            validUntil,
            memo: `${payload.id}:${memo}`
          })
        )

    const lane = (payload: SimulatedPayload): Submission.Lane<SimulatedChainError> => {
      if (options.lane === "None") return { _tag: "None" }
      const key = `simulated:${payload.sender}`
      // the transactions of the mempool count on a `Counter` lane, as with the `pending` block tag
      const floor = Effect.sync(() => {
        let next = nextSequence(payload.sender, head())
        if (options.lane === "Lease") return next
        const pending = [...mempool.values()].filter((transaction) => transaction.sender === payload.sender)
        while (pending.some((transaction) => transaction.sequence === next)) next += BigInt(1)
        return next
      })
      return { _tag: options.lane, key, floor }
    }

    const submission: SimulatedSubmission = {
      schemas: {
        payload: SimulatedPayload,
        prepared: SimulatedPrepared,
        attempt: SimulatedAttempt,
        hash: Schema.String,
        reason: Schema.String,
        observation: SimulatedObservation,
        error: SimulatedChainError
      },
      prepare: (payload) =>
        Effect.suspend(() =>
          payload.outcome === "Reverts" ? fail("SimulationFailed") : Effect.succeed({ fee: minFee })
        ),
      lane,
      sign: ({ payload, prepared, sequence }) =>
        Effect.suspend(() => sign(payload, sequence, prepared.fee, expiryOf())),
      broadcast: (attempt) =>
        Effect.suspend(() => {
          const failure = failures.shift()
          if (failure === undefined) return accept(decode(attempt.signed))
          const unavailable = fail("Unavailable")
          return failure.accepted ? Effect.andThen(accept(decode(attempt.signed)), unavailable) : unavailable
        }),
      observe: ({ attempts, payload, sequence }) =>
        Effect.sync((): SimulatedObservation => {
          const observation = Submission.observationOf(
            attempts.map((attempt) => ({ hash: attempt.hash, status: statusOf(attempt) }))
          )
          const block = confirmed()
          return !("hash" in observation) && sequence !== undefined && nextSequence(payload.sender, block) > sequence
            ? { _tag: "SequenceTaken", block }
            : observation
        }),
      replace: Effect.fnUntraced(function*({ attempts, payload, policy }) {
        const last = Arr.lastNonEmpty(attempts)
        const fee = yield* Submission.bumpFee(last.fee, policy)
        const live = attempts.some((attempt) => statusOf(attempt)._tag !== "Expired")
        // a `Lease` replacement of a live attempt wraps it and keeps its expiry, as a Stellar fee bump
        if (options.lane === "Lease" && live) return yield* sign(payload, last.sequence, fee, last.validUntil)
        // without a sequence, two attempts can both land: the earlier ones must have expired
        if (options.lane === "None" && live) {
          return yield* new Submission.Unreplaceable({ reason: new Submission.NotReplaceableYet() })
        }
        return yield* sign(payload, last.sequence, fee, expiryOf())
      }),
      ...(options.lane === "Counter"
        ? {
          fill: Effect.fnUntraced(function*({ attempts, payload, policy, prepared, sequence }) {
            const last = attempts[attempts.length - 1]
            // without an attempt to replace, the fee the abandoned submission was prepared with
            if (last === undefined) {
              return yield* sign(payload, sequence, prepared.fee > minFee ? prepared.fee : minFee, expiryOf(), "fill")
            }
            const raised = yield* replacementFee(last.fee, policy)
            // the fee the node asks for now, as far as the cap allows
            const market = policy.feeCap !== undefined && minFee > policy.feeCap ? policy.feeCap : minFee
            return yield* sign(payload, sequence, raised > market ? raised : market, expiryOf(), "fill")
          })
        }
        : {})
    }

    return {
      submission,
      head: Effect.sync(head),
      mempool: Effect.sync(() => [...mempool.keys()]),
      mine,
      drop: (hash) => Effect.sync(() => void mempool.delete(hash)),
      setMinFee: (fee) =>
        Effect.sync(() => {
          minFee = fee
        }),
      reorganise: (depth, { drop = false } = {}) =>
        Effect.sync(() => {
          const removed = blocks.slice(Math.max(0, blocks.length - depth))
          blocks = blocks.slice(0, Math.max(0, blocks.length - depth))
          if (drop) return
          for (const transaction of removed.flatMap((block) => block.transactions)) {
            mempool.set(transaction.hash, transaction)
          }
        }),
      mineForeign: (sender) =>
        Effect.suspend(() => {
          foreign += 1
          const { hash, signed } = attemptOf({
            sender,
            sequence: sequenced ? nextSequence(sender, head()) : undefined,
            fee: minFee,
            validUntil: undefined,
            memo: `foreign-${foreign}`
          })
          seen.set(hash, decode(signed))
          return Effect.as(mine({ only: [hash] }), hash)
        }),
      failNextBroadcast: (failure) => Effect.sync(() => void failures.push(failure))
    }
  })
