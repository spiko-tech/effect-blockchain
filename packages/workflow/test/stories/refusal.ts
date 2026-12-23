// Stories of a node that fails a broadcast: with an error a later broadcast can get past, with an answer that is
// lost after the node took the transaction, and with a final error.
import * as Effect from "effect/Effect"
import { theNextTransactionLands } from "./common.ts"
import * as Story from "./Story.ts"

export const retriesARefusedBroadcast = Story.story(
  "retries a broadcast the node refused with an error that is not final",
  { requires: ["RefuseBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.theNodeRefusesTheNextBroadcasts(1)
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const sendsAgainAfterTheBroadcastGaveUp = Story.story(
  "sends an attempt again after rebroadcastAfter when its broadcast and both retries failed",
  { requires: ["RefuseBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ policy: { rebroadcastAfter: "400 millis" } })
    yield* given.theNodeRefusesTheNextBroadcasts(3)
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentAgainAfterRebroadcastAfter("payment-1")
    // told after the first broadcast that succeeds
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Broadcast", "Confirmed"])
  })
)

export const namesTheTransactionWhoseAnswerWasLost = Story.story(
  "names the transaction the node took although the answer of every broadcast was lost",
  { requires: ["RefuseBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    // the broadcast and its two retries
    yield* given.theNodeLosesTheAnswerOfTheNextBroadcasts(3)
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.theBroadcastGaveUp("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined("payment-1")
    // no broadcast is known to have succeeded, so `Broadcast` was never told
    yield* then.theHooksWereToldBesideInclusions("payment-1", ["Prepared", "Signed", "Confirmed"])
  })
)

const abandonsARefusedBroadcast = (requires: "Sequences" | "NoneLane", sequence: "Released" | "None") =>
  Story.story(
    `abandons a transaction whose broadcast the node refuses with a final error, its sequence ${sequence}`,
    { requires: [requires, "RefuseBroadcastForGood"] },
    Effect.gen(function*() {
      const steps = yield* Story.make()
      const { given, then, when } = steps
      yield* given.theNodeRefusesTheNextBroadcastForGood()
      yield* when.aTransactionIsSubmitted("payment-1")
      yield* then.itIsAbandoned("payment-1", { _tag: "StepFailed", step: "broadcast" }, sequence)
      yield* then.nothingWasBroadcast("payment-1")
      yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Abandoned"])
      yield* theNextTransactionLands(steps, "payment-2")
      if (requires === "Sequences") yield* then.theSequenceIsUsedAgainBy("payment-1", "payment-2")
    })
  )

export const stories: ReadonlyArray<Story.Story> = [
  retriesARefusedBroadcast,
  sendsAgainAfterTheBroadcastGaveUp,
  namesTheTransactionWhoseAnswerWasLost,
  abandonsARefusedBroadcast("Sequences", "Released"),
  abandonsARefusedBroadcast("NoneLane", "None")
]
