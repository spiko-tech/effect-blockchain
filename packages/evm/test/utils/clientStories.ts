// The stories of what one EVM client does differently from the others, and of what the workflow does about it. They
// run on the world of that client, after the stories every chain shares. `make` adds to the shared vocabulary the
// steps that read what only an EVM session has: the fees of an attempt, the reason of a refusal and the fee market.
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as Story from "@effect-blockchain/workflow/test/stories/Story"
import type * as World from "@effect-blockchain/workflow/test/stories/World"
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schedule from "effect/Schedule"
import * as Worlds from "./worlds.ts"

const gwei = (value: number) => BigInt(Math.round(value * 1e9))

const hex = (value: bigint) => `0x${value.toString(16)}`

const feesOf = (fees: EvmRelayer.EvmFees) =>
  `a fee of ${fees.maxFeePerGas} wei and a priority fee of ${fees.maxPriorityFeePerGas} wei`

const make = Effect.fnUntraced(function*(options?: World.Options) {
  const shared = yield* Story.make(options)
  const { need, observe, step } = shared.extension
  const session = Worlds.sessionOf(shared.extension.session)
  // what the fee strategy answers now
  let market = Worlds.MARKET

  const attempt = (key: string, number: number) => {
    const found = session.attempts(key)[number - 1]
    if (found === undefined) throw new Error(`attempt ${number} of ${key} is not signed`)
    return found
  }
  const tags = (key: string) => session.events(key).map((event) => event._tag)
  const told = (key: string, tag: World.Event["_tag"]) =>
    session.until(`the ${tag} event of ${key}`, Effect.sync(() => tags(key).includes(tag)))
  const signed = (key: string, number: number) =>
    session.until(`attempt ${number} of ${key}`, Effect.sync(() => session.attempts(key).length >= number))
  const status = (of: World.Attempt, expected: World.Status) =>
    session.until(`${of.hash} to be ${expected}`, Effect.map(session.statusOf(of), (status) => status === expected))
  const filler = Effect.fnUntraced(function*(key: string) {
    yield* session.until(`the filler of ${key}`, Effect.sync(() => session.filler(key) !== undefined))
    const signed = observe(session.filler(key)!)
    expect(signed.sequence).toBe(attempt(key, 1).sequence)
    return signed
  })
  const setMarket = (fees: EvmRelayer.EvmFees) =>
    Effect.andThen(
      session.setMarket(fees),
      Effect.sync(() => {
        market = fees
      })
    )
  // the keys whose execution has not ended
  const unfinished = (keys: ReadonlyArray<string>) => {
    const ended = new Set(session.executions().flatMap(({ ended, key }) => ended ? [key] : []))
    return keys.filter((key) => !ended.has(key))
  }
  // what the node may hold for a key: its last attempt and its filler
  const sent = (key: string) => {
    const attempts = session.attempts(key)
    const filler = session.filler(key)
    return [...attempts.slice(-1), ...(filler === undefined ? [] : [filler])]
  }

  const given = {
    ...shared.given,
    aMarketThatPays: (fees: EvmRelayer.EvmFees) =>
      step("given", `a market where a transaction pays ${feesOf(fees)}`, setMarket(fees)),
    // the world lowers it to 1 wei for the other stories
    aNodeThatAsksForAPriorityFeeOf: (tip: bigint) =>
      step(
        "given",
        `a node that refuses a priority fee under ${tip} wei`,
        Effect.asVoid(session.call("miner_setGasPrice", [hex(tip)]))
      ),
    // The sequence before it is unused, so no block takes the transaction: it waits in the node on a chain that
    // closes its blocks by itself too
    aTransactionTheNodeHoldsBehindAGap: (key: string) =>
      step(
        "given",
        `a transaction of ${key} that the node holds behind an unused sequence`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          yield* session.start(key)
          yield* told(key, "Broadcast")
          yield* status(observe(attempt(key, 1)), "Pending")
        })
      ),
    // one after the other: each takes the sequence after the last one. The node answered a hash for each of them
    transactionsSentOneAfterTheOther: (keys: ReadonlyArray<string>) =>
      step(
        "given",
        `${keys.length} transactions sent to the node one after the other, from ${keys[0]} to ${keys[keys.length - 1]}`,
        Effect.gen(function*() {
          for (const key of keys) {
            yield* session.start(key)
            yield* signed(key, 1)
          }
          yield* Effect.forEach(keys, (key) => told(key, "Broadcast"), { discard: true })
          for (const key of keys) observe(attempt(key, 1))
        })
      )
  }

  const when = {
    ...shared.when,
    theMarketPays: (fees: EvmRelayer.EvmFees) =>
      step("when", `the market moves: a transaction now pays ${feesOf(fees)}`, setMarket(fees)),
    // what `EvmRelayer.estimateFees` answers on a network whose minimum priority fee it knows, as Polygon
    theMarketFollowsTheEstimateOfTheRelayer: (minimumPriorityFeePerGas: bigint) =>
      step(
        "when",
        `the market follows the estimate of the relayer, whose priority fee is ${minimumPriorityFeePerGas} wei or more`,
        Effect.gen(function*() {
          const history = yield* session.run(Effect.flatMap(
            EvmRpc.EvmRpc,
            (rpc) => rpc.feeHistory({ blockCount: 10, newestBlock: "latest", rewardPercentiles: [25, 50, 75] })
          )).pipe(Effect.orDie)
          const fees = EvmRelayer.defaultFees({
            baseFeePerGas: history.baseFeePerGas[history.baseFeePerGas.length - 1]!,
            rewards: history.reward ?? [],
            minimumPriorityFeePerGas
          })
          expect(fees.maxPriorityFeePerGas).toBeGreaterThanOrEqual(minimumPriorityFeePerGas)
          yield* setMarket(fees)
        })
      ),
    // A transaction the workflow sends again enters a later block: a block is produced each time the node holds a
    // transaction of an execution that has not ended, until they all ended
    blocksAreProducedUntilTheyLand: (keys: ReadonlyArray<string>) =>
      step(
        "when",
        `blocks are produced until the ${keys.length} executions from ${keys[0]} to ${keys[keys.length - 1]} end`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          yield* Effect.gen(function*() {
            yield* session.until(
              "a transaction of these executions in the pool, or their end",
              Effect.gen(function*() {
                // read one by one, up to the first one the node holds
                for (const each of unfinished(keys).flatMap(sent)) {
                  if ((yield* session.statusOf(each)) === "Pending") return true
                }
                return unfinished(keys).length === 0
              })
            )
            if (unfinished(keys).length === 0) return true
            yield* session.produceBlock
            return false
          }).pipe(Effect.repeat({ until: (done) => done, schedule: Schedule.recurs(20) }))
          expect(unfinished(keys)).toStrictEqual([])
        })
      )
  }

  const then = {
    ...shared.then,
    // The broadcast activity of the attempt ended without success, the retries included, and the node refuses the
    // same bytes for `reason`: it does not hold them
    theNodeRefusesTheAttempt: (key: string, number: number, reason: Worlds.Refusal) =>
      step(
        "then",
        `the node refuses attempt ${number} of ${key}: ${reason}`,
        Effect.gen(function*() {
          const broadcasts = () =>
            session.activities.of(key).filter(({ name }) => name.startsWith(`broadcast/${number}/`))
          yield* signed(key, number)
          yield* session.until(
            `the end of the broadcast of attempt ${number} of ${key}`,
            Effect.sync(() => broadcasts().some(({ ended }) => ended))
          )
          const refused = observe(attempt(key, number))
          expect(broadcasts().map(({ result }) => result)).toMatchObject([{ _tag: "StepFailed" }])
          expect(yield* session.refusal(refused)).toBe(reason)
          expect(yield* session.statusOf(refused)).toBe("NotFound")
        })
      ),
    // read once: what the node answers to the bytes of an attempt or of the filler, sent again
    aBroadcastAnswers: (key: string, which: number | "filler", expected: Worlds.Refusal) =>
      step(
        "then",
        `a broadcast of ${which === "filler" ? "the filler" : `attempt ${which}`} of ${key} answers ${expected}`,
        Effect.gen(function*() {
          const sent = which === "filler" ? yield* filler(key) : attempt(key, which)
          expect(yield* session.refusal(sent)).toBe(expected)
        })
      ),
    theReplacementPays: (key: string, fees: EvmRelayer.EvmFees) =>
      step(
        "then",
        `the replacement of ${key} pays ${feesOf(fees)}`,
        Effect.sync(() => expect(session.raw(attempt(key, session.attempts(key).length)).fees).toStrictEqual(fees))
      ),
    theReplacementPaysTheMarket: (key: string) =>
      step(
        "then",
        `the replacement of ${key} pays what the market asks`,
        Effect.sync(() => expect(session.raw(attempt(key, session.attempts(key).length)).fees).toStrictEqual(market))
      ),
    // only the sequencer of the workflow knows the gap: the node counts up to it
    thePendingCountStopsAt: (key: string) =>
      step(
        "then",
        `the pending transaction count of the account stops at the unused sequence of ${key}`,
        Effect.gen(function*() {
          expect(yield* session.nextSequence).toBe(attempt(key, 1).sequence)
        })
      ),
    // The node answered a hash for each, and dropped the ones with the highest sequences
    theNodeKeepsAllButTheLast: (keys: ReadonlyArray<string>, dropped: number) =>
      step(
        "then",
        `the node holds these transactions but the last ${dropped}, which it dropped`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          const statuses = Effect.forEach(keys, (key) => session.statusOf(attempt(key, 1)), { concurrency: 8 })
          yield* session.until(
            `${dropped} transactions to be dropped`,
            Effect.map(statuses, (all) => all.filter((each) => each === "NotFound").length === dropped)
          )
          expect((yield* statuses).slice(0, keys.length - dropped)).toStrictEqual(
            keys.slice(dropped).map(() => "Pending")
          )
        })
      ),
    // the node answered a hash to the replacement, and shows it beside the attempt it replaces
    theNodeHoldsAReplacementBesideTheOriginal: (key: string) =>
      step(
        "then",
        `the node holds a replacement of ${key} that pays more, beside the original`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          yield* need("ManualBlocks")
          yield* told(key, "Replaced")
          const original = attempt(key, 1)
          const replacement = observe(attempt(key, 2))
          expect(replacement.sequence).toBe(original.sequence)
          expect(replacement.fee).toBeGreaterThan(original.fee)
          yield* status(replacement, "Pending")
          expect(yield* session.statusOf(original)).toBe("Pending")
        })
      ),
    theNodeHoldsAFillerBesideTheOriginal: (key: string) =>
      step(
        "then",
        `the node holds a transaction that only uses the sequence of ${key}, beside the original`,
        Effect.gen(function*() {
          yield* need("VisiblePool")
          yield* need("ManualBlocks")
          yield* status(yield* filler(key), "Pending")
          expect(yield* session.statusOf(attempt(key, 1))).toBe("Pending")
        })
      ),
    // for a node that shows no pool: the filler is signed at the sequence of the key
    aFillerIsSigned: (key: string) =>
      step("then", `a transaction that only uses the sequence of ${key} is signed`, Effect.asVoid(filler(key))),
    // the adapter counts confirmations, and reads neither tag
    theNodeReadsAt: (blockTag: "safe" | "finalized", answers: boolean) =>
      step(
        "then",
        `the node ${answers ? "answers" : "refuses"} a read at its ${blockTag} block`,
        Effect.gen(function*() {
          const read = yield* Effect.exit(session.run(Effect.flatMap(
            EvmRpc.EvmRpc,
            (rpc) => rpc.getTransactionCount({ address: session.signer.address, blockTag })
          )))
          expect(Exit.isSuccess(read)).toBe(answers)
        })
      )
  }

  // oxlint-disable-next-line unicorn/no-thenable
  return { given, when, then }
})

