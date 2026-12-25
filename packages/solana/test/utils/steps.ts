// The steps only a Solana node can take, next to the shared vocabulary of the workflow package: `make` opens a
// session of the world of `worlds.ts` and answers the shared steps with these ones added to each group.
import * as Submission from "@effect-blockchain/core/Submission"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import * as Story from "@effect-blockchain/workflow/test/stories/Story"
import type * as World from "@effect-blockchain/workflow/test/stories/World"
import { expect } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { generate, transfer } from "./validator.ts"
import * as Worlds from "./worlds.ts"

// the fee of a transaction with one signature and no priority fee, in lamports
const BASE_FEE = BigInt(5000)
// The slots the validator produces while the second node is stopped. The node replays them in order when it runs
// again, and asks the validator for the ones its socket did not keep: about a second, against the few milliseconds
// of a read
const LAG = BigInt(64)

export const story: (
  name: string,
  options: { readonly requires?: ReadonlyArray<Worlds.Capability> | undefined },
  run: Worlds.Story["run"]
) => Worlds.Story = (name, options, run) => ({ name, requires: options.requires ?? [], run })

export const make = Effect.fnUntraced(function*(options?: World.Options) {
  const steps = yield* Story.make(options)
  const { observe, session, step } = steps.extension
  const node = Worlds.nodeOf(session)
  const validator = {
    rpc: Context.get(node.validator, SolanaRpc.SolanaRpc),
    relayer: Context.get(node.validator, SolanaRelayer.SolanaRelayer)
  }

  const need = (capability: Worlds.Capability) =>
    node.capabilities.has(capability)
      ? Effect.void
      : Effect.die(new Error(`the world lacks ${capability}: the story must list it in \`requires\``))
  const secondNode = Effect.suspend(() =>
    node.second === undefined ? Effect.die(new Error("the world has no second node")) : Effect.succeed({
      ...node.second,
      rpc: Context.get(node.second.chain, SolanaRpc.SolanaRpc),
      relayer: Context.get(node.second.chain, SolanaRelayer.SolanaRelayer)
    })
  )
  const seeded = Effect.flatMap(
    secondNode,
    ({ seed }) => seed === undefined ? Effect.die(new Error("the world has no seed file")) : Effect.succeed(seed)
  )

  const attemptsOf = (key: string) => {
    const attempts = session.attempts(key).map(node.raw)
    const [first] = attempts
    if (first === undefined) throw new Error(`no attempt was signed for ${key}`)
    return [first, ...attempts.slice(1)] as const
  }
  const firstOf = (key: string) => attemptsOf(key)[0]
  // the finalized balance of the account every transfer of the story pays
  const received = Effect.map(Effect.orDie(validator.rpc.getBalance({ address: node.recipient })), ({ value }) => value)
  const head = Effect.orDie(validator.rpc.getSlot({ commitment: "confirmed" }))
  // the status of one transaction as a node answers it, without the adapter
  const statusOn = (
    rpc: SolanaRpc.SolanaRpc["Service"],
    attempt: SolanaSubmission.SolanaAttempt,
    searchTransactionHistory: boolean
  ) =>
    Effect.orDie(rpc.getSignatureStatuses({ signatures: [attempt.hash], searchTransactionHistory })).pipe(
      Effect.map(({ slot, value }) => ({ slot, status: value[0] ?? null }))
    )
  // what the adapter of the account answers when it is asked for one more transaction of the key
  const signsNothing = (key: string) =>
    Effect.gen(function*() {
      const payload = node.payloadOf(key)
      const previous = attemptsOf(key)
      const prepared = yield* node.submission.prepare(payload)
      const signed = yield* Effect.flip(node.submission.sign({ payload, prepared, sequence: undefined, previous }))
      const replaced = yield* Effect.flip(
        node.submission.replace({ payload, prepared, attempts: previous, policy: node.policy })
      )
      return { signed, replaced }
    }).pipe(Effect.provide(node.validator), Effect.orDie)
  // what the node answers to the simulation of the preflight of a broadcast
  const preflight = (attempt: SolanaSubmission.SolanaAttempt) =>
    Effect.orDie(validator.rpc.simulateTransaction({
      transaction: attempt.signed,
      commitment: "confirmed",
      sigVerify: true
    })).pipe(Effect.map(({ err }) => err))

  const given = {
    ...steps.given,
    // a status read of the workflow waits: the workflow reads its signals, and learns nothing of the chain
    anEndpointThatAnswersNoStatusRead: () =>
      step("given", "an endpoint that answers no status read of the workflow", node.observations.hold),
    // Every lamport of the account leaves it in a transfer that pays the base fee alone: an attempt signed before
    // can no longer pay its fee
    aFeePayerLeftWithoutFunds: () =>
      step(
        "given",
        "a fee payer whose account was emptied after it signed",
        Effect.gen(function*() {
          const { address } = node.signer
          // the airdrop is confirmed: its lamports are read once it is finalized
          yield* session.until(
            "the finalized balance of the fee payer",
            Effect.map(Effect.orDie(validator.rpc.getBalance({ address })), ({ value }) => value > BigInt(0))
          )
          const { value } = yield* Effect.orDie(validator.rpc.getBalance({ address }))
          const elsewhere = (yield* Effect.orDie(generate)).address
          const emptying = yield* Effect.orDie(validator.relayer.sign({
            signer: node.signer,
            instructions: [transfer(address, elsewhere, value - BASE_FEE)],
            computeUnitLimit: 1000,
            fees: { computeUnitPrice: BigInt(0) }
          }))
          yield* Effect.orDie(validator.relayer.broadcast(emptying))
          yield* session.until(
            "the transfer that empties the fee payer",
            Effect.map(
              Effect.orDie(validator.relayer.fetchTransactionStatus(emptying)),
              ({ _tag }) => _tag === "Confirmed"
            )
          )
          expect((yield* Effect.orDie(validator.rpc.getBalance({ address }))).value).toBe(BigInt(0))
        })
      ),
    // the transfer of the seed file: the validator holds it, and the ledger of the second node starts after it
    aTransferThatLandedBeforeTheLedgerOfTheSecondNode: () =>
      step(
        "given",
        "a transfer that landed before the ledger of the second node starts",
        Effect.gen(function*() {
          yield* need("PartialLedgerNode")
          const { rpc } = yield* secondNode
          const seed = yield* seeded
          expect(yield* Effect.orDie(validator.relayer.fetchTransactionStatus(seed))).toMatchObject({
            _tag: "Confirmed"
          })
          const lowest = yield* Effect.orDie(Effect.all([rpc.getFirstAvailableBlock, rpc.minimumLedgerSlot]))
          expect(lowest[0] > seed.blockhashSlot || lowest[1] > seed.blockhashSlot).toBe(true)
        })
      ),
    // The node stops, and the validator produces LAG slots before the story goes on: what lands next is that far
    // from the last slot the node replayed
    theSecondNodeStoppedWhileTheChainGoesOn: () =>
      step(
        "given",
        `the second node stopped, and the validator ${LAG} slots ahead of it`,
        Effect.gen(function*() {
          yield* need("PausableNode")
          const { pause } = yield* secondNode
          yield* pause
          const stopped = yield* head
          yield* session.until(
            `slot ${stopped + LAG} of the validator`,
            Effect.map(head, (slot) => slot >= stopped + LAG)
          )
        })
      )
  }

  // what the second node answered to the reads it found waiting when it ran again
  let behind: {
    readonly read: SolanaRelayer.SolanaTransactionStatus
    readonly slot: bigint
    readonly status: unknown
  } | undefined

  // an attempt signed for the second node after its ledger starts, and sent to no node
  let unsent: SolanaSubmission.SolanaAttempt | undefined

  const when = {
    ...steps.when,
    theEndpointAnswersAgain: () =>
      step("when", "the endpoint answers the status reads again", node.observations.release),
    // the node answers the signature of a transaction it sends to the leader without simulating it
    theNodeTakesItWithoutAPreflight: (key: string) =>
      step(
        "when",
        `the node takes the transaction of ${key} without a preflight`,
        Effect.gen(function*() {
          const attempt = firstOf(key)
          const answered = yield* Effect.orDie(
            validator.rpc.sendTransaction({ transaction: attempt.signed, skipPreflight: true })
          )
          expect(answered).toBe(attempt.hash)
        })
      ),
    // a finalized block is above the last valid block height of the attempt, which is in a block
    theBlockhashOfItsAttemptExpires: (key: string) =>
      step(
        "when",
        `the blockhash of the attempt of ${key} expires`,
        Effect.suspend(() => {
          const { lastValidBlockHeight } = firstOf(key)
          return session.until(
            `a finalized block above the last valid block height of ${key}`,
            Effect.orDie(validator.rpc.getBlockHeight({ commitment: "finalized" })).pipe(
              Effect.map((height) => height > lastValidBlockHeight)
            )
          )
        })
      ),
    // The status cache of a node holds the transactions of its last 300 rooted slots (`MAX_CACHE_ENTRIES` in
    // https://github.com/anza-xyz/agave/blob/v3.1.10/runtime/src/status_cache.rs): past them, a status is read from
    // the transaction history alone
    theStatusCacheForgetsIt: (key: string) =>
      step(
        "when",
        `the status cache of the node no longer holds the transaction of ${key}`,
        Effect.suspend(() =>
          session.until(
            `a status read without history that does not know ${key}`,
            Effect.map(statusOn(validator.rpc, firstOf(key), false), ({ status }) => status === null)
          )
        )
      ),
    theSecondNodeNoLongerKnowsIt: () =>
      step(
        "when",
        "the status cache of the second node no longer holds the transfer",
        Effect.gen(function*() {
          yield* need("PartialLedgerNode")
          const { rpc } = yield* secondNode
          const seed = yield* seeded
          yield* session.until(
            "a status read of the second node that does not know the transfer",
            Effect.map(statusOn(rpc, seed, true), ({ status }) => status === null)
          )
        })
      ),
    // The blockhash is read on the second node, at a slot its ledger holds. `prepare` simulates on the validator: the
    // second node may not have replayed the funding of the account yet
    anAttemptIsSignedOnTheSecondNodeAndNeverSent: () =>
      step(
        "when",
        "an attempt is signed with a blockhash of the second node, and never sent",
        Effect.gen(function*() {
          yield* need("PartialLedgerNode")
          const { chain } = yield* secondNode
          const payload = node.payloadOf("never sent")
          const prepared = yield* node.submission.prepare(payload).pipe(Effect.provide(node.validator), Effect.orDie)
          unsent = yield* node.submission.sign({ payload, prepared, sequence: undefined, previous: [] }).pipe(
            Effect.provide(chain),
            Effect.orDie
          )
        })
      ),
    // The reads are sent while the node is stopped: it answers them as soon as it runs, from the last slot it
    // replayed, before it replays the first of the slots it missed
    theSecondNodeRunsAgainWithReadsWaiting: (key: string) =>
      step(
        "when",
        `the second node runs again, with reads of the transaction of ${key} waiting for it`,
        Effect.gen(function*() {
          yield* need("PausableNode")
          const { relayer, resume, rpc } = yield* secondNode
          const attempt = firstOf(key)
          const [read, { slot, status }] = yield* Effect.all([
            Effect.orDie(relayer.fetchTransactionStatus(attempt)),
            statusOn(rpc, attempt, true),
            Effect.andThen(Effect.sleep("250 millis"), resume)
          ], { concurrency: "unbounded" })
          behind = { read, slot, status }
        })
      )
  }

  const then = {
    ...steps.then,
    // The workflow announced a replacement: an attempt with a later expiry that pays more, signed while the endpoint
    // answered no status read to the workflow, so `replace` alone read that the attempt before it expired
    aReplacementWithANewBlockhashIsSent: (key: string) =>
      step(
        "then",
        `a replacement of ${key} with a new blockhash and a higher compute unit price is sent to the node`,
        Effect.gen(function*() {
          yield* session.until(
            `the Replaced event of ${key}`,
            Effect.sync(() => session.events(key).some((event) => event._tag === "Replaced"))
          )
          const [replaced, replacement, ...others] = attemptsOf(key)
          if (replacement === undefined) return yield* Effect.die(new Error(`${key} has one attempt`))
          expect(others).toStrictEqual([])
          session.attempts(key).forEach(observe)
          expect(replacement.lastValidBlockHeight).toBeGreaterThan(replaced.lastValidBlockHeight)
          expect(replacement.blockhashSlot).toBeGreaterThan(replaced.blockhashSlot)
          expect(replacement.computeUnitPrice).toBe(
            yield* Effect.orDie(Submission.bumpFee(replaced.computeUnitPrice, node.policy))
          )
          expect(replacement.computeUnitPrice).toBeGreaterThan(replaced.computeUnitPrice)
          expect(session.events(key).find((event) => event._tag === "Replaced")).toMatchObject({
            hash: replacement.hash,
            replaced: replaced.hash
          })
          expect(session.events(key).map((event) => event._tag)).not.toContain("Expired")
        })
      ),
    // the node proves that the first attempt can no longer land, and the account paid received one transfer or none
    theOriginalNeverLands: (key: string, transfers: 0 | 1) =>
      step(
        "then",
        `the original transaction of ${key} is expired, and ${transfers} transfer of ${key} was paid`,
        Effect.gen(function*() {
          expect(yield* Effect.orDie(validator.relayer.fetchTransactionStatus(firstOf(key)))).toStrictEqual({
            _tag: "Expired"
          })
          expect(yield* received).toBe(BigInt(transfers) * node.amountOf(key))
        })
      ),
    exactlyOneTransferWasPaid: (key: string) =>
      step(
        "then",
        `one transfer of ${key} was paid, and no more`,
        Effect.gen(function*() {
          expect(yield* received).toBe(node.amountOf(key))
        })
      ),
    // `sign` names the attempt that is not expired with its status, and `replace` answers `NotReplaceableYet`. The
    // error of `sign` is final once that attempt is finalized
    theAdapterSignsNothingMore: (key: string, status: "NotFound" | "Confirmed") =>
      step(
        "then",
        `the adapter signs nothing more for ${key}, whose attempt is ${status}`,
        Effect.gen(function*() {
          const { replaced, signed } = yield* signsNothing(key)
          expect(signed).toMatchObject({ _tag: "SolanaAttemptNotExpired", hash: firstOf(key).hash, status })
          expect(SolanaSubmission.isFinal(signed, "sign")).toBe(status === "Confirmed")
          expect(replaced).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "NotReplaceableYet" } })
          expect(session.attempts(key)).toHaveLength(1)
        })
      ),
    // what the node itself answers to the preflight of the attempt, which the adapter reads as a success or not
    thePreflightAnswers: (key: string, expected: "AlreadyProcessed" | "BlockhashNotFound") =>
      step(
        "then",
        `the preflight of the node answers ${expected} for the attempt of ${key}`,
        Effect.gen(function*() {
          expect(yield* preflight(firstOf(key))).toBe(expected)
        })
      ),
    theNodeDoesNotKnowIt: (key: string) =>
      step(
        "then",
        `the node knows no transaction of ${key}, in its status cache and in its history`,
        Effect.gen(function*() {
          const attempt = firstOf(key)
          expect((yield* statusOn(validator.rpc, attempt, false)).status).toBeNull()
          expect((yield* statusOn(validator.rpc, attempt, true)).status).toBeNull()
        })
      ),
    theStatusCacheKnowsIt: (key: string) =>
      step(
        "then",
        `the status cache of the node holds the transaction of ${key}`,
        Effect.gen(function*() {
          expect((yield* statusOn(validator.rpc, firstOf(key), false)).status).toMatchObject({
            confirmationStatus: "finalized"
          })
        })
      ),
    // A status read without the history does not know the transaction, a read with it does, and the adapter reads
    // with it
    itIsFoundInTheHistoryAlone: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is found in the transaction history alone, where the adapter reads it`,
        Effect.gen(function*() {
          const attempt = firstOf(key)
          const cached = yield* statusOn(validator.rpc, attempt, false)
          const stored = yield* statusOn(validator.rpc, attempt, true)
          expect(cached.status).toBeNull()
          expect(stored.status).toMatchObject({ err: null, confirmationStatus: "finalized" })
          // the 300 rooted slots of the status cache
          expect(cached.slot - (stored.status?.slot ?? cached.slot)).toBeGreaterThanOrEqual(BigInt(300))
          expect(yield* session.statusOf(session.attempts(key)[0]!)).toBe("Confirmed")
        })
      ),
    // The adapter answered `Included` for the block the hooks were told, and the finalized slot read right after
    // that answer was below the block: a fork could still drop it
    itsBlockIsNotFinalizedYet: (key: string) =>
      step(
        "then",
        `the block that includes the transaction of ${key} was not finalized when the hooks were told`,
        Effect.gen(function*() {
          yield* need("ConfirmedBeforeFinalized")
          const told = session.events(key).find((event) => event._tag === "Included")
          const answer = node.included().find(({ hash }) => hash === firstOf(key).hash)
          expect(answer).toBeDefined()
          expect(told).toMatchObject({ hash: answer?.hash, block: answer?.block })
          expect(answer?.finalized).toBeLessThan(answer?.block ?? BigInt(0))
        })
      ),
    itsBlockIsFinalized: (key: string) =>
      step(
        "then",
        `the block the outcome of ${key} names is finalized`,
        Effect.gen(function*() {
          const outcome = yield* session.outcome(key)
          const finalized = yield* Effect.orDie(validator.rpc.getSlot({ commitment: "finalized" }))
          expect(outcome).toMatchObject({ _tag: "Confirmed", block: expect.any(BigInt) })
          if (outcome._tag === "Confirmed") expect(outcome.block).toBeLessThanOrEqual(finalized)
        })
      ),
    // The window of the transfer is closed on the second node, which does not know it and whose ledger starts after
    // it: the adapter reads `NotFound` there, and signs nothing. On an endpoint that answered `Expired`, the
    // workflow would sign the transfer a second time
    theSecondNodeDoesNotProveItExpired: () =>
      step(
        "then",
        "the adapter reads the transfer as NotFound on the second node, and never as Expired",
        Effect.gen(function*() {
          yield* need("PartialLedgerNode")
          const { chain, relayer, rpc } = yield* secondNode
          const seed = yield* seeded
          const finalized = yield* Effect.orDie(rpc.getEpochInfo({ commitment: "finalized" }))
          expect(finalized.blockHeight).toBeGreaterThan(seed.lastValidBlockHeight)
          expect((yield* statusOn(rpc, seed, false)).status).toBeNull()
          expect((yield* statusOn(rpc, seed, true)).status).toBeNull()
          const retained = yield* Effect.orDie(rpc.getRetainedSignatureStatus({ signature: seed.hash }))
          expect(retained.value).toBeNull()
          expect(retained.lowestSlot).toBeGreaterThan(seed.blockhashSlot)
          expect(yield* Effect.orDie(relayer.fetchTransactionStatus(seed))).toStrictEqual({ _tag: "NotFound" })
          const payload = node.payloadOf("seed")
          const observation = yield* node.submission.observe({ payload, attempts: [seed], sequence: undefined }).pipe(
            Effect.provide(chain),
            Effect.orDie
          )
          expect(observation).toStrictEqual({ _tag: "NotFound" })
          // without the slot of its blockhash, the same read is the false proof the adapter guards against
          expect(
            yield* Effect.orDie(relayer.fetchTransactionStatus({ ...seed, blockhashSlot: undefined }))
          ).toStrictEqual({ _tag: "Expired" })
        })
      ),
    theValidatorReadsItAsConfirmed: () =>
      step(
        "then",
        "the validator, whose ledger holds the transfer, reads it as Confirmed",
        Effect.gen(function*() {
          const seed = yield* seeded
          expect(yield* Effect.orDie(validator.relayer.fetchTransactionStatus(seed))).toMatchObject({
            _tag: "Confirmed"
          })
        })
      ),
    // the second node holds every slot of the window of this attempt: it proves the expiry
    theSecondNodeProvesTheUnsentAttemptExpired: () =>
      step(
        "then",
        "the second node proves that the attempt signed on it expired",
        Effect.gen(function*() {
          yield* need("PartialLedgerNode")
          const { relayer } = yield* secondNode
          const attempt = unsent
          if (attempt === undefined) return yield* Effect.die(new Error("no attempt was signed on the second node"))
          yield* session.until(
            "the expiry of the attempt signed on the second node",
            Effect.map(Effect.orDie(relayer.fetchTransactionStatus(attempt)), ({ _tag }) => _tag === "Expired")
          )
          expect(yield* Effect.orDie(validator.relayer.fetchTransactionStatus(attempt))).toStrictEqual({
            _tag: "Expired"
          })
        })
      ),
    // The adapter reads the node first, then the node is asked for the slot it answers at: that slot is below the
    // block of the transaction, so the read of the adapter was too
    // the raw answer carries the slot the node read at: below the block of the transaction, so the node was behind
    theSecondNodeBehindTheChainReadNotFound: (key: string) =>
      step(
        "then",
        `the second node, behind the block of ${key}, read its transaction as NotFound`,
        Effect.gen(function*() {
          const outcome = yield* session.outcome(key)
          if (outcome._tag !== "Confirmed") return yield* Effect.die(new Error(`${key} is not confirmed`))
          if (behind === undefined) return yield* Effect.die(new Error("the second node was read in no step"))
          expect(behind.slot).toBeLessThan(outcome.block)
          expect(behind.status).toBeNull()
          expect(behind.read).toStrictEqual({ _tag: "NotFound" })
        })
      ),
    theSecondNodeReadsItAsConfirmed: (key: string) =>
      step(
        "then",
        `the second node reads the transaction of ${key} as Confirmed once it caught up`,
        Effect.gen(function*() {
          yield* need("PausableNode")
          const { relayer } = yield* secondNode
          const attempt = firstOf(key)
          yield* session.until(
            `the transaction of ${key} on the second node`,
            Effect.map(Effect.orDie(relayer.fetchTransactionStatus(attempt)), ({ _tag }) => _tag === "Confirmed")
          )
        })
      )
  }

  // oxlint-disable-next-line unicorn/no-thenable
  return { ...steps, given, when, then }
})
