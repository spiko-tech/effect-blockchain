// The vocabulary of the stories only Stellar has, on the shared one: `make` gives the steps of
// `@effect-blockchain/workflow/test/stories/Story`, and the steps that read what a Stellar node answers and that keep
// a transaction in the queue of the validator. They run on the world of `utils/worlds.ts`.
import * as StellarSubmission from "@effect-blockchain/stellar/StellarSubmission"
import * as Core from "@effect-blockchain/workflow/test/stories/core/Story"
import * as Story from "@effect-blockchain/workflow/test/stories/Story"
import type * as World from "@effect-blockchain/workflow/test/stories/World"
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Worlds from "../utils/worlds.ts"

export type StellarStory = Core.Story<Worlds.Capability, World.World>

export const story: (
  name: string,
  options: { readonly requires?: ReadonlyArray<Worlds.Capability> | undefined },
  run: Effect.Effect<void, never, World.World | Scope.Scope>
) => StellarStory = Core.story

// what the adapter reads in a refusal of the node: the reason of its `StellarBroadcastError`
type Reason =
  | { readonly _tag: "TryAgainLater" | "InvalidNonce" }
  | { readonly _tag: "Refused"; readonly code: string; readonly operations?: ReadonlyArray<string> }

// The result codes of the operations of a transaction a story planned with a refused operation: the payments around
// it read as successes, as a validator stops at the first operation it refuses
export const operationsAround = (refused: string): ReadonlyArray<string> =>
  Array.from(
    { length: Worlds.OPERATIONS },
    (_, index) => index === Worlds.REFUSED_OPERATION ? refused : "paymentSuccess"
  )

const print = (answer: Worlds.NodeAnswer) =>
  [answer.status, answer.code, answer.feeCharged === undefined ? undefined : `asking for ${answer.feeCharged} stroops`]
    .filter((part) => part !== undefined).join(" ")

