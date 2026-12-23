// The stories of what one EVM client does differently from the others, and of what the workflow does about it. They
// run on the session of `worlds.ts`, beside the stories every chain shares. Each one opens its own session, and
// asserts with `expect`: the steps of the shared stories read a pool these nodes do not all have.
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as Story from "@effect-blockchain/workflow/test/stories/Story"
import type * as World from "@effect-blockchain/workflow/test/stories/World"
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import * as Worlds from "./worlds.ts"

const gwei = (value: number) => BigInt(Math.round(value * 1e9))

const hex = (value: bigint) => `0x${value.toString(16)}`

const story = (
  target: Worlds.Target,
  name: string,
  options: Worlds.Options,
  body: (session: Worlds.Session) => Effect.Effect<void, never, Scope.Scope>
): Story.Story => Story.story(name, {}, Effect.flatMap(target.open(options), body))

const tags = (session: Worlds.Session, key: string) => session.events(key).map((event) => event._tag)

const told = (session: Worlds.Session, key: string, tag: World.Event["_tag"]) =>
  session.until(`the ${tag} event of ${key}`, Effect.sync(() => tags(session, key).includes(tag)))

const status = (session: Worlds.Session, attempt: World.Attempt, expected: World.Status) =>
  session.until(
    `${attempt.hash} to be ${expected}`,
    Effect.map(session.statusOf(attempt), (status) => status === expected)
  )

// the attempts signed for the key once it has `count` of them
const signed = (session: Worlds.Session, key: string, count = 1) =>
  Effect.as(
    session.until(`attempt ${count} of ${key}`, Effect.sync(() => session.attempts(key).length >= count)),
    undefined
  ).pipe(Effect.map(() => session.attempts(key) as ReadonlyArray<World.Attempt> & { readonly 0: World.Attempt }))

const ended = (session: Worlds.Session, keys: ReadonlyArray<string>) =>
  session.executions().filter(({ ended, key }) => ended && keys.includes(key)).length === keys.length

// produces blocks until the executions of the keys end: a transaction sent again enters a later block
const landing = (session: Worlds.Session, keys: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    yield* session.produceBlock
    yield* Effect.sleep("500 millis")
    return ended(session, keys)
  }).pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.recurs(20) }),
    Effect.andThen(
      Effect.sync(() => expect(ended(session, keys), `the executions of ${keys.join(", ")} ended`).toBe(true))
    )
  )

// whether the node answers a read at the block tag
const reads = (session: Worlds.Session, blockTag: "safe" | "finalized") =>
  Effect.map(
    Effect.exit(session.run(Effect.flatMap(
      EvmRpc.EvmRpc,
      (rpc) => rpc.getTransactionCount({ address: session.signer.address, blockTag })
    ))),
    Exit.isSuccess
  )

// On go-ethereum, Bor, reth, Erigon and Nethermind a replacement must raise both fees by 10%, and above the ones it
// replaces: 10% of a priority fee of 0 or 1 wei is under 1 wei
const replacesATinyPriorityFee = (target: Worlds.Target, tip: bigint) =>
  story(
    target,
    `replaces a transaction that pays a priority fee of ${tip} wei: the node takes the fees the adapter raises`,
    { market: { maxFeePerGas: gwei(10), maxPriorityFeePerGas: tip }, policy: { feeMultiplier: 1 } },
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1")
        yield* told(session, "payment-1", "Broadcast")
        const [original] = yield* signed(session, "payment-1")
        yield* status(session, original, "Pending")
        yield* session.bump("payment-1", 1)
        yield* told(session, "payment-1", "Replaced")
        const replacement = (yield* signed(session, "payment-1", 2))[1]!
        expect(session.raw(replacement).fees).toStrictEqual({
          maxFeePerGas: gwei(11),
          maxPriorityFeePerGas: tip + BigInt(1)
        })
        yield* status(session, replacement, "Pending")
        yield* session.produceBlock
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Confirmed", hash: replacement.hash })
        expect(yield* session.statusOf(original)).toBe("SequenceTaken")
      })
  )