// On go-ethereum, Bor, reth, Erigon and Nethermind a replacement must raise both fees by 10%, and above the ones it
// replaces: 10% of a priority fee of 0 or 1 wei is under 1 wei
const replacesATinyPriorityFee = (tip: bigint) =>
  Story.story(
    `replaces a transaction that pays a priority fee of ${tip} wei: the node takes the fees the adapter raises`,
    { requires: ["ManualBlocks", "VisiblePool", "ReplaceByFee"] },
    Effect.gen(function*() {
      const { given, then, when } = yield* make({ policy: { feeMultiplier: 1 } })
      yield* given.aMarketThatPays({ maxFeePerGas: gwei(10), maxPriorityFeePerGas: tip })
      yield* given.aTransactionPendingInThePool("payment-1")
      yield* when.theFeeIsBumped("payment-1")
      yield* then.aReplacementIsPendingInThePool("payment-1")
      yield* then.theReplacementPays("payment-1", { maxFeePerGas: gwei(11), maxPriorityFeePerGas: tip + BigInt(1) })
      yield* when.aBlockIsProduced()
      yield* then.theReplacementIsMined("payment-1")
      yield* then.theOriginalIsNeverMined("payment-1")
    })
  )

// The same on a node that closes its blocks by itself: the transaction waits behind an unused nonce, where no block
// takes it, and is replaced there
const replacesATinyPriorityFeeBehindAGap = (tip: bigint) =>
  Story.story(
    `replaces behind a nonce gap a transaction that pays a priority fee of ${tip} wei: the node takes the fees the ` +
      "adapter raises",
    { requires: ["CounterLane", "VisiblePool", "ReplaceByFee"] },
    Effect.gen(function*() {
      const { given, then, when } = yield* make({ policy: { feeMultiplier: 1 } })
      yield* given.aMarketThatPays({ maxFeePerGas: gwei(10), maxPriorityFeePerGas: tip })
      yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
      yield* given.aTransactionTheNodeHoldsBehindAGap("payment-2")
      yield* when.theFeeIsBumped("payment-2")
      yield* then.aReplacementIsSent("payment-2")
      yield* then.theReplacementPays("payment-2", { maxFeePerGas: gwei(11), maxPriorityFeePerGas: tip + BigInt(1) })
      yield* when.theHeldExecutionIsReleased("payment-1")
      yield* then.itIsSentToTheNode("payment-1")
      yield* when.blocksAreProducedUntilTheyLand(["payment-1", "payment-2"])
      yield* then.theOriginalIsMined("payment-1")
      yield* then.theReplacementIsMined("payment-2")
      yield* then.theOriginalIsNeverMined("payment-2")
    })
  )

