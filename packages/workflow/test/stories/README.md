# Behaviour stories of the transaction workflow

A story tells one behaviour of `TransactionWorkflow` as steps grouped under `given`, `when` and `then`. It is written
once and runs on every world that has what it requires: the simulated chain with each of its three lanes, and the real
node of each chain. This guide tells how to run the stories, how to write a world for a chain and how to write a story.

## Two layers

- Story core (`core/Story.ts`, `core/Explore.ts`, `core/runner.ts`): Steps, the step log, the failure report, end
  checks, capabilities, the exploration of sequences of actions and the runner. It imports `effect`, `@effect/vitest`
  and `vitest` only.
- Transaction layer (every other file of this directory): The `World` service, its `Session`, the capabilities, the
  vocabulary of steps and the stories.

The core is generic in the world service, in the capability type and in the vocabulary. `StoryCore.test.ts` runs it on
a domain that has no transaction, and checks its imports. The transaction layer is the only user of the core here.

- `World.ts`: `World`, `Session`, `Capability`, `declare`, and the chain-neutral views of an attempt, an event and an
  outcome.
- `Executions.ts`: The part of a session every chain shares: the workflow over the `Submission` of the chain, the hook
  recorder, the activities and the allocations of each execution, and the broadcasts a story withholds or makes fail.
- `Story.ts`: `Story.story` and `Story.make`, which gives the steps.
- `SimulatedWorld.ts`: The worlds of the simulated chain: one per lane whose blocks the story closes, and the ones
  whose chain closes its blocks by itself.
- `confirmation.ts`, `replacement.ts`, `cancellation.ts`, `expiry.ts`, `failure.ts`, `refusal.ts`, `lanes.ts`: The
  stories, one file per behaviour family. `all.ts` lists them all.