// With nonce n unused and nonce n + 1 in the pool, the pending transaction count is n on go-ethereum, Bor, reth,
// Nethermind and Anvil. Erigon answers n + 2 (reported and taken on trust). Only the sequencer of the workflow knows a gap
const countsNoTransactionBehindAGap = (target: Worlds.Target) =>
  story(
    target,
    "leaves a transaction behind a nonce gap out of the pending transaction count",
    {},
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1", { holdBeforeBroadcast: true })
        yield* session.start("payment-2")
        yield* told(session, "payment-2", "Broadcast")
        const [held] = yield* signed(session, "payment-1")
        const [queued] = yield* signed(session, "payment-2")
        yield* status(session, queued, "Pending")
        expect(queued.sequence).toBe(held.sequence! + BigInt(1))
        expect(yield* session.nextSequence).toBe(held.sequence)
        yield* session.release("payment-1")
        yield* landing(session, ["payment-1", "payment-2"])
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Confirmed", hash: held.hash })
        expect(yield* session.outcome("payment-2")).toMatchObject({ _tag: "Confirmed", hash: queued.hash })
      })
  )

// go-ethereum and Bor keep 64 transactions of an account behind a nonce gap (`txpool.accountqueue`,
// `core/txpool/legacypool/legacypool.go`). They answer a hash for the next ones and drop them
const QUEUED = 64
const DROPPED = 2

const landsWhatTheQueueDropped = (target: Worlds.Target) =>
  story(
    target,
    `lands the transactions the node drops beyond the ${QUEUED} it queues behind a nonce gap, once the gap is filled`,
    { policy: { rebroadcastAfter: "2 seconds" } },
    (session) =>
      Effect.gen(function*() {
        const later = Array.from({ length: QUEUED + DROPPED }, (_, index) => `payment-${index + 2}`)
        yield* session.start("payment-1", { holdBeforeBroadcast: true })
        // one after the other: each takes the nonce after the last one
        for (const key of later) {
          yield* session.start(key)
          yield* signed(session, key)
        }
        // the node answered a hash for every one of them
        yield* Effect.forEach(later, (key) => told(session, key, "Broadcast"), { discard: true })
        const attempts = later.map((key) => session.attempts(key)[0]!)
        yield* session.until(
          `${DROPPED} transactions to be dropped`,
          Effect.map(
            Effect.forEach(attempts, session.statusOf, { concurrency: 8 }),
            (statuses) => statuses.filter((each) => each === "NotFound").length === DROPPED
          )
        )
        // the ones with the highest nonces
        const statuses = yield* Effect.forEach(attempts, session.statusOf, { concurrency: 8 })
        expect(statuses.slice(0, QUEUED)).toStrictEqual(Array.from({ length: QUEUED }, () => "Pending"))
        // the pending transaction count stops at the gap
        expect(yield* session.nextSequence).toBe(session.attempts("payment-1")[0]!.sequence)
        yield* session.release("payment-1")
        yield* landing(session, ["payment-1", ...later])
        for (const [index, key] of later.entries()) {
          expect(yield* session.outcome(key)).toMatchObject({ _tag: "Confirmed", hash: attempts[index]!.hash })
        }
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Confirmed" })
      })
  )

