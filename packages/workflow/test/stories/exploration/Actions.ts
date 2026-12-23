// What the chain, its node, the network and the operator do in a sequence of the exploration, in the words of the
// steps of `Story.ts`. An action that a world cannot do names the capability it needs, and its precondition reads the
// observed state only.
import * as Arbitrary from "effect/Arbitrary"
import * as Schema from "effect/Schema"
import * as Explore from "../core/Explore.ts"
import type * as World from "../World.ts"
import * as Exploration from "./World.ts"

const action = Explore.action<World.Capability, Exploration.Session, Exploration.State>()

const int = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

const Key = Schema.Literals(Exploration.keys)

const key = Arbitrary.schema(Schema.Struct({ key: Key }))

const executionOf = (state: Exploration.State, key: string) => state.executions.find((each) => each.key === key)

const started = (state: Exploration.State, { key }: { readonly key: string }) =>
  executionOf(state, key)?.started === true

const running = (state: Exploration.State, { key }: { readonly key: string }) => {
  const execution = executionOf(state, key)
  return execution?.started === true && !execution.ended
}

const attemptsOf = (state: Exploration.State, key: string) => executionOf(state, key)?.attempts ?? []

const transactionsOf = (state: Exploration.State, key: string) => {
  const execution = executionOf(state, key)
  return [...(execution?.attempts ?? []), ...(execution?.filler === undefined ? [] : [execution.filler])]
}

const sequenced = (state: Exploration.State) => state.lane !== "None"

const refusal = (
  name: string,
  requires: World.Capability,
  kind: World.Refusal,
  sentence: (broadcasts: number) => string
) =>
  action({
    name,
    kind: "given",
    requires: [requires],
    args: Arbitrary.schema(Schema.Struct({ broadcasts: int(1, 3) })),
    sentence: ({ broadcasts }) => sentence(broadcasts),
    run: (session, { broadcasts }) => session.refuseBroadcasts(broadcasts, kind)
  })

const plural = (count: number, noun: string) => count === 1 ? `${count} ${noun}` : `${count} ${noun}s`

const next = (broadcasts: number) => broadcasts === 1 ? "the next broadcast" : `the next ${broadcasts} broadcasts`