- `FaultProxy.ts`, `Provider.ts`, `outage.ts`: A JSON-RPC provider that fails in front of a real node, the decorator
  that puts it in front of the node of a world, and the stories of such a provider. See
  [A provider that fails](#a-provider-that-fails).
- `runner.ts`: `run(worlds, stories)`, typed for this layer, with `explore` and `replay`.
- `exploration/`: [The exploration](#the-exploration) of the workflow: its world, its actions, its invariants and the
  sequences it found.

## Running

```sh
# the simulated chain, with a Counter, a Lease and a None lane, with and without `ManualBlocks`
pnpm vitest run packages/workflow/test/TransactionWorkflow.stories.test.ts

# Anvil and go-ethereum: a world whose variable is not set is skipped
ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run packages/evm/test/EvmSubmission.stories.test.ts
GETH_RPC_URL=http://127.0.0.1:8545 pnpm vitest run packages/evm/test/EvmSubmission.stories.test.ts

# the stories of a provider that fails, on go-ethereum behind a proxy
GETH_RPC_URL=http://127.0.0.1:8545 pnpm vitest run packages/evm/test/EvmSubmission.provider.stories.test.ts
```

Add `--reporter=verbose` to read which stories a world skips, and why. A failing story prints its steps:

```
Steps of the story:
  + given a transaction of payment-1 whose broadcasts never reach the node
  + when the chain passes the validity of the attempts of payment-1
  x then the hooks are told that every attempt of payment-1 expired
```

## Writing a world for a chain

A world lives in the package of its chain, in two files that this directory never imports:

- `packages/<chain>/test/utils/worlds.ts` exports one `World.Definition` per node.
- `packages/<chain>/test/<Chain>Submission.stories.test.ts` holds `run([world], stories)`, with `stories` from
  `@effect-blockchain/workflow/test/stories/all` and `run` from `@effect-blockchain/workflow/test/stories/runner`.

`packages/evm/test/utils/worlds.ts` is the model for a real node, and `SimulatedWorld.ts` for the three lanes and for
a chain that closes its blocks by itself: `SimulatedWorld.selfMining` runs every story that does not require
`ManualBlocks`, with a block every second of the test clock on each lane and a block every millisecond of real time
on the `Counter` lane. A world
never edits a story file. When a story cannot run on a node, the world declares the capability absent with its reason.
When a step asserts something that is false on a chain for a reason no capability names, open an issue or a pull
request on the vocabulary: do not work around it in the world.

### The interface

`World.World` is a service with `name`, `capabilities`, `absent` and `open(options)`. `open` is scoped and answers one
`World.Session` per story. A session is a new account with its own `TransactionWorkflow`, memory engine and memory
sequencer, so that two stories share nothing but the node.

`Executions.make` builds most of the session from the `Submission` of the chain:

- `submission`, `policy`, `pollInterval`, `retry`, `isFinal`: What `TransactionWorkflow.make` takes. Give the `isFinal`
  of the chain adapter.
- `payloadOf(key, payload)`: The payload of a business key. `payload` is `Succeeds`, `FailsInBlock` or `FailsAtPrepare`. Two
  keys must sign two different transactions at the same sequence, so vary an amount or a memo by key.
- `attemptOf(attempt)`: The chain-neutral view: `hash`, `sequence` (`undefined` on a `None` lane) and `fee`, the value a
  replacement raises.
- `answerOf(error)`: What a broadcast error says: `ReplacementUnderpriced`, `InvalidSequence`, `FeeTooLow` or `Refused`.
- `refusals`: The error values of an injected broadcast failure: `retryable` for `RefuseBroadcast`, `final` for
  `RefuseBroadcastForGood`.
- `onSigned(key, payload, attempt)`: Runs in the `Signed` hook, before the broadcast. A world uses it to change the state
  of the chain so that a transaction signed for a `FailsInBlock` payload fails in its block.
- `layer`: The services of the chain (RPC, relayer).
- `until(spans)`: The wait of the world: real time with a poll and a timeout on a node.

`Executions.make` answers `start`, `release`, `cancel`, `bump`, `outcome`, `executions`, `attempts`, `filler`,
`events`, `activities`, `allocations`, `statusOf`, `broadcastAgain`, `nextSequence`, `withhold`, `deliver`,
`refuseBroadcasts` and `until`. Three of them are what a step waits on:

- `activities.of(key)`: The activities of the execution of the key, in the order the workflow started them, each with
  its journal name, whether it ended and its result. `activities.names()` and `activities.reused()` cover the whole
  session, and only the end check reads them.
- `allocations(key)`: What the memory sequencer did for the execution of the key: `Allocated`, `Released` and
  `Abandoned`, on the same `order` as the hook events. An end is recorded before the sequencer is asked and an
  allocation after it answered, so an allocation with a higher `order` than an end was given after it.
- `cancel(key)`: Sends the signal and returns once the execution took it into account or ended. It returns at once for
  an execution that is not started or that is held. A `bump` and a `cancel` that are both sent before the workflow
  reads either cannot be told apart: send one, wait for what it does, then send the other.

The world adds the methods of its node:

- `produceBlock` (every world): With `ManualBlocks`, close one block with what the node holds and can land. Without it,
  wait until the head of the node moved by one block.
- `dropFromPool(attempt)` (`DropFromPool`): Make the node forget the attempt.
- `raiseMinimumFee(percent)` (`RaiseMinimumFee`): Make the node take into a block only what pays `percent` of the first
  fee, and make `prepare` answer that fee from then on.
- `reorganise` (`Reorganise`): Remove the last block, without putting its transactions back in the pool. On a real
  node, put a block without them at that height: an adapter cannot tell a shorter chain from a node that lags.
- `outbid(key, percent)` (`ReplaceByFee`): Send, from the same account at the sequence of the last attempt of `key`,
  another transaction paying `percent` of its fee.
- `passValidity(key)` (`Expiry`): Return once no attempt signed so far for `key` can enter a block, and none did. With
  `ManualBlocks`, close blocks without them. Without it, wait for the chain: the story withheld these attempts.
- `useSequence(key)` (`ForeignTransaction`): Land, in a confirmed block, a transaction of the account that is no
  attempt, at the sequence of the first attempt of `key`. The story withheld that attempt.

For a capability the world lacks, the method is `() => World.lacking("<Capability>")`: a step checks the capability
before it calls the method.

### What each capability promises

A world declares its capabilities with `World.declare({ lane, present, absent })`. It throws when a capability is
neither in `present` nor in `absent`, so a new capability of the vocabulary breaks every world that has not decided
on it. The lane gives `CounterLane` and `Sequences`, `LeaseLane` and `Sequences`, or `NoneLane`.

- `CounterLane`, `LeaseLane`, `NoneLane`: The lane of `submission.lane`, as in `docs/concepts.md`.
- `Sequences`: A transaction carries a sequence, and the chain stores one transaction per sequence of an account.
- `ManualBlocks`: The node closes a block only in `produceBlock`. A transaction sent to it stays out of the chain until
  then. `open` puts the node in that state, and gives it back when its scope closes.
- `VisiblePool`: `statusOf` reads `Pending` for an attempt the node holds outside a block.
- `ReplaceByFee`: Before any expiry, `replace` signs a transaction that pays more at the same sequence, and the node
  takes it in place of the earlier one.
- `FillSequence`: The chain has `fill`, and a sequence left unused holds the later ones back.
- `DropFromPool`, `RaiseMinimumFee`, `Reorganise`: The method of the same name above.
- `Expiry`: An attempt carries an expiry, `statusOf` reads `Expired` once the chain proves it, and `passValidity` gets
  the chain there in the time of a test. Choose the shortest validity the chain allows that is longer than a story: the
  simulated chain uses 10 blocks.
- `WithholdBroadcast`: The session answers `withhold`, `deliver` and a `Swallowed` refusal. `Executions.make` implements
  them for every chain, so a world built on it has this capability.
- `RefuseBroadcast`: `refusals.retryable` is an error of `broadcast` that the `isFinal` of the chain refuses.
  `Executions.make` fails a broadcast with it, before or after the node took the transaction. A world may produce the
  error on its node instead, in its own `refuseBroadcasts`.
- `RefuseBroadcastForGood`: `refusals.final` is an error that the `isFinal` of the chain accepts at the `broadcast`
  step. Declare it absent when the adapter has no such error.
- `FailInBlock`: `payloadOf(key, "FailsInBlock")`, with `onSigned` when needed, gives a transaction that passes `prepare`
  and fails in its block, where it uses its sequence.
- `FailAtPrepare`: `payloadOf(key, "FailsAtPrepare")` gives a payload whose `prepare` fails with an error the `isFinal`
  of the chain accepts.
- `ForeignTransaction`: `useSequence` above.
- `ProviderFaults`: A provider stands between the workflow and the node, and `session.provider.fail` makes its next
  requests of a role fail. The node of the world stays healthy, and the world reads it without the provider.
- `StaleProvider`: `session.provider.lag` and `alternate` make that provider answer its reads as a node that stopped
  following the chain when the step ran, until `recover`.
- `TwoEndpoints`: The chain layer of the session has two endpoints, each behind a provider of its own.
- `PrepareReads`: `prepare` sends a read no other step of the workflow sends, so a story can fail it alone.
- `HeadInAnswers`: The answer of the node to the read of a transaction carries the head of the node that answered, as
  the `context.slot` of Solana and the `latestLedger` of Stellar RPC.

`Provider.withProxy` decides the last five. A world of a real node spreads `World.withoutProvider` in its `absent`,
and the simulated worlds give their own reason.

An absent capability has a reason that names the cause in the chain or in its node, in one clause, as in
`Expiry: "an EVM transaction carries no expiry: it is valid until its nonce is used"`. The runner prints it next to
each story it skips.

### Time and waiting

A live world sets `live: true`, and its stories run in real time, with a timeout of 60 seconds each. `until(what,
condition)` polls `condition` and dies with `what` after its own timeout, which must cover the longest wait of the
chain: the finality of a block, and the expiry of an attempt for `passValidity`. Keep `rebroadcastAfter` and
`replaceAfter` at one hour unless the story gives them, so that only a step of the story moves an attempt.

### A world whose node is not here

Set `disabled` to the reason, as `"SOLANA_RPC_URL is not set"`. The runner skips the suite and prints the reason.

## A provider that fails

`FaultProxy.start({ upstream })` starts an HTTP server of `node:http` in front of the JSON-RPC endpoint of a node. It
forwards every POST unchanged, and relays the bytes of the answer, until a story scripts a fault. It knows no chain:
the names of the methods come from the world. `FaultProxy.test.ts` tests it without a node.

A rule names a method, or `"*"`, the requests it leaves alone (`skip`) and the ones it applies to (`times`):

| Fault                         | What the client sees                                                             | The node                              |
| ----------------------------- | -------------------------------------------------------------------------------- | ------------------------------------- |
| `LoseAnswer` with `Close`     | a transport error                                                                | received the request and did the work |
| `LoseAnswer` with `Hang`      | no answer: its own timeout                                                       | received the request and did the work |
| `Drop` with `Close` or `Hang` | a transport error, or its own timeout                                            | received nothing                      |
| `Status`                      | an HTTP status, with an empty body or the JSON body given, and the headers given | received nothing                      |
| `Error`                       | a JSON-RPC error object, in a reply of status 200 or of the status given         | received nothing                      |
| `Delay`                       | the answer of the node, later                                                    | received the request later            |

`show("Stale")` freezes a view of the node: the head as the node answers it at that moment, the state read at that
head, and no transaction sent since. `show("Alternate")` answers each read with the node or with the frozen view, as
two nodes behind a load balancer, in an order that is the same on every run. With a list of methods, the frozen view
answers these alone: the head comes from the node and the transactions from the lagging one. A world gives the
methods of its chain: the reads of the head (`freeze`), and how a lagging node answers each read (`stale`).

A batch is answered entry by entry, and a fault that ends the HTTP exchange of one entry ends the one of its batch.

### Decorating a world

`Provider.withProxy(world, options)` gives the world of a real node a provider: one proxy in front of `upstream`,
and a second one in front of `second`, the same node or another one, for `TwoEndpoints`. The name of the world says
so, as `go-ethereum behind a provider with two endpoints`. The chain layer of that world has a timeout of 2 seconds,
2 retries and 50 milliseconds between them, so that a story can wait for a timeout.

A world takes part in three places, as `packages/evm/test/utils/worlds.ts` does:

- It exports the `Provider.Options` of its chain: the methods behind each role (`broadcast`, `sequence`, `prepare`,
  `transaction`), the reads a lagging node answers differently, and its decision on `HeadInAnswers`.
- `open` reads `Provider.Current`, and builds a second chain layer on the endpoints of the provider when there is
  one.
- It gives `Executions.make` that layer as `layer`, for the workflow, and the layer of the node as `direct`, for
  what the world reads and does itself: `statusOf`, `nextSequence`, `broadcastAgain`, the blocks and the funds.

A story file of its own runs `run([Provider.withProxy(world, options)], stories)` with the stories of `outage.ts`,
which `all.ts` does not list. `Outage.withoutTwins` leaves out the stories that tell another one again with one value
changed, for a node whose transactions take seconds to be final. `Outage.getsThroughADocumentedError` makes the story
of an error a provider documents: the story file of a chain gives it the HTTP status and the error object, with the
page of the public documentation they come from, and adds none when no such page exists.

### In the process or through the proxy

- A broadcast that fails with a given error of the adapter, or that never leaves the process, is injected in the
  process: `RefuseBroadcast`, `RefuseBroadcastForGood` and `WithholdBroadcast`, on every world. The simulated worlds
  have nothing else, as their chain is an object of the test.
- What a provider does to the bytes on the wire goes through the proxy: a lost answer, a timeout, an HTTP status, a
  JSON-RPC error as a provider words it, a second endpoint, a node that lags. These stories exercise `JsonRpc`, the
  codes of the chain and the adapter, which an injected error skips.

### What the proxy does not model

- A frozen view is one node that stopped: it does not follow the chain late, and it keeps its pool as the node has
  it.
- Only the methods the world lists are frozen. A method the adapter starts to use is answered by the node until the
  world lists it.
- The answers a frozen view replays went through `JSON.parse`: an integer above 2^53 would be rounded.
- A WebSocket, a streamed answer, TLS and the latency of a network are out of its scope.

## Writing a story

```ts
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
```

- The name is the behaviour, as a sentence whose subject is the workflow.
- `requires` lists every capability the steps use. A step whose capability is missing from the world fails and names
  it. A story never reads the name of a world. A behaviour that differs by lane is told once per lane, with the lane
  in `requires`, as `lanesWithoutFill` does in `common.ts`.
- `Story.make(options)` takes `confirmations` and the `policy` of the workflow.
- A story that must also run where blocks come by themselves keeps its attempt from the node with
  `given.aTransactionThatNeverReachesTheNode`, and reads the hooks with `then.theHooksWereToldBesideInclusions`. A
  story that needs a transaction to wait in the node requires `ManualBlocks`.
- The end check fails a story that leaves an execution running, an outcome no step asserted or an attempt no step
  observed. End each execution, and assert each outcome.
- Add the story to the `stories` array of its file.
- A story that shows a defect too large to fix with it carries `knownFailure: { reason }`: the runner reports it as
  skipped with the reason, and runs it with `STORIES_KNOWN_FAILURES=1`. With `unless: "<Capability>"`, it is a known
  failure only on the worlds that lack the capability. Remove the mark with the fix.

### Adding a step

A step is one sentence in `Story.ts`, built with `step(kind, sentence, effect)` of the core. Use the terms of
`docs/concepts.md` (attempt, sequence, lane, filler, replacement, outcome), one term per concept, and name a key in
the sentence. A step that uses a capability starts with `need("<Capability>")`. A `then` step waits with
`session.until` for what the workflow does later, and reads once what must already be true. Do not lower an
expectation to make a world pass: add a capability, and let the world declare it absent.

A step must hold on a node that closes its blocks in real time, where the workflow and the chain move between two
steps:

- Wait on the key: the hook events of the key, or `session.activities.of(key)`. A second execution starts activities
  with the journal names of the first, so the names of the whole session tell nothing.
- Wait for the end of an activity, and read its result, when the next step depends on what it did. An activity that
  started may still sign or send.
- Count what a step already asserted, as `itIsIncluded` and `aReplacementIsSent` do, and accept an event that was told
  before the step ran.
- Order two executions by what orders them in the workflow: the lease, read with `session.allocations`. The final
  hook event of an execution is emitted after its lease is released.
- A step that reads a transaction waiting in the node starts with `need("ManualBlocks")`. Without it, read the hooks
  with `then.theHooksWereToldBesideInclusions`, and assert in a step only what no block can change.

### Steps and stories of one chain

A story of what one node does differently lives in the package of its chain, as
`packages/evm/test/utils/clientStories.ts`, and is given to `run` after the shared ones, for the world of that node
alone. It is written with the shared steps. `Story.make` also answers `extension`, for the steps that read what only
the session of that chain has, as the fees of an attempt: `session`, the `step` and `need` of the core, and `observe`,
which tells the end check that a step named an attempt. The world of the chain gives its own session back from the
shared one, as `sessionOf` of `packages/evm/test/utils/worlds.ts`. The rules above hold for these steps too.
A chain with many steps of its own gives them a vocabulary, as `packages/stellar/test/stories/StellarStory.ts`.

### Adding a capability

Add it to `World.Capability` and to `World.capabilities`, state its promise in the table above, and give every world
its decision: `World.declare` fails for a world that has none.

## The exploration

A story tells one behaviour somebody thought of. The exploration plays sequences nobody wrote: it draws actions from
`exploration/Actions.ts` (submit, produce a block, let time pass, cancel, bump, drop from the pool, raise the minimum
fee, reorganise, lose or refuse a broadcast, stop the runner in a broadcast, and so on), plays each sequence on a
fresh simulated chain, and checks the invariants of `exploration/Invariants.ts` after each action and once the chain
is left alone. A sequence that breaks one is shrunk and reported as a story.

```sh
# the budget of a pull request: 1000 sequences per lane with seed 1
pnpm vitest run packages/workflow/test/TransactionWorkflow.exploration.test.ts

# a larger one, as the `Exploration` job of `nightly.yml` runs it with the seed it prints
STORY_EXPLORE_RUNS=20000 STORY_EXPLORE_SEED=random \
  pnpm vitest run packages/workflow/test/TransactionWorkflow.exploration.test.ts --reporter=verbose
```

`STORY_EXPLORE_RUNS` is the number of sequences per lane, `STORY_EXPLORE_SEED` a number or `random`, and
`STORY_EXPLORE_STEPS` the longest sequence (30). A run is the same for the same seed, runs, steps and code. With
`--reporter=verbose` a run that passes prints its seed and how many steps it ran.

### A story, an action or an invariant

- Write a story for a behaviour that a reader must find by its name, that a real node must show, or that needs an
  exact moment: the stories run on every world, the exploration on the simulated chain only.
- Add an action when the chain, the node, the network or the operator can do something no action does yet. It names
  the capability it requires, reads its precondition from the observed `State` only, and its sentence reads as a step.
  List its usual argument first: a failing sequence shrinks towards it.
- Add an invariant for a promise that holds whatever happened before, as one sentence a product owner can read. Mark
  it `holds: "atTheEnd"` when it holds only once the chain is left alone. When a sequence breaks it, the sentence was
  wrong or the code is: do not weaken the sentence to pass.

### Replaying a counterexample

The report of a failing run ends with the two ways to play it again:

```
Found by sequence 17200 of seed 100, and shrunk 7 times from 16 steps.
As a fixed test:
{
  config: { confirmations: 0, rebroadcastAfter: 4, replaceAfter: 6, feeMultiplier: 1.1, feeCapPercent: null, maxAttempts: 5 },
  steps: [
    ["refuse the next broadcasts", { broadcasts: 2 }],
    ["submit", { key: "alice/payment-2" }],
    ["cancel", { key: "alice/payment-2" }]
  ]
}
```

- The fixed test: paste the object into `exploration/found.ts` with a name and what it showed. It then runs as one test
  per lane, alone with `-t "<its name>"`, and it depends on the names and the arguments of its actions only. A sequence
  of a bug that is not fixed yet takes a `skip` with the reason in the list given to `replay`.
- The seed: `STORY_EXPLORE_SEED=100 STORY_EXPLORE_RUNS=20000` finds the sequence again, on the same commit and with the
  same `STORY_EXPLORE_STEPS`.

When the bug is in `src`, also write it as a story in the file of its behaviour family: the story runs on the real
nodes, and the fixed sequence does not.

### What the exploration cannot reach

It runs on the simulated chain and the test clock: a real node, real time, two runners in two processes and the SQL
sequencer are out of its reach. The runner it stops loses one execution in the middle of a `broadcast` activity, as
the memory engine can model it. A reorganisation is no deeper than the last confirmed block and forgets the
transactions of the executions only, and a final refusal is answered only for a transaction the node never received:
these are the premises of the promises, not faults the workflow survives.

## Process kills

The stories of `crash/` run the workflow in a runner that is a process of its own, kill it with SIGKILL and start
another one on the same storage. They tell what a deployment gets back after a crash: the execution ends, the chain
holds one transaction of the business key, and the hooks got one final event.

```sh
# a PostgreSQL server and a node: a world whose variables are not set is skipped
docker run --detach --publish 5432:5432 --env POSTGRES_PASSWORD=postgres postgres:17-alpine -c max_connections=300
export WORKFLOW_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run packages/evm/test/EvmSubmission.crash.stories.test.ts
# with the kills after each record, as the night runs them
STORY_CRASH_ALL=1 GETH_RPC_URL=http://127.0.0.1:8545 pnpm vitest run packages/evm/test/EvmSubmission.crash.stories.test.ts
# the Lease lane, on the local Stellar network of `packages/stellar/test/utils/quickstart.ts`
QUICKSTART_RPC_URL=http://127.0.0.1:8000/rpc pnpm vitest run packages/stellar/test/StellarSubmission.crash.stories.test.ts
# several runners that arrive and leave, and every story of them with `STORY_CRASH_ALL`
ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run packages/evm/test/EvmSubmission.crash.runners.stories.test.ts --reporter=verbose
# what the runners print
WORKFLOW_RUNNER_LOGS=1 ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm vitest run packages/evm/test/EvmSubmission.crash.stories.test.ts -t "broadcast/1 ran"
```

### The runner and its storage

A runner is `node <entry script of the chain>`, as `packages/evm/test/utils/crashRunner.ts`: `crash/RunnerProcess.ts` wires
the workflows of the accounts over the real `Submission` of the chain with `ClusterWorkflowEngine` on
`NodeClusterSocket` with SQL storage, `Sequencer.layerSql` and `TransactionHooks.layerTransactional`, all on one
PostgreSQL database. It is the wiring of the package README for a deployment, and the one
`TransactionWorkflow.runners.test.ts` already kills: the memory engine keeps nothing across a process, and
`Sequencer.layerSql` runs on PostgreSQL only. Each story has its own database.

The test process is a client of the cluster (`clientOnly`): it stores the request of a business key, a `cancel` or a
`bump` in the database and reads the outcome there, whether a runner is alive or not. It drives the node directly:
blocks, pool, the transactions of the accounts on the chain. The hook of the runner writes two tables:

| table             | written                                           | a row is                     |
| ----------------- | ------------------------------------------------- | ---------------------------- |
| `hook_events`     | through the `SqlClient` of the hook activity      | one event that committed     |
| `hook_deliveries` | through another connection, which commits at once | one call of the hook handler |

### Why a session of its own

`Executions.ts` runs the workflow in the test process, on the memory engine and the test clock, and its `World`
answers each call of the `Submission`. A runner in another process shares none of it: it reaches the node by itself,
and the test sees it through the database and the node only. `crash/World.ts` is therefore a second domain on the
story core, with its own `Session` (`Processes.ts` is the part every chain shares) and its own vocabulary in
`crash/Story.ts`. It uses the capabilities of `World.ts` to tell which stories a node can play, and `core/` imports
neither.

### Kill points

A runner started with a kill point writes the point to a file and sends itself SIGKILL there. The point is an
activity of the execution of one business key, and a side of its durable record:

- `BeforeRecord`: the activity did its work and the engine has not stored its result. A new runner runs it again.
  After `broadcast/1` this is the window where the node holds a transaction the journal does not know.
- `AfterRecord`: the engine stored the result and the workflow has not read it. A new runner reads the record.

`killPoints.ts` has one story per activity and side, in four families:

| family       | activities                                                                                                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| confirmation | `prepare`, `hook:Prepared/1`, `sequence`, `sign/1`, `hook:Signed/1`, `cancel-check/1`, `broadcast/1`, `hook:Broadcast/1`, `observe/1`, `observe/2`, `release`, `hook:Confirmed/1` |
| replacement  | `replace/1`, `hook:Signed/2`, `broadcast/2`, `hook:Replaced/1`                                                                                                                    |
| fill         | `fill/1`, `hook:Signed/2`, `broadcast-fill`, `release`, `hook:Cancelled/1`                                                                                                        |
| cancellation | `cancel-check/1`, `abandon/1`, `hook:Cancelled/1`                                                                                                                                 |

These four families need a node that closes a block when the story asks and shows its pool, and the cancellation
family a `Counter` lane: they run on Anvil and go-ethereum. `lease.ts` has the stories of a `Lease` lane, which run on
the local Stellar network, where a ledger closes every second: a kill at each activity of a submission that lands
except the ones that read the node, a kill where the account goes from one submission to the next (`release` of the
first, `sequence` and `sign/1` of the second), a submission stored behind a dead holder, and a submission cancelled
before it took the account.

`restarts.ts` tells what happens around a dead runner: a block that takes the transaction, and a submission, a
`cancel` and a `bump` stored while no runner is alive. It also has two runners alive on one storage: the first one
stops running (SIGSTOP) and keeps its process, a second one at another address takes its executions once the shard
locks of the first expired, and the first one then runs again.

- It stops inside `broadcast/1`, after the node took the transaction and before the record: the second runner sends
  the same transaction again, the first one reads the stored result when it runs again, and one transaction lands.
- It stops while it waits for a block, and a `bump` comes: one replacement is signed. The story requires
  `FencedRunners`, which every world declares present: the workflow reads the stored winner of each race back, so the
  first runner continues from what the second one stored. In 0.2.0 a replay signed a second replacement, about 1 run
  in 9 on a busy machine.

`frozen.ts` has the other stories of a runner that stops running and runs again next to a second one: it stops after
the work of `sign/1`, of `hook:Signed/1` and of each activity of a bump (`replace/1`, `hook:Signed/2`, `broadcast/2`,
`hook:Replaced/1`), while a `bump` and then a `cancel` reach the second runner, and twice in one execution. On a
`Lease` lane it stops after the work of `sign/1`, `hook:Signed/1` and `broadcast/1`, and runs again as soon as the
second runner stored that activity. Each story ends with one transaction per attempt, each event committed once, and
the handler of the hook the first runner stopped in delivered twice. On the `Lease` lane both runners run the
execution from that activity on, and the handler of a later event runs once or twice: it ran twice for `Broadcast` in
1 run of 18 on Stellar quickstart.

After the first runner runs again, an execution sometimes waits for a message that runner claimed and no runner runs,
in 2 of 180 stories on a busy machine: `docs/concepts.md`, "Stale runners", has the cause in effect 4.2.0 and its 10
minutes. In a story where a runner ran again, the wait for the end of an execution therefore releases the claims on
the messages of that execution when the end did not come within 10 seconds, as the 10 minutes of effect do, and
prints `the execution of <key> waits for a claimed message: its claims are released`. Every assertion on the
transactions, the events and the deliveries stays as it is.

The sessions of a runner have `idle_in_transaction_session_timeout` at 4 seconds (`crash/Wire.ts`), below
`shardLockExpiration` minus `shardLockRefreshInterval`, as the same section asks of a deployment. Without it a runner
stopped inside the transaction that stores a reply kept the second runner from the execution: 4 of 80 stories failed
that way on a busy machine, and 0 of 180 with it.

A pull request runs the `BeforeRecord` stories, the stories of `lease.ts` on that side, the restarts and the stories
of `frozen.ts`. The night
adds the `AfterRecord` ones with `STORY_CRASH_ALL`.

Every story ends on `then.nothingIsLeftBehind()`, the invariants of `Invariants.ts`: every execution ended, one
transaction of the key on the chain when it landed and none otherwise, the stored hash is the one on the chain, no
allocation is held, each allocated sequence is used by one transaction, no sequence is used by two business keys,
and the node holds nothing of the account outside a block.

### What the hooks are told across a crash

`then.theHooksWereTold` and the invariants assert what `docs/concepts.md` promises:

- Each event is delivered at least once, with the same `idempotencyKey` and the same content each time. The handler
  runs a second time for one event exactly when the runner died after the hook ran and before its record
  (`BeforeRecord` of `hook:<Event>/n`), or while it ran. This holds for the final event too.
- What a transactional hook writes through the `SqlClient` of its activity commits once per event: a delivery that
  the kill interrupted left no row.
- One final event commits per execution. It is the last one, and it tells the outcome the engine stores.

### Random kills

`Random.ts` plays rounds of 3 to 6 executions on one account, then on two, with 2 to 5 runners killed one after the
other: at a kill point drawn from the seed, or from outside after a delay drawn from it. It draws blocks between the
kills, cancels on a chain that has `fill` and bumps on one that replaces by fee. A last runner then ends every execution, and the invariants are checked.

```sh
STORY_CRASH_SEED=1754820862 STORY_CRASH_KILLS=200 ANVIL_RPC_URL=http://127.0.0.1:8545 \
  pnpm vitest run packages/evm/test/EvmSubmission.crash.random.test.ts
# the round a report names, alone
STORY_CRASH_SEED=1754820862 STORY_CRASH_ROUND=3 ANVIL_RPC_URL=http://127.0.0.1:8545 \
  pnpm vitest run packages/evm/test/EvmSubmission.crash.random.test.ts -t "one account"
```

The run prints its seed, drawn when `STORY_CRASH_SEED` is not set. The seed fixes the keys, the kill points, the
actions and the delays of a round, all drawn before the round runs. What the runners do in real time is not fixed: a
kill from outside lands where the runner is after its delay, and an action on an execution that ended by then does
nothing. A round replayed from its seed can therefore pass: the report of a failing round lists what happened in it,
with the times.

### Several runners

`severalRunners.ts` has the stories of runners that arrive and leave on one storage while executions are in flight.
Each runner has its own address, and a client process, which is `node <entry script>` with the `Client` role, sends
every submission and signal: it is a member of the cluster that is assigned no shard (`clientOnly`), as the API
process of an application.

| story               | moves                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------- |
| rolling deployment  | a runner joins, then the oldest one leaves, until every runner is replaced              |
| scale up and down   | a runner joins while an execution is in flight on every shard, then leaves with SIGTERM |
| every runner killed | all die at once, signals are stored while none is alive, and as many start together     |
| crash loop          | a runner joins and is killed 4 times at one address, next to healthy ones               |

A rolling deployment is told twice: the old runners leave with SIGTERM, which `NodeRuntime.runMain` turns into the
interruption of the layer of the runner, and with SIGKILL, as a pod that outlives its termination grace period. Its
client process is replaced too, and the new one waits for the outcome of an `execute` to the end. Each story runs on
one account and on two, with the traffic of its lane around each move:

- on a `Counter` lane whose node holds its pool (Anvil, go-ethereum), an execution that waits for a block, one that
  is bumped, one that is cancelled and one that is submitted, the last three as the runner leaves;
- on a `Lease` lane (Stellar quickstart), three executions that wait for the account one behind the other, one that
  is cancelled before it is submitted and one that is submitted as the runner leaves.

A pull request runs five stories: the rolling deployment of 3 runners with SIGTERM on two accounts and with SIGKILL on
one, the scaling of 2 runners on two accounts, 3 runners killed at once on one account, and the crash loop next to 2
runners on two accounts. `STORY_CRASH_ALL` adds the others, with up to 4
runners, 5 alive at once.

A runner appends a line to a trace file when an activity starts in its process, when its body runs and ends, when
its result is stored and when it is interrupted. `then.theHandoversAreReported` reads in it how long each execution that changed runner had none,
from the signal its runner received or from the interruption of its activity to the first activity in the next
runner, and prints the shortest, the median and the longest time for each reason: `Stopped` (SIGTERM), `Killed`,
`Rebalanced` (the shards were assigned again while its runner stayed alive) and `Frozen`. A story fails when an
execution waits longer than `shardLockExpiration` after a SIGTERM or a join: only a killed runner makes its executions
wait for its shard locks. `STORY_CRASH_SHARDING=defaults` runs the sessions on the defaults of `ShardingConfig` in
place of the short delays of `Wire.ts`, to measure what a deployment that sets nothing waits for.

`RandomRunners.ts` is the randomized mode: rounds of 4 to 8 executions, started with 1 to `STORY_CRASH_RUNNERS`
runners (3 by default), in which runners join, receive SIGTERM, are killed and stop running for less than a third
of `shardLockExpiration`, while a client process submits, cancels and bumps. The runners left at the end of a round
end every execution, and a runner that ended by itself breaks the round.

```sh
STORY_CRASH_SEED=1754820862 STORY_CRASH_EVENTS=200 STORY_CRASH_RUNNERS=4 ANVIL_RPC_URL=http://127.0.0.1:8545 \
  pnpm vitest run packages/evm/test/EvmSubmission.crash.runners.random.test.ts --reporter=verbose
```

### A runner for another chain

Three files, as the ones of `packages/evm/test/utils`: `crashChain.ts` builds the workflows of the accounts over
the `Submission` and is imported by the runner and by the test, `crashRunner.ts` is the entry script, and
`crashWorlds.ts` is the session that drives the node. `node` runs the first two as they are, removing the types
only: they import by relative path with the `.ts` extension, and use no enum.