// Bor refuses a priority fee under 25 gwei (`txpool.pricelimit`). A chain whose last blocks hold no transaction
// reports a reward of 0, so the fee strategy needs the floor the relayer gives it on Polygon
const replacesAnAttemptUnderTheMinimumOfBor = (target: Worlds.Target) =>
  story(
    target,
    "replaces an attempt Bor refuses for a priority fee under 25 gwei by one at the minimum of the network",
    {},
    (session) =>
      Effect.gen(function*() {
        // the default of Bor, which the world lowers for the other stories
        yield* session.call("miner_setGasPrice", [hex(Worlds.BOR_MINIMUM_TIP)])
        yield* session.start("payment-1")
        const [refused] = yield* signed(session, "payment-1")
        expect(yield* session.refusal(refused)).toBe("FeeTooLow")
        expect(yield* session.statusOf(refused)).toBe("NotFound")
        // what the relayer estimates on Polygon, where it knows the minimum
        const history = yield* session.run(Effect.flatMap(
          EvmRpc.EvmRpc,
          (rpc) => rpc.feeHistory({ blockCount: 10, newestBlock: "latest", rewardPercentiles: [25, 50, 75] })
        )).pipe(Effect.orDie)
        const market = EvmRelayer.defaultFees({
          baseFeePerGas: history.baseFeePerGas[history.baseFeePerGas.length - 1]!,
          rewards: history.reward ?? [],
          minimumPriorityFeePerGas: Worlds.BOR_MINIMUM_TIP
        })
        expect(market.maxPriorityFeePerGas).toBeGreaterThanOrEqual(Worlds.BOR_MINIMUM_TIP)
        yield* session.setMarket(market)
        yield* session.bump("payment-1", 1)
        yield* told(session, "payment-1", "Replaced")
        const replacement = (yield* signed(session, "payment-1", 2))[1]!
        expect(session.raw(replacement).fees).toStrictEqual(market)
        yield* landing(session, ["payment-1"])
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Confirmed", hash: replacement.hash })
        // the refused attempt never reached the node: no `Broadcast` was told for it
        expect(tags(session, "payment-1")).toStrictEqual(["Prepared", "Signed", "Signed", "Replaced", "Confirmed"])
      })
  )

const confirmsAtOnceOnNitro = (target: Worlds.Target) =>
  story(
    target,
    "confirms a transaction the sequencer put in a block before it answered the broadcast",
    {},
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1")
        const outcome = yield* session.outcome("payment-1")
        const [attempt] = yield* signed(session, "payment-1")
        expect(outcome).toMatchObject({ _tag: "Confirmed", hash: attempt.hash, attempts: [attempt] })
        // no `Included` either: the receipt exists when the broadcast answers, and the story asks for no confirmation
        expect(tags(session, "payment-1")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        // the node answers `nonce too low` to the same bytes, and knows their hash: the adapter reads a success
        expect(yield* session.refusal(attempt)).toBe("Accepted")
        expect(yield* session.nextSequence).toBe(attempt.sequence! + BigInt(1))
        // The dev node has neither a safe nor a finalized block. The adapter counts confirmations and reads no tag
        expect(yield* reads(session, "safe")).toBe(false)
        expect(yield* reads(session, "finalized")).toBe(false)
      })
  )

// A Nitro sequencer queues nothing: it waits about 1 second for the nonces below, then answers `nonce too high`.
// During that second it answers `already known` to the same bytes, and still drops them
const landsBehindAGapOnNitro = (target: Worlds.Target) =>
  story(
    target,
    "lands a transaction the sequencer refused behind a nonce gap, once a filler has used the nonce before it",
    { policy: { rebroadcastAfter: "6 seconds" } },
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1", { holdBeforeBroadcast: true })
        yield* session.start("payment-2")
        const [refused] = yield* signed(session, "payment-2")
        // the broadcast of the workflow and its 2 retries each wait 1 second for the nonce: the story sends after them
        yield* Effect.sleep("4 seconds")
        expect(yield* session.refusal(refused)).toBe("NonceTooHigh")
        expect(yield* session.statusOf(refused)).toBe("NotFound")
        expect(tags(session, "payment-2")).not.toContain("Broadcast")
        yield* session.cancel("payment-1")
        yield* session.release("payment-1")
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Cancelled", sequence: "Filled" })
        // the workflow sends the refused attempt again every `rebroadcastAfter`
        expect(yield* session.outcome("payment-2")).toMatchObject({ _tag: "Confirmed", hash: refused.hash })
        expect(tags(session, "payment-2")).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
      })
  )