// `validity`: the ledgers after the latest one that bound an attempt of the story, 12 by default
export const make = Effect.fnUntraced(function*(
  options?: World.Options & { readonly validity?: number | undefined }
) {
  const shared = yield* (options?.validity === undefined
    ? Story.make(options)
    : Story.make(options).pipe(Effect.provideService(Worlds.Validity, options.validity)))
  const { observe, session, step } = shared.extension
  const node = Worlds.nodeOf(session)

  const attempt = (key: string, number: number) => {
    const found = session.attempts(key)[number - 1]
    if (found === undefined) throw new Error(`attempt ${number} of ${key} is not signed`)
    return observe(found)
  }
  const last = (key: string) => attempt(key, session.attempts(key).length)
  const activities = (key: string, prefix: string) =>
    session.activities.of(key).filter(({ name }) => name.startsWith(prefix))

  const given = {
    ...shared.given,
    // from this step on, and until the ledgers have room again or the story ends
    ledgersWithoutRoomForItsTransactions: () =>
      step("given", "ledgers that have no room for a transaction of the account: the validator queues it", node.hold),
    // The transaction of the key will carry a `createAccount` of its own source account among its payments: the node
    // answers `createAccountMalformed` when it receives it, whatever the ledger
    aTransactionWithAMalformedOperation: (key: string) =>
      step(
        "given",
        `a transaction of ${key} to come with an operation that is malformed: it creates its own source account`,
        node.plan(key, "Malformed")
      ),
    // The transaction of the key will carry a payment from another account, which only the signing account signs:
    // the node answers `opBadAuth` until that account makes the signing account one of its signers
    aTransactionWithAnOperationAnotherAccountMustAuthorize: (key: string) =>
      step(
        "given",
        `a transaction of ${key} to come with a payment from another account, which has not authorized its signer`,
        node.plan(key, "Unauthorized")
      ),
    // Only a fee bump takes the place of the transaction a validator queues: the rival is one, of the same
    // transaction, paid by another account
    aRivalFeeBumpQueuedInItsPlace: (key: string, fee: bigint) =>
      step(
        "given",
        `another account that wraps the transaction of ${key} in a fee bump of ${fee} stroops per operation`,
        Effect.gen(function*() {
          expect(yield* node.sendFeeBump(key, fee)).toStrictEqual({ status: "PENDING" })
        })
      )
  }

  const when = {
    ...shared.when,
    theLedgersHaveRoomAgain: () => step("when", "the ledgers have room again", node.letThrough),
    // A validator drops a transaction that entered none of 4 ledgers, and bans its hash for 10 more
    // (`TRANSACTION_QUEUE_TIMEOUT_LEDGERS` and `TRANSACTION_QUEUE_BAN_LEDGERS` in
    // https://github.com/stellar/stellar-core/blob/v30.0.0/src/herder/HerderImpl.cpp#L64): it then answers
    // `TRY_AGAIN_LATER` to the envelope it answered `DUPLICATE` to
    theValidatorDropsTheTransaction: (key: string) =>
      step(
        "when",
        `the validator leaves the transaction of ${key} out of 4 ledgers, drops it and bans its hash`,
        Effect.suspend(() => {
          const queued = last(key)
          return session.until(
            `the ban of ${queued.hash}`,
            Effect.map(node.send(queued), ({ status }) => status === "TRY_AGAIN_LATER")
          )
        })
      ),
    theOtherAccountAuthorizesTheSigner: () =>
      step("when", "a ledger makes the signing account a signer of the other account", node.authorize),
    // waits for the answer the node comes to give to the envelope, as a ban that ends
    theNodeComesToAnswer: (key: string, number: number, expected: Worlds.NodeAnswer) =>
      step(
        "when",
        `the node comes to answer ${print(expected)} to attempt ${number} of ${key}`,
        Effect.suspend(() => {
          const sent = attempt(key, number)
          return session.until(
            `${print(expected)} for ${sent.hash}`,
            Effect.map(node.send(sent), (answer) => print(answer) === print(expected))
          )
        })
      )
  }

  const then = {
    ...shared.then,
    // read once: the validator holds the last attempt, which is in no ledger
    theValidatorQueuesIt: (key: string) =>
      step(
        "then",
        `the validator queues the transaction of ${key}: the node answers DUPLICATE to it, and finds it in no ledger`,
        Effect.gen(function*() {
          const queued = last(key)
          expect(yield* node.send(queued)).toStrictEqual({ status: "DUPLICATE" })
          expect(yield* session.statusOf(queued)).toBe("NotFound")
        })
      ),
    // read once, after a ledger: the transaction is still queued, and the account did not move
    itIsLeftOutOfTheLedger: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is left out of the ledger for lack of room, and stays queued`,
        Effect.gen(function*() {
          const queued = last(key)
          expect(yield* node.send(queued)).toStrictEqual({ status: "DUPLICATE" })
          expect(yield* session.statusOf(queued)).toBe("NotFound")
          expect(yield* session.nextSequence).toBe(queued.sequence)
        })
      ),
    // what the node itself answers to the envelope of the attempt, read once
    theNodeAnswersToTheAttempt: (key: string, number: number, expected: Worlds.NodeAnswer) =>
      step(
        "then",
        `the node answers ${print(expected)} to attempt ${number} of ${key}`,
        Effect.gen(function*() {
          expect(yield* node.send(attempt(key, number))).toStrictEqual(expected)
        })
      ),
    // The broadcast of the adapter fails for the attempt with `reason`, and `StellarSubmission.isFinal` refuses the
    // error at the `broadcast` step: the workflow keeps observing the attempt
    theAdapterReadsARefusalThatIsNotFinal: (key: string, number: number, reason: Reason) =>
      step(
        "then",
        `the adapter reads ${
          "code" in reason ? reason.code : reason._tag
        } for attempt ${number} of ${key}, an error that is not final`,
        Effect.gen(function*() {
          const refusal = yield* node.refusal(attempt(key, number))
          expect(refusal).toMatchObject({ error: { _tag: "StellarBroadcastError", reason }, final: false })
        })
      ),
    // the node has the transaction in a ledger, whatever it answers to its envelope
    theAdapterReadsTheAttemptAsSent: (key: string, number: number) =>
      step(
        "then",
        `the adapter reads the broadcast of attempt ${number} of ${key} as a success`,
        Effect.gen(function*() {
          expect(yield* node.refusal(attempt(key, number))).toBeUndefined()
        })
      ),
    // The lease keeps a second execution from signing. Without it, the validator takes no other transaction of an
    // account it queues one for, at the same sequence number or at the next one
    theNodeTakesNoOtherTransactionOfTheAccount: (key: string) =>
      step(
        "then",
        `the node answers TRY_AGAIN_LATER to another transaction of the account, at the sequence number of ${key} and at the next one`,
        Effect.gen(function*() {
          expect(yield* node.sendAnother(key, "SameSequence")).toStrictEqual({ status: "TRY_AGAIN_LATER" })
          expect(yield* node.sendAnother(key, "NextSequence")).toStrictEqual({ status: "TRY_AGAIN_LATER" })
        })
      ),
    // Attempt `number` is a fee bump of the first attempt, which offers `fee` stroops in total
    theFeeBumpOffers: (key: string, number: number, fee: bigint) =>
      step(
        "then",
        `attempt ${number} of ${key} is a fee bump of its transaction that offers ${fee} stroops`,
        Effect.sync(() => {
          const bump = attempt(key, number)
          const raw: StellarSubmission.StellarSubmissionAttempt = node.raw(bump)
          expect(bump.fee).toBe(fee)
          expect(raw.inner).toBe(attempt(key, 1).hash)
          expect(raw.maxLedger).toBe(node.raw(attempt(key, 1)).maxLedger)
        })
      ),
    // A fee bump enters a ledger with the transaction it wraps: the node stores one transaction, which it finds under
    // the hash of the fee bump and under the hash of the transaction, and `observe` reads both attempts as confirmed
    theFeeBumpIsFoundUnderBothHashes: (key: string) =>
      step(
        "then",
        `the node finds the fee bump of ${key} under its hash and under the hash of the transaction it wraps`,
        Effect.gen(function*() {
          const inner = attempt(key, 1)
          const bump = last(key)
          const [underInner, underBump] = yield* Effect.all([node.transaction(inner.hash), node.transaction(bump.hash)])
          expect(underBump).toMatchObject({ status: "SUCCESS", feeBump: true })
          expect(underInner).toMatchObject({
            status: "SUCCESS",
            feeBump: true,
            ledger: "ledger" in underBump ? underBump.ledger : undefined,
            envelopeXdr: "envelopeXdr" in underBump ? underBump.envelopeXdr : undefined
          })
          expect(yield* Effect.forEach([inner, bump], session.statusOf)).toStrictEqual(["Confirmed", "Confirmed"])
        })
      ),
    // The broadcast activity of the attempt ended with the refusal of the node, its two retries included, and
    // `StellarSubmission.isFinal` refuses that error at the `broadcast` step. The answer is read in the journal of the
    // workflow: once the workflow signed again, the node answers for the new attempt it queues
    theNodeRefusesItsBroadcast: (key: string, number: number, reason: Reason) =>
      step(
        "then",
        `the node refuses the broadcast of attempt ${number} of ${key} with ${
          "code" in reason ? reason.code : reason._tag
        }, an error that is not final`,
        Effect.gen(function*() {
          yield* session.until(
            `the end of the broadcast of attempt ${number} of ${key}`,
            Effect.sync(() => activities(key, `broadcast/${number}/`).some(({ ended }) => ended))
          )
          attempt(key, number)
          const [result] = activities(key, `broadcast/${number}/`).map(({ result }) => result)
          expect(result).toMatchObject({ _tag: "StepFailed", error: { _tag: "StellarBroadcastError", reason } })
          const { error } = result as { readonly error: StellarSubmission.StellarSubmissionError }
          expect(StellarSubmission.isFinal(error, "broadcast")).toBe(false)
        })
      ),
    // The one broadcast of the attempt ended with the refusal of the node, which `StellarSubmission.isFinal` accepts
    // at the `broadcast` step: the adapter sent one request and the workflow retried nothing. The node answers the
    // same to the envelope afterwards, as it never banned it
    theNodeRefusedItsOnlyBroadcastForGood: (key: string, number: number, reason: Reason, answer: Worlds.NodeAnswer) =>
      step(
        "then",
        `the node refused the only broadcast of attempt ${number} of ${key} with ${
          "code" in reason ? [reason.code, ...(reason.operations ?? [])].join(" ") : reason._tag
        }, an error that is final`,
        Effect.gen(function*() {
          const refused = attempt(key, number)
          expect(session.attempts(key)).toHaveLength(number)
          const results = activities(key, `broadcast/${number}/`).map(({ ended, result }) => ({ ended, result }))
          expect(results).toMatchObject([
            { ended: true, result: { _tag: "StepFailed", error: { _tag: "StellarBroadcastError", reason } } }
          ])
          const { error } = results[0]!.result as { readonly error: StellarSubmission.StellarSubmissionError }
          expect(StellarSubmission.isFinal(error, "broadcast")).toBe(true)
          expect(node.broadcasts(refused)).toBe(1)
          expect(activities(key, "rebroadcast/")).toStrictEqual([])
          expect(activities(key, "replace/")).toStrictEqual([])
          expect(yield* node.send(refused)).toStrictEqual(answer)
        })
      ),
    // After an expiry whose attempt was never announced: the workflow signs again at the same sequence number, with a
    // later `maxLedger`, and announces that attempt
    aNewAttemptWithALaterBoundIsSent: (key: string) =>
      step(
        "then",
        `a new attempt of ${key} is signed at the same sequence number with a later bound, and sent to the node`,
        Effect.gen(function*() {
          yield* session.until(
            `the Broadcast event of ${key}`,
            Effect.sync(() => session.events(key).some((event) => event._tag === "Broadcast"))
          )
          expect(session.attempts(key)).toHaveLength(2)
          const [expired, again] = [node.raw(attempt(key, 1)), node.raw(attempt(key, 2))]
          expect(again.sequence).toBe(expired.sequence)
          expect(again.maxLedger).toBeGreaterThan(expired.maxLedger)
          expect(again.inner).toBeUndefined()
          expect(session.events(key).filter((event) => event._tag === "Broadcast")).toMatchObject([
            { hash: again.hash, attempt: 2 }
          ])
        })
      ),
    // both attempts offer the same fee: the one signed after an expiry is no replacement
    theAttemptsOfferTheSameFee: (key: string) =>
      step(
        "then",
        `every attempt of ${key} offers the same fee`,
        Effect.sync(() => {
          const fees = session.attempts(key).map(({ fee }) => fee)
          expect(fees.length).toBeGreaterThan(1)
          expect(new Set(fees).size).toBe(1)
        })
      ),
    // Rebroadcasts of the only attempt of the key failed while the node banned its hash, and a later one succeeded:
    // the workflow sends it again every `rebroadcastAfter`, and the node answers `PENDING` once the ban is over
    itIsSentAgainUntilTheNodeTakesIt: (key: string) =>
      step(
        "then",
        `the transaction of ${key} is sent again every rebroadcastAfter, until the node takes it`,
        Effect.gen(function*() {
          const tags = () =>
            activities(key, "rebroadcast/").flatMap(({ ended, result }) =>
              ended && typeof result === "object" && result !== null && "_tag" in result ? [result._tag] : []
            )
          yield* session.until(
            `a rebroadcast of ${key} that succeeds after one that failed`,
            Effect.sync(() =>
              tags().lastIndexOf("Done") > tags().indexOf("StepFailed") && tags().includes("StepFailed")
            )
          )
          expect(session.attempts(key)).toHaveLength(1)
        })
      )
  }

  return {
    ...shared,
    given,
    when,
    // an object of steps, not a function: the cursor is no thenable
    // oxlint-disable-next-line unicorn/no-thenable
    then
  }
})
