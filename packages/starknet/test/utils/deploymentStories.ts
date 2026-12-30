// Stories of `StarknetSubmission.makeDeployAccount`: the `DEPLOY_ACCOUNT` of an address that has no contract, and the
// first transaction of the account it deploys. The key `deployment` sends the deployment, and any other key a transfer
// of the account: see `openDeployment` in `worlds.ts`.
import * as Story from "@effect-blockchain/workflow/test/stories/Story"
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Worlds from "./worlds.ts"

// the steps of these stories alone
const steps = ({ extension: { observe, session, step } }: Story.Steps) => ({
  theAddressHoldsWhatPaysForItsDeployment: () =>
    step("given", "an address that has no contract and holds what pays for its deployment", Worlds.deployment().fund),
  theAddressReceivesWhatPaysForItsDeployment: () =>
    step("when", "the address receives what pays for its deployment", Worlds.deployment().fund),
  // the nonce of an address moves from 0 to 1 when its `DEPLOY_ACCOUNT` lands, and by nothing else
  theAddressHasNoContract: () =>
    step(
      "then",
      "the address has no contract: its nonce is 0",
      Effect.gen(function*() {
        expect(yield* session.nextSequence).toBe(BigInt(0))
      })
    ),
  theAccountIsDeployedBy: (key: string) =>
    step(
      "then",
      `the account is deployed by the transaction of ${key}, signed at the nonce 0`,
      Effect.gen(function*() {
        const [attempt] = session.attempts(key)
        expect(attempt?.sequence).toBe(BigInt(0))
        expect(yield* session.statusOf(observe(attempt!))).toBe("Confirmed")
        expect(yield* session.nextSequence).toBeGreaterThan(BigInt(0))
      })
    ),
  theNextNonceOfTheAccountIs: (nonce: number) =>
    step(
      "then",
      `the next nonce of the account is ${nonce}`,
      Effect.gen(function*() {
        expect(yield* session.nextSequence).toBe(BigInt(nonce))
      })
    ),
  theNodeRefusedItForItsBalanceOnly: () =>
    step(
      "then",
      "the node refused every broadcast for the balance of the address",
      Effect.sync(() => {
        expect(Worlds.refusals().length).toBeGreaterThan(0)
        expect(new Set(Worlds.refusals())).toStrictEqual(new Set(["InsufficientFunds"]))
      })
    ),
  signingItAgainGivesTheSameHash: (key: string) =>
    step(
      "then",
      `signing the deployment of ${key} again gives the hash of its attempt`,
      Effect.gen(function*() {
        const [attempt] = session.attempts(key)
        expect(yield* Worlds.deployment().signAgain(key)).toBe(observe(attempt!).hash)
      })
    ),
  theOutcomeNamesTheDeploymentThatLanded: (key: string) =>
    step(
      "then",
      `the outcome of ${key} names the deployment that landed, which is none of its attempts`,
      Effect.gen(function*() {
        const outcome = yield* session.outcome(key)
        expect(outcome).toMatchObject({ _tag: "SequenceTaken", usedBy: expect.any(String) })
        expect(yield* session.nextSequence).toBe(BigInt(1))
      })
    ),
  itIsSentOnceTheAccountIsDeployed: (key: string) =>
    step(
      "then",
      `the transaction of ${key} is sent to the node`,
      session.until(
        `the Broadcast event of ${key}`,
        Effect.sync(() => session.events(key).some((event) => event._tag === "Broadcast"))
      )
    )
})

export const deploysAnAccount = Story.story(
  "deploys an account: the DEPLOY_ACCOUNT of its address lands at the nonce 0",
  { requires: ["Sequences", "ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    const own = steps(story)
    yield* own.theAddressHoldsWhatPaysForItsDeployment()
    yield* own.theAddressHasNoContract()
    yield* given.aTransactionPendingInThePool("deployment")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("deployment")
    yield* own.theAccountIsDeployedBy("deployment")
    yield* own.theNextNonceOfTheAccountIs(1)
    yield* then.theHooksWereToldBesideInclusions("deployment", ["Prepared", "Signed", "Broadcast", "Confirmed"])
    expect(Worlds.refusals()).toStrictEqual([])
  })
)

