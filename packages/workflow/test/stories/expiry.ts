// Stories of an attempt that carries an expiry: once the chain is past it, the attempt can no longer land and the
// workflow signs again at the same sequence.
import * as Effect from "effect/Effect"
import { lanesWithoutFill, theNextTransactionLands } from "./common.ts"
import * as Story from "./Story.ts"

const expired = ["Prepared", "Signed", "Broadcast", "Expired", "Signed", "Broadcast", "Confirmed"] as const

export const signsAgainAfterAnExpiry = Story.story(
  "signs again at the same sequence once its attempt expired, and the new attempt lands",
  { requires: ["Expiry", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* when.theChainPassesTheValidityOf("payment-1")
    yield* then.theHooksAreToldItExpired("payment-1")
    yield* then.aNewAttemptIsSent("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theLastAttemptIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", expired)
  })
)

export const signsNoReplacementBeforeTheExpiry = Story.story(
  "signs no replacement while its attempt can still land, and signs again once it expired",
  { requires: ["NoneLane", "Expiry", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    // nothing ties two attempts of this lane together: both could land
    yield* when.theFeeIsBumped("payment-1")
    yield* then.noReplacementIsSignedYet("payment-1")
    yield* when.theChainPassesTheValidityOf("payment-1")
    yield* then.theHooksAreToldItExpired("payment-1")
    yield* then.aNewAttemptIsSent("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.theLastAttemptIsMined("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", expired)
  })
)

export const abandonsAtMaxAttempts = lanesWithoutFill.map(({ lane, requires, sequence }) =>
  Story.story(
    `abandons on a ${lane} lane a transaction that expired and may sign no further attempt`,
    { requires: [requires, "Expiry", "WithholdBroadcast"] },
    Effect.gen(function*() {
      const steps = yield* Story.make({ policy: { maxAttempts: 1 } })
      const { given, then, when } = steps
      yield* given.aTransactionThatNeverReachesTheNode("payment-1")
      yield* when.theChainPassesTheValidityOf("payment-1")
      yield* then.theHooksAreToldItExpired("payment-1")
      yield* then.itIsAbandoned("payment-1", { _tag: "Expired" }, sequence)
      yield* then.itsAttemptsAreExpired("payment-1")
      yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "Expired", "Abandoned"])
      yield* theNextTransactionLands(steps, "payment-2")
      if (sequence === "Released") yield* then.theSequenceIsUsedAgainBy("payment-1", "payment-2")
    })
  )
)

export const stories: ReadonlyArray<Story.Story> = [
  signsAgainAfterAnExpiry,
  signsNoReplacementBeforeTheExpiry,
  ...abandonsAtMaxAttempts
]
