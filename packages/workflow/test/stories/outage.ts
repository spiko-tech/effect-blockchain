// Stories of a JSON-RPC provider that fails between the workflow and a healthy node: an answer lost after the node
// took the transaction, a timeout, a rate limit, an outage longer than the retries of one call, a first endpoint that
// is down, and a provider that lags behind the node or balances its reads between a node and a lagging one. Each one
// ends on the invariants of production: one transaction on chain, the one the outcome names, and no sequence unused.
//
// They run on a world `Provider.withProxy` decorates, in a story file of their own: `all.ts` does not list them.
import * as Effect from "effect/Effect"
import type * as FaultProxy from "./FaultProxy.ts"
import * as Story from "./Story.ts"

const sent = ["Prepared", "Signed", "Broadcast", "Confirmed"] as const

// the transaction of the key lands in the next block, alone
const itLandsOnce = ({ then, when }: Story.Steps, key: string) =>
  Effect.gen(function*() {
    yield* when.aBlockIsProduced()
    yield* then.theOriginalIsMined(key)
    yield* then.exactlyOneTransactionIsOnChain(key)
  })

const findsTheTransactionWhoseAnswerWasLost = (how: "Close" | "Hang") =>
  Story.story(
    `signs no second transaction when the provider ${
      how === "Close" ? "closes the connection" : "times out"
    } after the node took the broadcast`,
    { requires: ["ProviderFaults"] },
    Effect.gen(function*() {
      const steps = yield* Story.make()
      const { given, then, when } = steps
      yield* given.aProviderThatLosesTheAnswerOfTheNextBroadcast(how)
      yield* when.aTransactionIsSubmitted("payment-1")
      yield* then.theNodeTookTheBroadcastWhoseAnswerWasLost("payment-1")
      yield* itLandsOnce(steps, "payment-1")
    })
  )