// Two executions on one lane: the sequencer gives 0 to the deployment and 1 to the transfer. A node estimates the
// transfer once it has executed the deployment, in a block or in the one it builds: the transfer then lands in the
// block of the deployment or in the next one
export const sendsTheFirstTransactionAfterTheDeployment = Story.story(
  "sends the first transaction of an account after its deployment, as two executions in the order of their nonces",
  { requires: ["Sequences", "ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    const own = steps(story)
    yield* own.theAddressHoldsWhatPaysForItsDeployment()
    yield* given.aTransactionPendingInThePool("deployment")
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("deployment")
    yield* own.theAccountIsDeployedBy("deployment")
    yield* own.itIsSentOnceTheAccountIsDeployed("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theyUseConsecutiveSequences("deployment", "payment-1")
    yield* own.theNextNonceOfTheAccountIs(2)
    expect(Worlds.refusals()).toStrictEqual([])
  })
)

export const rejectsTheDeploymentOfADeployedAccount = Story.story(
  "rejects the deployment of an account that is already deployed, before any signature",
  { requires: ["Sequences", "ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    const own = steps(story)
    yield* own.theAddressHoldsWhatPaysForItsDeployment()
    yield* given.aTransactionPendingInThePool("deployment")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("deployment")
    yield* when.aTransactionIsSubmitted("deployment-again")
    yield* then.itIsRejectedBeforeAnySignature("deployment-again")
    // the account sends its next transaction at the nonce 1
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* own.itIsSentOnceTheAccountIsDeployed("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theyUseConsecutiveSequences("deployment", "payment-1")
  })
)

// `prepare` computes the address before any request: nothing is estimated, allocated or signed
export const rejectsAPayloadThatDeploysElsewhere = Story.story(
  "rejects a deployment whose payload deploys at another address than the one of the signer",
  { requires: ["FailAtPrepare"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { then, when } = story
    yield* when.aTransactionThatCannotBePreparedIsSubmitted("deployment")
    yield* then.itIsRejectedBeforeAnySignature("deployment")
    yield* steps(story).theAddressHasNoContract()
    expect(Worlds.refusals()).toStrictEqual([])
  })
)

export const endsWhenAnotherProcessDeploysTheAccount = Story.story(
  "ends with SequenceTaken when another process deploys the account after the signature",
  { requires: ["Sequences", "ForeignTransaction", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    const own = steps(story)
    yield* own.theAddressHoldsWhatPaysForItsDeployment()
    yield* given.aTransactionThatNeverReachesTheNode("deployment")
    yield* when.anotherTransactionUsesTheSequenceOf("deployment")
    yield* then.itEndsWithItsSequenceTaken("deployment")
    yield* own.theOutcomeNamesTheDeploymentThatLanded("deployment")
    yield* then.theOriginalIsNeverMined("deployment")
    yield* then.theHooksWereTold("deployment", ["Prepared", "Signed", "Broadcast", "SequenceTaken"])
  })
)

// `prepare` estimates an unsigned transaction, which pays nothing: the node refuses the broadcast alone. The refusal
// is not final, so the workflow sends the same attempt again `rebroadcastAfter` later
export const waitsForTheFundsOfTheAddress = Story.story(
  "sends the deployment of an address that holds nothing again until the address is funded, and it lands",
  { requires: ["Sequences", "ManualBlocks"] },
  Effect.gen(function*() {
    const story = yield* Story.make({ policy: { rebroadcastAfter: "400 millis" } })
    const { then, when } = story
    const own = steps(story)
    yield* when.aTransactionIsSubmitted("deployment")
    yield* then.theBroadcastGaveUp("deployment")
    yield* own.theNodeRefusedItForItsBalanceOnly()
    yield* own.theAddressHasNoContract()
    yield* own.theAddressReceivesWhatPaysForItsDeployment()
    yield* then.itIsSentAgainAfterRebroadcastAfter("deployment")
    yield* then.itIsSentToTheNode("deployment")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("deployment")
    yield* own.theAccountIsDeployedBy("deployment")
    yield* own.theNodeRefusedItForItsBalanceOnly()
  })
)

export const signsTheSameDeploymentForTheSameKey = Story.story(
  "runs one execution for a key submitted twice, and signs the same hash from the same payload and fees",
  { requires: ["Sequences", "ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    const own = steps(story)
    yield* own.theAddressHoldsWhatPaysForItsDeployment()
    yield* given.aTransactionPendingInThePool("deployment")
    yield* when.aTransactionIsSubmittedAgain("deployment")
    yield* own.signingItAgainGivesTheSameHash("deployment")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("deployment")
    yield* then.theHooksWereToldBesideInclusions("deployment", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

// The mempool keys a transaction by its address and its nonce, whatever its type: a `DEPLOY_ACCOUNT` that pays more
// replaces the one that waits
export const replacesADeploymentThatWaits = Story.story(
  "replaces a deployment that waits in the mempool by the same deployment with higher fees",
  { requires: ["Sequences", "ManualBlocks", "VisiblePool", "ReplaceByFee"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    const own = steps(story)
    yield* own.theAddressHoldsWhatPaysForItsDeployment()
    yield* given.aTransactionPendingInThePool("deployment")
    yield* when.theFeeIsBumped("deployment")
    yield* then.aReplacementIsPendingInThePool("deployment")
    yield* when.aBlockIsProduced()
    yield* then.theReplacementIsMined("deployment")
    yield* then.oneHashPerSequenceIsStored("deployment")
    yield* then.theHooksWereToldBesideInclusions("deployment", [
      "Prepared",
      "Signed",
      "Broadcast",
      "Signed",
      "Replaced",
      "Confirmed"
    ])
  })
)

// A deployment has no filler: a cancelled one that was never sent gives its nonce back
export const givesTheNonceBackWhenCancelledBeforeItsBroadcast = Story.story(
  "gives the nonce 0 back when a deployment is cancelled before its broadcast, and the next deployment uses it",
  { requires: ["Sequences", "ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    const own = steps(story)
    yield* own.theAddressHoldsWhatPaysForItsDeployment()
    yield* given.anExecutionHeldBeforeItsBroadcast("deployment-1")
    yield* when.theExecutionIsCancelled("deployment-1")
    yield* when.theHeldExecutionIsReleased("deployment-1")
    yield* then.itEndsCancelledWithoutAFiller("deployment-1", "Released")
    yield* given.aTransactionPendingInThePool("deployment-2")
    yield* then.theSequenceIsUsedAgainBy("deployment-1", "deployment-2")
    yield* when.aBlockIsProduced()
    yield* then.exactlyOneTransactionIsOnChain("deployment-2")
    yield* own.theAccountIsDeployedBy("deployment-2")
    yield* own.theNextNonceOfTheAccountIs(1)
  })
)

export const stories: ReadonlyArray<Story.Story> = [
  deploysAnAccount,
  sendsTheFirstTransactionAfterTheDeployment,
  rejectsTheDeploymentOfADeployedAccount,
  rejectsAPayloadThatDeploysElsewhere,
  endsWhenAnotherProcessDeploysTheAccount,
  waitsForTheFundsOfTheAddress,
  signsTheSameDeploymentForTheSameKey,
  replacesADeploymentThatWaits,
  givesTheNonceBackWhenCancelledBeforeItsBroadcast
]
