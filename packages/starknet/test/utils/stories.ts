// Stories of the Starknet adapter alone: what an account contract decides, which no other chain has.
import * as Story from "@effect-blockchain/workflow/test/stories/Story"
import { expect } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Worlds from "./worlds.ts"

// The steps of these stories alone. A filler was signed and it used no sequence: the node knows it in no block
const steps = ({ extension: { observe, session, step } }: Effect.Success<ReturnType<typeof Story.make>>) => ({
  theFillerIsInNoBlock: (key: string, expected: "NotFound" | "SequenceTaken") =>
    step(
      "then",
      `the transaction that only uses the sequence of ${key} is in no block: ${expected}`,
      Effect.gen(function*() {
        const filler = session.filler(key)
        expect(filler, "a filler was signed").toBeDefined()
        expect(yield* session.statusOf(observe(filler!))).toBe(expected)
      })
    )
})

// For a world whose account contract refuses an `INVOKE` that runs no call, as Braavos 1.2.0 does, whose submission
// has no `fillerCalls`, and whose node takes a transaction without running `__validate__`, as Madara does: the node
// drops the filler when it builds a block and answers no refusal, so the execution ends only once another
// transaction uses the nonce. A node that validates first refuses the broadcast, see
// `StarknetSubmission.fillers.devnet.test.ts`, and the execution ends at once with the sequence `Gap`, see the model
export const waitsWhenTheNodeDropsTheFillerTheAccountRefuses = Story.story(
  "waits with a cancelled execution whose filler the account refuses and the node drops, until its nonce is used",
  { requires: ["ManualBlocks", "VisiblePool", "ForeignTransaction"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* given.aTransactionPendingInThePool("payment-2")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
    yield* when.aBlockIsProduced()
    yield* then.itIsNotMined("payment-2")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* when.theHeldExecutionIsReleased("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itIsNotMined("payment-2")
    yield* when.anotherTransactionUsesTheSequenceOf("payment-1")
    yield* when.aBlockIsProduced()
    // the outcome names the filler the node took, which never used the sequence
    yield* then.theOutcomeIs("payment-1", { _tag: "Cancelled", sequence: "Taken", filler: expect.anything() })
    yield* steps(story).theFillerIsInNoBlock("payment-1", "SequenceTaken")
    expect(Worlds.refusals()).toStrictEqual([])
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Signed", "Cancelled"])
    yield* then.theOriginalIsMined("payment-2")
  })
)

// For a world whose node runs `__validate__` before it takes a transaction, with the same account and submission: the
// broadcast of the filler is refused for good
export const leavesAGapWhenTheNodeRefusesTheFiller = Story.story(
  "leaves the nonce of a cancelled execution unused when the node refuses its filler, until a transaction uses it",
  { requires: ["ManualBlocks", "VisiblePool", "ForeignTransaction"] },
  Effect.gen(function*() {
    const story = yield* Story.make()
    const { given, then, when } = story
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* given.aTransactionPendingInThePool("payment-2")
    yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
    yield* when.aBlockIsProduced()
    yield* then.itIsNotMined("payment-2")
    yield* when.theExecutionIsCancelled("payment-1")
    yield* when.theHeldExecutionIsReleased("payment-1")
    // the execution ends at once, and its outcome names no filler
    yield* then.theOutcomeIs("payment-1", { _tag: "Cancelled", sequence: "Gap", filler: undefined })
    yield* steps(story).theFillerIsInNoBlock("payment-1", "NotFound")
    expect(Worlds.refusals()).toStrictEqual(["ValidationFailure"])
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Signed", "Cancelled"])
    // the later transaction waits behind the unused nonce
    yield* when.aBlockIsProduced()
    yield* then.itIsNotMined("payment-2")
    yield* when.anotherTransactionUsesTheSequenceOf("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theOriginalIsMined("payment-2")
  })
)

// For a world whose mempool refuses every second transaction at a nonce it holds, as Madara does: the refusal comes
// under the code of a used nonce, and the adapter reads it as an underpriced replacement, so the attempt goes on
export const keepsTheAttemptWhenThePoolRefusesEveryReplacement = Story.story(
  "keeps a pending transaction whose replacement the pool refuses under the code of a used nonce",
  { requires: ["ManualBlocks", "VisiblePool"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    // the pool holds a transaction only behind an unused nonce
    yield* given.anExecutionHeldBeforeItsBroadcast("payment-1")
    yield* given.aTransactionPendingInThePool("payment-2")
    yield* when.theFeeIsBumped("payment-2")
    yield* then.theNodeRefusesTheReplacement("payment-2", 2, "ReplacementUnderpriced")
    yield* when.theHeldExecutionIsReleased("payment-1")
    yield* then.itIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMinedDespiteItsReplacement("payment-2")
  })
)