// Nitro has no replacement: a transaction it takes is in a block. `replace` still serves an attempt it refused
const replacesARefusedAttemptOnNitro = (target: Worlds.Target) =>
  story(
    target,
    "replaces an attempt the sequencer refused for a fee under its base fee",
    // the base fee of the dev node is 0.1 gwei
    { market: { maxFeePerGas: gwei(0.05), maxPriorityFeePerGas: BigInt(0) } },
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1")
        const [refused] = yield* signed(session, "payment-1")
        expect(yield* session.refusal(refused)).toBe("FeeTooLow")
        yield* session.setMarket(Worlds.MARKET)
        yield* session.bump("payment-1", 1)
        const replacement = (yield* signed(session, "payment-1", 2))[1]!
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Confirmed", hash: replacement.hash })
        expect(session.raw(replacement).fees).toStrictEqual(Worlds.MARKET)
        expect(yield* session.statusOf(refused)).toBe("SequenceTaken")
        expect(tags(session, "payment-1")).toStrictEqual(["Prepared", "Signed", "Signed", "Replaced", "Confirmed"])
      })
  )

const cannotCancelASequencedAttemptOnNitro = (target: Worlds.Target) =>
  story(
    target,
    "ends confirmed when cancelled after the broadcast: the attempt is in a block, and the filler is refused",
    { confirmations: 1 },
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1")
        yield* told(session, "payment-1", "Included")
        const [attempt] = yield* signed(session, "payment-1")
        yield* session.cancel("payment-1")
        yield* session.until("the filler of payment-1", Effect.sync(() => session.filler("payment-1") !== undefined))
        const filler = session.filler("payment-1")!
        expect(yield* session.refusal(filler)).toBe("InvalidNonce")
        // one more block confirms the block of the attempt
        yield* session.produceBlock
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Confirmed", hash: attempt.hash })
        expect(yield* session.statusOf(filler)).toBe("SequenceTaken")
        expect(tags(session, "payment-1")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Included",
          "Signed",
          "Confirmed"
        ])
      })
  )

// octez-evm-node answers a hash to every transaction of a nonce, and puts in a block the first one it received
const keepsTheFirstSubmittedOnEtherlink = (target: Worlds.Target) =>
  story(
    target,
    "ends with the first attempt when the node takes a replacement and mines the transaction it received first",
    {},
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1")
        yield* told(session, "payment-1", "Broadcast")
        const [original] = yield* signed(session, "payment-1")
        yield* status(session, original, "Pending")
        yield* session.bump("payment-1", 1)
        // the node accepted the replacement, so the hooks are told of it
        yield* told(session, "payment-1", "Replaced")
        const replacement = (yield* signed(session, "payment-1", 2))[1]!
        expect(replacement.fee).toBeGreaterThan(original.fee)
        yield* status(session, replacement, "Pending")
        yield* session.produceBlock
        expect(yield* session.outcome("payment-1")).toMatchObject({
          _tag: "Confirmed",
          hash: original.hash,
          attempts: [original, replacement]
        })
        expect(yield* session.statusOf(replacement)).toBe("SequenceTaken")
        expect(yield* session.refusal(replacement)).toBe("InvalidNonce")
        // the node refuses the `safe` tag and answers the `finalized` one. The adapter counts confirmations
        expect(yield* reads(session, "safe")).toBe(false)
        expect(yield* reads(session, "finalized")).toBe(true)
      })
  )

const cannotCancelAPendingAttemptOnEtherlink = (target: Worlds.Target) =>
  story(
    target,
    "ends confirmed when cancelled while pending: the node mines the attempt, which it received before the filler",
    {},
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1")
        yield* told(session, "payment-1", "Broadcast")
        const [original] = yield* signed(session, "payment-1")
        yield* status(session, original, "Pending")
        yield* session.cancel("payment-1")
        yield* session.until("the filler of payment-1", Effect.sync(() => session.filler("payment-1") !== undefined))
        const filler = session.filler("payment-1")!
        yield* status(session, filler, "Pending")
        yield* session.produceBlock
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Confirmed", hash: original.hash })
        expect(yield* session.statusOf(filler)).toBe("SequenceTaken")
      })
  )

