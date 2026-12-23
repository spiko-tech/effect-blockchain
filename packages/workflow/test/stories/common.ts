// What several stories share: the lanes a story is told for, and the end of a story that shows the account goes on.
import * as Effect from "effect/Effect"
import type * as Story from "./Story.ts"

// A lane without `fill`, and what becomes of the sequence of a submission that ends without a transaction on it:
// given back on a `Lease` lane, and none to speak of on a `None` lane
export const lanesWithoutFill = [
  { lane: "Lease", requires: "LeaseLane", sequence: "Released" },
  { lane: "None", requires: "NoneLane", sequence: "None" }
] as const

// The next transaction of the account lands: the submission before it left no lease held and no sequence unused
export const theNextTransactionLands = ({ then, when }: Story.Steps, key: string) =>
  Effect.gen(function*() {
    yield* when.aTransactionIsSubmitted(key)
    yield* then.itIsSentToTheNode(key)
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined(key)
  })