export const actions = [
  action({
    name: "submit",
    weight: 5,
    args: key,
    sentence: ({ key }) => `a transaction is submitted for ${key}`,
    enabled: (state, args) => !started(state, args),
    run: (session, { key }) => session.start(key)
  }),
  action({
    name: "produce a block",
    requires: ["ManualBlocks"],
    weight: 8,
    args: Arbitrary.Constant(null),
    sentence: () => "a block is produced",
    run: (session) => session.produceBlock
  }),
  action({
    name: "let time pass",
    weight: 8,
    args: Arbitrary.schema(Schema.Struct({ seconds: int(1, 20) })),
    sentence: ({ seconds }) => `${plural(seconds, "second")} pass`,
    run: (session, { seconds }) => session.pass(seconds)
  }),
  action({
    name: "cancel",
    weight: 2,
    args: key,
    sentence: ({ key }) => `the execution of ${key} is cancelled`,
    run: (session, { key }) => session.cancel(key)
  }),
  action({
    name: "bump",
    weight: 2,
    // the signal names the attempt it replaces: the current one, or the next one, sent early
    args: Arbitrary.schema(Schema.Struct({ key: Key, attempt: int(1, 4) })),
    sentence: ({ attempt, key }) => `the fee of attempt ${attempt} of ${key} is bumped`,
    enabled: (state, { attempt, key }) => {
      const signed = attemptsOf(state, key).length
      return running(state, { key }) && (attempt === signed || attempt === signed + 1)
    },
    run: (session, { attempt, key }) => session.bump(key, attempt)
  }),
  action({
    name: "submit again",
    args: key,
    sentence: ({ key }) => `a transaction is submitted again for ${key}`,
    enabled: started,
    run: (session, { key }) => session.start(key)
  }),
  action({
    name: "submit a transaction that fails in its block",
    requires: ["FailInBlock"],
    args: key,
    sentence: ({ key }) => `a transaction that fails in its block is submitted for ${key}`,
    enabled: (state, args) => !started(state, args),
    run: (session, { key }) => session.start(key, "FailsInBlock")
  }),
  action({
    name: "submit a transaction that fails at prepare",
    requires: ["FailAtPrepare"],
    args: key,
    sentence: ({ key }) => `a transaction that fails at prepare is submitted for ${key}`,
    enabled: (state, args) => !started(state, args),
    run: (session, { key }) => session.start(key, "FailsAtPrepare")
  }),
  action({
    name: "drop from the pool",
    requires: ["DropFromPool"],
    weight: 2,
    args: key,
    sentence: ({ key }) => `the node drops the transaction of ${key} from its pool`,
    enabled: (state, { key }) => transactionsOf(state, key).some((transaction) => transaction.pooled),
    run: (session, { key }) => session.dropFromPool(key)
  }),
  action({
    name: "set the minimum fee",
    requires: ["RaiseMinimumFee"],
    weight: 2,
    args: Arbitrary.schema(Schema.Struct({ percent: Schema.Literals([100, 120, 150, 250, 1000]) })),
    sentence: ({ percent }) => `the node sets its minimum fee to ${percent}% of the market fee`,
    run: (session, { percent }) => session.setMinimumFee(percent)
  }),
  action({
    name: "reorganise",
    requires: ["Reorganise"],
    weight: 2,
    args: Arbitrary.schema(Schema.Struct({ depth: int(1, 3), forget: Schema.Boolean })),
    sentence: ({ depth, forget }) =>
      `the last ${plural(depth, "block")} ${depth === 1 ? "leaves" : "leave"} the chain for ${
        depth === 1 ? "an empty one" : "empty ones"
      }, and the node ${
        forget ? "forgets the transactions of the executions they held" : "takes their transactions back in its pool"
      }`,
    // no deeper than the last confirmed block: what is confirmed never leaves the chain
    enabled: (state, { depth }) => depth <= state.unconfirmed,
    run: (session, { depth, forget }) => session.reorganise(depth, forget)
  }),
  action({
    name: "pass the validity",
    requires: ["Expiry"],
    args: key,
    sentence: ({ key }) => `the chain passes the validity of the attempts of ${key}`,
    enabled: (state, { key }) => attemptsOf(state, key).length > 0,
    run: (session, { key }) => session.passValidity(key)
  }),
  action({
    name: "withhold the broadcasts of an attempt",
    kind: "given",
    requires: ["WithholdBroadcast"],
    weight: 2,
    args: Arbitrary.schema(Schema.Struct({ key: Key, attempt: int(1, 3) })),
    sentence: ({ attempt, key }) => `the broadcasts of attempt ${attempt} of ${key} never reach the node`,
    // decided before the attempt is signed
    enabled: (state, { attempt, key }) => attemptsOf(state, key).length < attempt,
    run: (session, { attempt, key }) => session.withhold(key, attempt)
  }),
  action({
    name: "deliver the withheld broadcasts",
    requires: ["WithholdBroadcast"],
    args: key,
    sentence: ({ key }) => `the broadcasts of ${key} reach the node after all`,
    enabled: (state, { key }) => attemptsOf(state, key).some((attempt) => attempt.kept),
    run: (session, { key }) => session.deliver(key)
  }),
  refusal(
    "lose the next broadcasts",
    "WithholdBroadcast",
    "Swallowed",
    (broadcasts) => `a network that loses ${next(broadcasts)} on the way to the node`
  ),
  refusal(
    "refuse the next broadcasts",
    "RefuseBroadcast",
    "Retryable",
    (broadcasts) => `a node that refuses ${next(broadcasts)} with an error that is not final`
  ),
  refusal(
    "lose the answer of the next broadcasts",
    "RefuseBroadcast",
    "AnswerLost",
    (broadcasts) =>
      `a node that takes ${next(broadcasts)}, and whose answer to ${broadcasts === 1 ? "it" : "each"} is lost`
  ),
  refusal(
    "refuse the next broadcasts for good",
    "RefuseBroadcastForGood",
    "Final",
    (broadcasts) => `a node that refuses ${next(broadcasts)} with a final error, for a transaction it never received`
  ),
  action({
    name: "use the next sequence",
    requires: ["ForeignTransaction"],
    args: Arbitrary.schema(Schema.Struct({ account: Schema.Literals(Exploration.accounts) })),
    sentence: ({ account }) => `another transaction of ${account}, which is no attempt, lands at its next sequence`,
    enabled: sequenced,
    run: (session, { account }) => session.useNextSequence(account)
  }),
  action({
    name: "outbid",
    requires: ["ReplaceByFee", "ManualBlocks"],
    args: Arbitrary.schema(Schema.Struct({ key: Key, percent: Schema.Literals([200, 110]) })),
    sentence: ({ key, percent }) =>
      `a rival transaction at the sequence of ${key}, paying ${percent}% of the fee of its last attempt, is sent to ` +
      "the node",
    enabled: (state, { key }) => attemptsOf(state, key).length > 0,
    run: (session, { key, percent }) => session.outbid(key, percent)
  }),
  action({
    name: "send an attempt again from another node",
    args: Arbitrary.schema(Schema.Struct({ key: Key, attempt: int(1, 4) })),
    sentence: ({ attempt, key }) => `another node sends attempt ${attempt} of ${key} again`,
    enabled: (state, { attempt, key }) => attemptsOf(state, key)[attempt - 1]?.reached === true,
    run: (session, { attempt, key }) => session.resurface(key, attempt)
  }),
  action({
    name: "stop the runner in the next broadcasts",
    kind: "given",
    args: Arbitrary.schema(Schema.Struct({ broadcasts: int(1, 2) })),
    sentence: ({ broadcasts }) =>
      `a runner that stops in the middle of ${next(broadcasts)}, after the answer of the node and before its journal ` +
      "has it",
    run: (session, { broadcasts }) => session.stopAtBroadcasts(broadcasts)
  }),
  action({
    name: "restart the runner",
    args: Arbitrary.Constant(null),
    sentence: () => "the runner starts again and resumes the executions it stopped from their journals",
    enabled: (state) => state.stopped > 0,
    run: (session) => session.restart
  })
]
