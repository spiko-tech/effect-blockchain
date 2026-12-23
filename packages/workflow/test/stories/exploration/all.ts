// The exploration of the transaction workflow: the configurations a sequence starts from, the actions of
// `Actions.ts` and the invariants of `Invariants.ts`, on the worlds of `World.ts`.
import * as Arbitrary from "effect/Arbitrary"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as Explore from "../core/Explore.ts"
import type * as World from "../World.ts"
import { actions } from "./Actions.ts"
import { invariants } from "./Invariants.ts"
import * as Exploration from "./World.ts"

export type Sequence = Explore.Sequence<Exploration.Config>

// Each field lists its usual value first: a failing sequence shrinks towards it
const config: Arbitrary.Arbitrary<Exploration.Config> = Arbitrary.schema(Schema.Struct({
  confirmations: Schema.Literals([0, 1, 2]),
  rebroadcastAfter: Schema.Literals([4, 9]),
  replaceAfter: Schema.Literals([6, 15]),
  feeMultiplier: Schema.Literals([1.25, 1.1, 2]),
  feeCapPercent: Schema.NullOr(Schema.Literals([130, 300])),
  maxAttempts: Schema.Literals([5, 1, 2, 3])
}))

const given = (config: Exploration.Config): ReadonlyArray<string> => [
  config.confirmations === 0
    ? "a chain whose blocks are confirmed at once"
    : `a chain whose blocks are confirmed ${config.confirmations} blocks later`,
  `a policy that sends again after ${config.rebroadcastAfter} seconds, and replaces after ${config.replaceAfter} ` +
  `seconds at ${config.feeMultiplier} times the fee, up to ${config.maxAttempts} attempts and ${
    config.feeCapPercent === null ? "without a fee cap" : `to ${config.feeCapPercent}% of the market fee`
  }`
]

export const exploration: Explore.Exploration<
  World.Capability,
  Exploration.ExplorationWorld,
  Exploration.Config,
  Exploration.Session,
  Exploration.State
> = {
  name: "the transaction workflow keeps its promises whatever the chain, the node, the network and the operator do",
  config,
  given,
  open: (config) => Effect.flatMap(Exploration.ExplorationWorld, (world) => world.open(config)),
  observe: (session) => session.observe,
  actions,
  invariants,
  rest: {
    sentence: "the faults stop, the runner resumes what it stopped, a block is produced every second until every " +
      "execution ended, the caller fills the sequences reported as a `Gap`, and the next transaction of each " +
      "account is submitted",
    run: (session) => session.rest
  },
  isolate: Exploration.isolate
}