export const sendsAgainABroadcastThatTimedOut = Story.story(
  "sends a broadcast again when it timed out before the provider sent it to the node",
  { requires: ["ProviderFaults"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    const { given, then, when } = steps
    yield* given.aProviderThatNeverForwardsTheNextBroadcast()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* itLandsOnce(steps, "payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
    yield* then.theNodeNeverGotTheFirstBroadcast()
    // each endpoint lets one broadcast time out, and the next try of the workflow gets through the first
    const { endpoints } = steps.extension.session.provider
    yield* then.theProviderReceived("Broadcast", { requests: endpoints + 1, forwarded: 1 })
  })
)

export const retriesARateLimitedBroadcast = Story.story(
  "retries a broadcast the provider answers HTTP 429 to, and sends one transaction",
  { requires: ["ProviderFaults"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    const { given, then, when } = steps
    yield* given.aProviderThatAnswers(429, "Broadcast", 1)
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* itLandsOnce(steps, "payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
    yield* then.theProviderReceived("Broadcast", { requests: 2, forwarded: 1 })
  })
)

export const getsThroughARateLimitOnEveryRequest = Story.story(
  "gets through a provider that answers HTTP 429 to its first requests, whatever they ask",
  { requires: ["ProviderFaults"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    const { given, then, when } = steps
    yield* given.aProviderThatAnswers(429, "Any", 4)
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* itLandsOnce(steps, "payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
  })
)

// An error a provider documents: the HTTP status and the JSON-RPC error object of `source`, a page of its public
// documentation
export interface DocumentedError {
  readonly provider: string
  readonly what: string
  readonly source: string
  readonly status: number
  readonly error: FaultProxy.ErrorObject
}

// What Infura answers above the limits of a plan, on every chain it serves, EVM and Starknet among them:
// https://docs.metamask.io/services/how-to/avoid-rate-limiting/
export const infura: ReadonlyArray<DocumentedError> = [
  {
    provider: "Infura",
    what: "its throughput limit",
    source: "https://docs.metamask.io/services/how-to/avoid-rate-limiting/",
    status: 429,
    error: {
      code: 429,
      event: -33200,
      message: "Too Many Requests",
      details: "You have surpassed your allowed throughput limit. Reduce the amount of requests per second or upgrade" +
        " for more capacity."
    }
  },
  {
    provider: "Infura",
    what: "its daily credit limit",
    source: "https://docs.metamask.io/services/how-to/avoid-rate-limiting/",
    status: 402,
    error: {
      code: 402,
      event: -33000,
      message: "Payment Required",
      details: "You have reached your daily credit limit. To continue making requests, upgrade your plan or purchase" +
        " additional credits"
    }
  }
]

// A story of a chain, which its story file adds for each error the providers of the chain document. The error says
// nothing of the transaction: the workflow sends it again, signs nothing more, and does not end on it
export const getsThroughADocumentedError = (documented: DocumentedError) =>
  Story.story(
    `sends one transaction when ${documented.provider} answers ${documented.what} to its broadcast (HTTP ${documented.status},` +
      ` JSON-RPC error ${documented.error.code})`,
    { requires: ["ProviderFaults"] },
    Effect.gen(function*() {
      const steps = yield* Story.make()
      const { given, then, when } = steps
      yield* given.aProviderThatAnswersAnError("Broadcast", documented.error, {
        status: documented.status,
        requests: 1
      })
      yield* when.aTransactionIsSubmitted("payment-1")
      yield* then.itIsSentToTheNode("payment-1")
      yield* itLandsOnce(steps, "payment-1")
      yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
      yield* then.theProviderReceived("Broadcast", { requests: 2, forwarded: 1 })
    })
  )

const outlastsAnOutage = (status: 502 | 503) =>
  Story.story(
    `retries the broadcast step when the provider answers HTTP ${status} for longer than the retries of one call`,
    { requires: ["ProviderFaults"] },
    Effect.gen(function*() {
      const steps = yield* Story.make()
      const { given, then, when } = steps
      yield* given.aProviderThatAnswers(status, "Broadcast", "ForOneCall")
      yield* when.aTransactionIsSubmitted("payment-1")
      yield* then.itIsSentToTheNode("payment-1")
      yield* itLandsOnce(steps, "payment-1")
      yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
      // one call fails at each endpoint, retries included, and the next try of the workflow gets through the first
      const { endpoints, requestsPerCall } = steps.extension.session.provider
      yield* then.theProviderReceived("Broadcast", { requests: endpoints * requestsPerCall + 1, forwarded: 1 })
    })
  )

const landsThroughTheSecondEndpoint = (how: "Close" | 503) =>
  Story.story(
    `lands the transaction through the second endpoint when the first ${
      how === "Close" ? "closes every connection" : "answers HTTP 503"
    }`,
    { requires: ["TwoEndpoints"] },
    Effect.gen(function*() {
      const steps = yield* Story.make()
      const { given, then, when } = steps
      yield* given.twoEndpointsWhereTheFirstIsDown(how)
      yield* when.aTransactionIsSubmitted("payment-1")
      yield* then.itIsSentToTheNode("payment-1")
      yield* itLandsOnce(steps, "payment-1")
      yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
      yield* then.itWentThroughTheSecondEndpoint()
    })
  )

const waitsForALaggingProvider = (rebroadcast: boolean) =>
  Story.story(
    `concludes nothing while the provider lags behind the node that confirmed the transaction${
      rebroadcast ? ", sends it again meanwhile," : ""
    } and confirms it once the provider catches up`,
    { requires: ["StaleProvider"] },
    Effect.gen(function*() {
      const steps = yield* Story.make(rebroadcast ? { policy: { rebroadcastAfter: "300 millis" } } : {})
      const { given, then, when } = steps
      yield* given.aProviderThatLagsBehindTheNode()
      yield* when.aTransactionIsSubmitted("payment-1")
      yield* then.itIsSentToTheNode("payment-1")
      yield* when.aBlockIsProduced()
      yield* then.itConcludesNothingWhileTheProviderLags("payment-1", { rebroadcast })
      yield* when.theProviderCatchesUp()
      yield* then.theOriginalIsMined("payment-1")
      yield* then.exactlyOneTransactionIsOnChain("payment-1")
      yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
    })
  )

export const tellsNoReorganisationALaggingNodeSuggests = Story.story(
  "tells its hooks no reorganisation when a lagging node of a load-balanced provider does not know an included" +
    " transaction",
  { requires: ["StaleProvider"] },
  Effect.gen(function*() {
    const steps = yield* Story.make({ confirmations: 2 })
    const { given, then, when } = steps
    yield* given.aLoadBalancedProviderWithAStaleNode("Live")
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itIsIncluded("payment-1")
    yield* then.itStaysIncludedThroughTheLaggingReads("payment-1")
    yield* when.blocksAreProduced(2)
    yield* then.theOriginalIsMined("payment-1")
    yield* then.exactlyOneTransactionIsOnChain("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
  })
)

// The reads of a transaction by its hash lag, and the blocks are the ones of the node: an adapter that finds the
// transaction in its block confirms it there, and one that reads it by its hash alone concludes nothing
export const provesNothingFromALaggingTransactionRead = Story.story(
  "concludes nothing wrong when the head and the sequence come from the node and the transactions from a lagging node",
  { requires: ["StaleProvider"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    const { given, then, when } = steps
    yield* given.aProviderWhoseTransactionReadsLagBehindItsHead()
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itConcludesNothingWhileTheProviderLags("payment-1", { rebroadcast: false, orConfirms: true })
    yield* when.theProviderCatchesUp()
    yield* then.theOriginalIsMined("payment-1")
    yield* then.exactlyOneTransactionIsOnChain("payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
  })
)

const confirmsThroughALoadBalancedProvider = (first: "Live" | "Stale") =>
  Story.story(
    `confirms the one transaction it sent through a load-balanced provider whose reads alternate with a lagging node, ${
      first === "Live" ? "the node" : "the lagging one"
    } first`,
    { requires: ["StaleProvider"] },
    Effect.gen(function*() {
      const steps = yield* Story.make({ policy: { rebroadcastAfter: "300 millis" } })
      const { given, then, when } = steps
      yield* given.aLoadBalancedProviderWithAStaleNode(first)
      yield* when.aTransactionIsSubmitted("payment-1")
      yield* then.itIsSentToTheNode("payment-1")
      // what the hooks are told on the way is the story of `tellsNoReorganisationALaggingNodeSuggests`
      yield* itLandsOnce(steps, "payment-1")
    })
  )

// The lagging node knows neither the foreign transaction nor the block that holds it: the nonce it reads is unused,
// and only the node shows the block that names the transaction
export const endsOnAForeignTransactionBehindALoadBalancedProvider = Story.story(
  "ends with SequenceTaken when a transaction that is no attempt uses the sequence behind a load-balanced provider" +
    " with a lagging node",
  { requires: ["StaleProvider", "Sequences", "ForeignTransaction", "WithholdBroadcast"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make()
    yield* given.aTransactionThatNeverReachesTheNode("payment-1")
    yield* given.aLoadBalancedProviderWithAStaleNode("Stale")
    yield* when.anotherTransactionUsesTheSequenceOf("payment-1")
    yield* then.itEndsWithItsSequenceTaken("payment-1")
    yield* then.theOriginalIsNeverMined("payment-1")
    yield* then.theHooksWereTold("payment-1", ["Prepared", "Signed", "Broadcast", "SequenceTaken"])
  })
)

// The lagging node stopped before the block of the transaction: it knows neither that block nor the one that takes its
// place, and only the node proves that the transaction left
export const tellsAReorganisationBehindALoadBalancedProvider = Story.story(
  "tells its hooks the reorganisation of the node, once, behind a load-balanced provider with a lagging node",
  { requires: ["StaleProvider", "ManualBlocks", "VisiblePool", "Reorganise"] },
  Effect.gen(function*() {
    const { given, then, when } = yield* Story.make({ confirmations: 2, policy: { rebroadcastAfter: "400 millis" } })
    yield* given.aLoadBalancedProviderWithAStaleNode("Live")
    yield* given.aTransactionIncludedInABlock("payment-1")
    yield* then.itStaysIncludedThroughTheLaggingReads("payment-1")
    yield* when.theLastBlockIsReorganisedAway()
    yield* then.theHooksAreToldOfTheReorganisation("payment-1")
    yield* then.itIsPendingInThePool("payment-1")
    yield* when.aBlockIsProduced()
    yield* then.itIsIncluded("payment-1")
    yield* when.blocksAreProduced(2)
    yield* then.theOriginalIsMined("payment-1")
    yield* then.theHooksWereTold("payment-1", [
      "Prepared",
      "Signed",
      "Broadcast",
      "Included",
      "Reorganized",
      "Included",
      "Confirmed"
    ])
  })
)

// Two payments, the first through the failure: one transaction each, at consecutive sequences
const leavesNoGap = (steps: Story.Steps) =>
  Effect.gen(function*() {
    const { then, when } = steps
    yield* when.aTransactionIsSubmitted("payment-1")
    yield* then.itIsSentToTheNode("payment-1")
    yield* itLandsOnce(steps, "payment-1")
    yield* then.theHooksWereToldBesideInclusions("payment-1", sent)
    yield* when.aTransactionIsSubmitted("payment-2")
    yield* then.itIsSentToTheNode("payment-2")
    yield* itLandsOnce(steps, "payment-2")
    if (steps.world.capabilities.has("Sequences")) yield* then.theyUseConsecutiveSequences("payment-1", "payment-2")
  })

export const leavesNoGapWhenTheSequenceReadFails = Story.story(
  "leaves no sequence unused when the provider fails the read of the sequence, from the allocation on, for longer than" +
    " the retries of one call",
  { requires: ["ProviderFaults", "Sequences"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    yield* steps.given.aProviderThatFailsTheReadsOfTheSequenceFromTheNextAllocation(503)
    yield* leavesNoGap(steps)
    // the step that read the sequence met every failure, at each endpoint, and its next try got through
    const { endpoints, requestsPerCall } = steps.extension.session.provider
    yield* steps.then.theProviderFailed("Sequence", endpoints * requestsPerCall)
  })
)

export const leavesNoGapWhenPrepareFails = Story.story(
  "leaves no sequence unused when the provider fails the reads of prepare for longer than the retries of one call",
  { requires: ["ProviderFaults", "PrepareReads"] },
  Effect.gen(function*() {
    const steps = yield* Story.make()
    yield* steps.given.aProviderThatAnswers(503, "Prepare", "ForOneCall")
    yield* leavesNoGap(steps)
    const { endpoints, requestsPerCall } = steps.extension.session.provider
    yield* steps.then.theProviderFailed("Prepare", endpoints * requestsPerCall)
  })
)

// the stories that tell another one again with one value changed: a world whose transactions take seconds to be
// final leaves them out, with `withoutTwins`
const twins: ReadonlyArray<Story.Story> = [outlastsAnOutage(502), confirmsThroughALoadBalancedProvider("Stale")]

export const stories: ReadonlyArray<Story.Story> = [
  findsTheTransactionWhoseAnswerWasLost("Close"),
  findsTheTransactionWhoseAnswerWasLost("Hang"),
  sendsAgainABroadcastThatTimedOut,
  retriesARateLimitedBroadcast,
  getsThroughARateLimitOnEveryRequest,
  outlastsAnOutage(503),
  landsThroughTheSecondEndpoint("Close"),
  landsThroughTheSecondEndpoint(503),
  waitsForALaggingProvider(false),
  waitsForALaggingProvider(true),
  provesNothingFromALaggingTransactionRead,
  confirmsThroughALoadBalancedProvider("Live"),
  tellsNoReorganisationALaggingNodeSuggests,
  endsOnAForeignTransactionBehindALoadBalancedProvider,
  tellsAReorganisationBehindALoadBalancedProvider,
  leavesNoGapWhenTheSequenceReadFails,
  leavesNoGapWhenPrepareFails,
  ...twins
]

export const withoutTwins: ReadonlyArray<Story.Story> = stories.filter((story) => !twins.includes(story))