// octez-evm-node takes a transaction behind a nonce gap, shows it by hash, and drops it at the next block
const landsBehindAGapOnEtherlink = (target: Worlds.Target) =>
  story(
    target,
    "sends again a transaction the node dropped behind a nonce gap, and lands it after the filler of the gap",
    { policy: { rebroadcastAfter: "1 second" } },
    (session) =>
      Effect.gen(function*() {
        yield* session.start("payment-1", { holdBeforeBroadcast: true })
        yield* session.start("payment-2")
        yield* told(session, "payment-2", "Broadcast")
        const [queued] = yield* signed(session, "payment-2")
        yield* status(session, queued, "Pending")
        yield* session.produceBlock
        yield* status(session, queued, "NotFound")
        yield* session.cancel("payment-1")
        yield* session.release("payment-1")
        yield* landing(session, ["payment-1", "payment-2"])
        expect(yield* session.outcome("payment-1")).toMatchObject({ _tag: "Cancelled", sequence: "Filled" })
        expect(yield* session.outcome("payment-2")).toMatchObject({ _tag: "Confirmed", hash: queued.hash })
      })
  )

// `--tx-pool-tx-per-addr-limit` of octez-evm-node, 16 by default
const PER_SENDER = 16

const landsBeyondTheSenderLimitOfEtherlink = (target: Worlds.Target) =>
  story(
    target,
    `lands a transaction the node refused beyond the ${PER_SENDER} it keeps per sender, once a block made room`,
    { policy: { rebroadcastAfter: "1 second" } },
    (session) =>
      Effect.gen(function*() {
        const keys = Array.from({ length: PER_SENDER + 1 }, (_, index) => `payment-${index + 1}`)
        for (const key of keys) {
          yield* session.start(key)
          yield* signed(session, key)
        }
        const taken = keys.slice(0, PER_SENDER)
        yield* Effect.forEach(taken, (key) => told(session, key, "Broadcast"), { discard: true })
        const [refused] = yield* signed(session, keys[PER_SENDER]!)
        expect(yield* session.refusal(refused)).toBe("PoolFull")
        expect(yield* session.statusOf(refused)).toBe("NotFound")
        expect(tags(session, keys[PER_SENDER]!)).not.toContain("Broadcast")
        yield* landing(session, keys)
        for (const key of keys) expect(yield* session.outcome(key)).toMatchObject({ _tag: "Confirmed" })
      })
  )

export const anvil: ReadonlyArray<Story.Story> = [
  replacesATinyPriorityFee(Worlds.anvilWorld, BigInt(0)),
  countsNoTransactionBehindAGap(Worlds.anvilWorld)
]

// the block producer of `geth --dev` takes no priority fee under 1 wei
export const geth: ReadonlyArray<Story.Story> = [
  replacesATinyPriorityFee(Worlds.gethWorld, BigInt(1)),
  landsWhatTheQueueDropped(Worlds.gethWorld)
]

export const reth: ReadonlyArray<Story.Story> = [
  replacesATinyPriorityFee(Worlds.rethWorld, BigInt(0)),
  replacesATinyPriorityFee(Worlds.rethWorld, BigInt(1)),
  countsNoTransactionBehindAGap(Worlds.rethWorld)
]

export const bor: ReadonlyArray<Story.Story> = [
  replacesATinyPriorityFee(Worlds.borWorld, BigInt(1)),
  replacesAnAttemptUnderTheMinimumOfBor(Worlds.borWorld),
  landsWhatTheQueueDropped(Worlds.borWorld)
]

export const nitro: ReadonlyArray<Story.Story> = [
  confirmsAtOnceOnNitro(Worlds.nitroWorld),
  landsBehindAGapOnNitro(Worlds.nitroWorld),
  replacesARefusedAttemptOnNitro(Worlds.nitroWorld),
  cannotCancelASequencedAttemptOnNitro(Worlds.nitroWorld)
]

export const etherlink: ReadonlyArray<Story.Story> = [
  keepsTheFirstSubmittedOnEtherlink(Worlds.etherlinkWorld),
  cannotCancelAPendingAttemptOnEtherlink(Worlds.etherlinkWorld),
  landsBehindAGapOnEtherlink(Worlds.etherlinkWorld),
  landsBeyondTheSenderLimitOfEtherlink(Worlds.etherlinkWorld)
]