// With nonce n unused and nonce n + 1 in the pool, the pending transaction count is n on go-ethereum, Bor, reth,
// Nethermind and Anvil. Erigon answers n + 2 (reported and taken on trust). Only the sequencer of the workflow knows a
// gap
const countsNoTransactionBehindAGap = Story.story(
  "leaves a transaction behind a nonce gap out of the pending transaction count",
  { requires: ["CounterLane", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* make()
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* given.aTransactionTheNodeHoldsBehindAGap("payment-2")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
    yield* then.thePendingCountStopsAt("payment-1")
    yield* when.theHeldExecutionIsReleased("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.blocksAreProducedUntilTheyLand(["payment-1", "payment-2"])
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theOriginalIsMined("payment-2")
  })
)

// go-ethereum and Bor keep 64 transactions of an account behind a nonce gap (`txpool.accountqueue`,
// `core/txpool/legacypool/legacypool.go`). They answer a hash for the next ones and drop them
const QUEUED = 64
const DROPPED = 2

const landsWhatTheQueueDropped = Story.story(
  `lands the transactions the node drops beyond the ${QUEUED} it queues behind a nonce gap, once the gap is filled`,
  { requires: ["CounterLane", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* make({ policy: { rebroadcastAfter: "2 seconds" } })
    const later = Array.from({ length: QUEUED + DROPPED }, (_, index) => `payment-${index + 2}`)
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* given.transactionsSentOneAfterTheOther(later)
    yield* then.theNodeKeepsAllButTheLast(later, DROPPED)
    yield* then.thePendingCountStopsAt("payment-1")
    yield* when.theHeldExecutionIsReleased("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    // the workflow sends the dropped ones again every `rebroadcastAfter`: the node keeps them once the queue has room
    yield* when.blocksAreProducedUntilTheyLand(["payment-1", ...later])
    for (const key of ["payment-1", ...later]) yield* then.theOriginalIsMined(key)
  })
)

// Bor refuses a priority fee under 25 gwei (`txpool.pricelimit`). A chain whose last blocks hold no transaction
// reports a reward of 0, so the fee strategy needs the floor the relayer gives it on Polygon
const replacesAnAttemptUnderTheMinimumOfBor = Story.story(
  "replaces an attempt Bor refuses for a priority fee under 25 gwei by one at the minimum of the network",
  { requires: ["ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* make()
    yield* given.aNodeThatAsksForAPriorityFeeOf(Worlds.BOR_MINIMUM_TIP)
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.theNodeRefusesTheAttempt("payment-1", 1, "FeeTooLow")
    yield* when.theMarketFollowsTheEstimateOfTheRelayer(Worlds.BOR_MINIMUM_TIP)
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    yield* then.theReplacementPaysTheMarket("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    // the refused attempt never reached the node: no `Broadcast` was told for it
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Signed", "Replaced", "Confirmed"])
  })
)

const confirmsAtOnceOnNitro = Story.story(
  "confirms a transaction the sequencer put in a block before it answered the broadcast",
  {},
  Effect.gen(function*() {
    const { then, when } = yield* make()
    yield* when.aTransactionIsSubmitted("payment-1")
    // no block is asked for
    yield* then.theOriginalIsMined("payment-1")
    // no `Included` either: the receipt exists when the broadcast answers, and the story asks for no confirmation
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
    // the node answers `nonce too low` to the same bytes, and knows their hash: the adapter reads a success
    yield* then.aBroadcastAnswers("payment-1", 1, "Accepted")
    yield* then.theAccountMovedPast("payment-1")
    // the dev node has neither a safe nor a finalized block
    yield* then.theNodeReadsAt("safe", false)
    yield* then.theNodeReadsAt("finalized", false)
  })
)

// A Nitro sequencer queues nothing: it waits about 1 second for the nonces below, then answers `nonce too high`.
// During that second it answers `already known` to the same bytes, and still drops them
const landsBehindAGapOnNitro = Story.story(
  "lands a transaction the sequencer refused behind a nonce gap, once a filler has used the nonce before it",
  { requires: ["CounterLane", "FillSequence"] },
  Effect.gen(function*() {
    // the broadcast of the workflow and its 2 retries each wait 1 second for the nonce, and so does the one of the
    // story: the workflow sends again after them
    const { given, then, when } = yield* make({ policy: { rebroadcastAfter: "6 seconds" } })
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* when.aTransactionIsSubmitted("payment-2")
    yield* then.theNodeRefusesTheAttempt("payment-2", 1, "NonceTooHigh")
    yield* then.theHooksWereTold("payment-2", ["Prepared", "Signed"])
    yield* when.theExecutionIsCancelled("payment-1")
    yield* when.theHeldExecutionIsReleased("payment-1")
    yield* then.aFillerIsSigned("payment-1")
    yield* then.theSequenceIsFilled("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    // the workflow sends the refused attempt again every `rebroadcastAfter`
    yield* then.theOriginalIsMined("payment-2")
    yield* then.theHooksWereTold("payment-2", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

// Nitro has no replacement of a transaction it took: that one is in a block. `replace` still serves an attempt it
// refused
const replacesARefusedAttemptOnNitro = Story.story(
  "replaces an attempt the sequencer refused for a fee under its base fee",
  { requires: ["ReplaceByFee"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* make()
    // the base fee of the dev node is 0.1 gwei
    yield* given.aMarketThatPays({ maxFeePerGas: gwei(0.05), maxPriorityFeePerGas: BigInt(0) })
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.theNodeRefusesTheAttempt("payment-1", 1, "FeeTooLow")
    yield* when.theMarketPays(Worlds.MARKET)
    yield* when.theFeeIsBumped("payment-1")
    yield* then.aReplacementIsSent("payment-1")
    yield* then.theReplacementPaysTheMarket("payment-1")
    yield* then.theReplacementIsMined("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Signed", "Replaced", "Confirmed"])
  })
)

const cannotCancelASequencedAttemptOnNitro = Story.story(
  "ends confirmed when cancelled after the broadcast: the attempt is in a block, and the filler is refused",
  { requires: ["CounterLane", "FillSequence"] },
  Effect.gen(function*() {
    const { then, when } = yield* make({ confirmations: 1 })
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsIncluded("payment-1")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* then.aBroadcastAnswers("payment-1", "filler", "InvalidNonce")
    // one more block confirms the block of the attempt
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.oneHashPerSequenceIsStored("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Included", "Signed", "Confirmed"])
  })
)

// octez-evm-node answers a hash to every transaction of a nonce, and puts in a block the first one it received
const keepsTheFirstSubmittedOnEtherlink = Story.story(
  "ends with the first attempt when the node takes a replacement and mines the transaction it received first",
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* make()
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theFeeIsBumped("payment-1")
    // the node accepted the replacement, so the hooks are told of it
    yield* then.theNodeHoldsAReplacementBesideTheOriginal("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMinedDespiteItsReplacement("payment-1")
    yield* then.oneHashPerSequenceIsStored("payment-1")
    yield* then.aBroadcastAnswers("payment-1", 2, "InvalidNonce")
    // the node refuses the `safe` tag and answers the `finalized` one
    yield* then.theNodeReadsAt("safe", false)
    yield* then.theNodeReadsAt("finalized", true)
  })
)

const cannotCancelAPendingAttemptOnEtherlink = Story.story(
  "ends confirmed when cancelled while pending: the node mines the attempt, which it received before the filler",
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* make()
    yield* given.aTransactionPendingInThePool("payment-1")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* then.theNodeHoldsAFillerBesideTheOriginal("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.oneHashPerSequenceIsStored("payment-1")
  })
)

// octez-evm-node takes a transaction behind a nonce gap, shows it by hash, and drops it at the next block
const landsBehindAGapOnEtherlink = Story.story(
  "sends again a transaction the node dropped behind a nonce gap, and lands it after the filler of the gap",
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* make({ policy: { rebroadcastAfter: "1 second" } })
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* given.aTransactionPendingInThePool("payment-2")
    yield* when.aBlockIsProduced()
    yield* then.theNodeNoLongerKnowsIt("payment-2")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* when.theHeldExecutionIsReleased("payment-1")
    yield* then.aFillerIsSigned("payment-1")
    yield* when.blocksAreProducedUntilTheyLand(["payment-1", "payment-2"])
    yield* then.theSequenceIsFilled("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theOriginalIsMined("payment-2")
  })
)

// `--tx-pool-tx-per-addr-limit` of octez-evm-node, 16 by default
const PER_SENDER = 16

const landsBeyondTheSenderLimitOfEtherlink = Story.story(
  `lands a transaction the node refused beyond the ${PER_SENDER} it keeps per sender, once a block made room`,
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* make({ policy: { rebroadcastAfter: "1 second" } })
    const taken = Array.from({ length: PER_SENDER }, (_, index) => `payment-${index + 1}`)
    const beyond = `payment-${PER_SENDER + 1}`
    yield* given.transactionsSentOneAfterTheOther(taken)
    yield* when.aTransactionIsSubmitted(beyond)
    yield* then.theNodeRefusesTheAttempt(beyond, 1, "PoolFull")
    yield* when.blocksAreProducedUntilTheyLand([...taken, beyond])
    for (const key of [...taken, beyond]) yield* then.theOriginalIsMined(key)
  })
)

export const anvil: ReadonlyArray<Story.Story> = [replacesATinyPriorityFee(BigInt(0)), countsNoTransactionBehindAGap]

// the block producer of `geth --dev` takes no priority fee under 1 wei
export const geth: ReadonlyArray<Story.Story> = [replacesATinyPriorityFee(BigInt(1)), landsWhatTheQueueDropped]

export const reth: ReadonlyArray<Story.Story> = [
  replacesATinyPriorityFee(BigInt(0)),
  replacesATinyPriorityFee(BigInt(1)),
  countsNoTransactionBehindAGap
]

export const bor: ReadonlyArray<Story.Story> = [
  replacesATinyPriorityFeeBehindAGap(BigInt(1)),
  replacesAnAttemptUnderTheMinimumOfBor,
  landsWhatTheQueueDropped
]

export const nitro: ReadonlyArray<Story.Story> = [
  confirmsAtOnceOnNitro,
  landsBehindAGapOnNitro,
  replacesARefusedAttemptOnNitro,
  cannotCancelASequencedAttemptOnNitro
]

export const etherlink: ReadonlyArray<Story.Story> = [
  keepsTheFirstSubmittedOnEtherlink,
  cannotCancelAPendingAttemptOnEtherlink,
  landsBehindAGapOnEtherlink,
  landsBeyondTheSenderLimitOfEtherlink
]
