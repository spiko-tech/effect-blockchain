// Stories of a transaction that does not succeed: it fails in its block, it cannot be prepared, or another
// transaction uses its sequence.
import * as Effect from "effect/Effect"
import { theNextTransactionLands } from "./common.ts"
import * as Story from "./Story.ts"

export const reportsATransactionThatFailsInItsBlock = Story.story(
  "reports a transaction included and failed on chain as Failed, and the account goes on",
  { requires: ["FailInBlock"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    const { then, when } = steps
    yield* when.aTransactionThatFailsInItsBlockIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itFailedInItsBlock("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Failed"])
    yield* theNextTransactionLands(steps, "payment-2")
  })
)

export const rejectsAtPrepare = Story.story(
  "rejects a transaction that fails at prepare, before anything is signed",
  { requires: ["FailAtPrepare"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    const { then, when } = steps
    yield* when.aTransactionThatCannotBePreparedIsSubmitted("payment-1")
    yield* then.itIsRejectedBeforeAnySignature("payment-1")
    yield* theNextTransactionLands(steps, "payment-2")
  })
)

export const endsWhenAnotherTransactionTakesTheSequence = Story.story(
  "ends with SequenceTaken when a transaction that is no attempt uses the sequence",
  { requires: ["Sequences", "ForeignTransaction", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    const { given, then, when } = steps
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* when.anotherTransactionUsesTheSequenceOf("payment-1")
    yield* then.itEndsWithItsSequenceTaken("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "SequenceTaken"])
    yield* theNextTransactionLands(steps, "payment-2")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
  })
)

export const stories: ReadonlyArray<Story.Story> = [
  reportsATransactionThatFailsInItsBlock,
  rejectsAtPrepare,
  endsWhenAnotherTransactionTakesTheSequence
]
