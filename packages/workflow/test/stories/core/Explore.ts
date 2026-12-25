// A search for the sequences nobody wrote a story for. A domain gives named actions, each with a precondition on an
// observable state and an arbitrary for its arguments, and named invariants. `explore` generates sequences of actions,
// plays each one on a world it opens for it, checks the invariants after each step and at the end, shrinks a failing
// sequence and reports it as a story. This module knows no domain, as `Story.ts`.
//
// Generation and shrinking are the ones of `effect/Arbitrary` (effect 4.2.0): a sequence is generated before it is
// played, and a step whose precondition does not hold when its turn comes is skipped, as `fc.commands` of fast-check
// does. A run is the same for the same seed as long as the world is: a domain that reads the clock or a random
// number outside what `open` builds breaks the replay.
import * as Arbitrary from "effect/Arbitrary"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Story from "./Story.ts"

// One thing the world or its operator does. `name` names the action in a replay, and is unique in an exploration
export interface Action<Capability extends string, Session, State, Args> {
  readonly name: string
  // the kind of the step in the report, `when` by default
  readonly kind?: "given" | "when" | undefined
  // the capabilities the action uses: a world that lacks one explores without the action
  readonly requires?: ReadonlyArray<Capability> | undefined
  // The arguments, which a replay prints as a literal: plain data, with no function and no class instance
  readonly args: Arbitrary.Arbitrary<Args>
  // how often the action is drawn, next to the other ones: 1 by default
  readonly weight?: number | undefined
  // the step as the report tells it, without its kind
  readonly sentence: (args: Args) => string
  // The precondition: the step is skipped when it answers `false` on the state observed before it. It reads nothing
  // but its two arguments
  readonly enabled?: ((state: State, args: Args) => boolean) | undefined
  // A failure and a defect both fail the step, and the sequence with it
  readonly run: (session: Session, args: Args) => Effect.Effect<void>
}

// gives `action` the types of a domain, so that each action infers the type of its arguments
export const action =
  <Capability extends string, Session, State>() =>
  <Args>(action: Action<Capability, Session, State, Args>): Action<Capability, Session, State, any> => action

// A property of the product, as one sentence. `check` answers one line per thing that breaks it, on one observed
// state: what the invariant needs of the past, the domain keeps in its state
export interface Invariant<State> {
  readonly sentence: string
  // `always`: after the world is opened, after each step and at the end. `atTheEnd`: once the world is at rest
  readonly holds?: "always" | "atTheEnd" | undefined
  readonly check: (state: State) => ReadonlyArray<string>
}

export interface Exploration<Capability extends string, World, Config, Session, State> {
  readonly name: string
  // what a sequence starts from, generated and shrunk with its steps: plain data, as the arguments of an action
  readonly config: Arbitrary.Arbitrary<Config>
  // the `given` sentences of a configuration, without their kind
  readonly given: (config: Config) => ReadonlyArray<string>
  // opens what one sequence runs on: two sequences share nothing but the world
  readonly open: (config: Config) => Effect.Effect<Session, never, World | Scope.Scope>
  // Reads the state the preconditions and the invariants are given. It is called once the world is opened, after each
  // step and after `rest`
  readonly observe: (session: Session) => Effect.Effect<State>
  // listed from the simplest: a failing sequence shrinks towards the first ones
  readonly actions: ReadonlyArray<Action<Capability, Session, State, any>>
  readonly invariants: ReadonlyArray<Invariant<State>>
  // what ends every sequence before the invariants that hold `atTheEnd` are checked, as a `when` sentence
  readonly rest?:
    | { readonly sentence: string; readonly run: (session: Session) => Effect.Effect<void> }
    | undefined
  // wraps the run of one sequence, the opening of its session included: where a domain gives each sequence its own
  // clock
  readonly isolate?: (<A>(run: Effect.Effect<A, never, World>) => Effect.Effect<A, never, World>) | undefined
}

// one step of a sequence: the name of its action and its arguments
export type Step = readonly [action: string, args: unknown]

export interface Sequence<Config> {
  readonly config: Config
  readonly steps: ReadonlyArray<Step>
}

export interface Options {
  // the number of sequences generated, 100 by default
  readonly runs?: number | undefined
  // The seed of the generation. `random` draws one, which the result carries. 1 by default
  readonly seed?: number | "random" | undefined
  // the most steps one sequence holds, 30 by default. The first sequences are short, and they grow to it
  readonly steps?: number | undefined
  // the most shrinking candidates played after a failure, 500 by default
  readonly shrinks?: number | undefined
  // the `Replay` line of a report: plays that sequence alone. The other options are then ignored
  readonly replay?: string | undefined
}

// The options a run reads from the environment, over `defaults`: `STORY_EXPLORE_RUNS`, `STORY_EXPLORE_SEED` (a number,
// or `random`), `STORY_EXPLORE_STEPS` and `STORY_EXPLORE_REPLAY`
export const optionsFromEnvironment = (
  defaults: Options = {},
  environment: Record<string, string | undefined> = globalThis.process?.env ?? {}
): Options => {
  const natural = (name: string): number | undefined => {
    const value = environment[name]
    if (value === undefined || value === "") return undefined
    const number = Number(value)
    if (!Number.isSafeInteger(number) || number < 0) throw new Error(`${name} is not a natural number: ${value}`)
    return number
  }
  const replay = environment["STORY_EXPLORE_REPLAY"]
  return {
    runs: natural("STORY_EXPLORE_RUNS") ?? defaults.runs,
    seed: environment["STORY_EXPLORE_SEED"] === "random" ? "random" : natural("STORY_EXPLORE_SEED") ?? defaults.seed,
    steps: natural("STORY_EXPLORE_STEPS") ?? defaults.steps,
    shrinks: defaults.shrinks,
    replay: replay === undefined || replay === "" ? defaults.replay : replay
  }
}

// What breaks a sequence: an invariant, with one line per thing that breaks it, or a step that failed
export interface Failure {
  readonly _tag: "BrokenInvariant" | "FailedStep"
  // the sentence of the invariant, or of the step
  readonly sentence: string
  readonly problems: ReadonlyArray<string>
}

interface Entry {
  readonly sentence: string
  readonly status: "passed" | "failed" | "skipped"
  // the step of the sequence the entry tells, `undefined` for a `given` of the configuration and for the rest
  readonly step: Step | undefined
}

// One sequence, played: the steps it ran, the ones a precondition skipped, and what broke it
export interface Played {
  readonly entries: ReadonlyArray<Entry>
  readonly failure: Failure | undefined
}

const marks = { passed: "+", failed: "x", skipped: "-" }

// the actions the world can run, and why it runs without the other ones
export const actionsOf = <Capability extends string, World, Config, Session, State>(
  exploration: Exploration<Capability, World, Config, Session, State>,
  world: Story.Capabilities<Capability>
): {
  readonly actions: ReadonlyArray<Action<Capability, Session, State, any>>
  readonly leftOut: ReadonlyArray<string>
} => {
  const names = exploration.actions.map((action) => action.name)
  const twice = names.find((name, index) => names.indexOf(name) !== index)
  if (twice !== undefined) throw new Error(`two actions of ${exploration.name} are named ${twice}`)
  const reasons = exploration.actions.map((action) => Story.unmet({ requires: action.requires ?? [] }, world))
  return {
    actions: exploration.actions.filter((_, index) => reasons[index]?.length === 0),
    leftOut: exploration.actions.flatMap((action, index) =>
      reasons[index]?.length === 0 ? [] : [`${action.name}: ${reasons[index]?.join("; ")}`]
    )
  }
}

const messageOf = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : String(error)
}

// Plays one sequence on a session it opens. With `strict`, a step that names no action of the world, or whose
// precondition does not hold, fails the sequence: a fixed test must not pass because it no longer runs
export const play = <Capability extends string, World, Config, Session, State>(
  exploration: Exploration<Capability, World, Config, Session, State>,
  world: Story.Capabilities<Capability>,
  sequence: Sequence<Config>,
  options: { readonly strict?: boolean | undefined } = {}
): Effect.Effect<Played, never, World> => {
  const { actions } = actionsOf(exploration, world)
  const run = Effect.gen(function*() {
    const entries: Array<Entry> = exploration.given(sequence.config).map((sentence) => ({
      sentence: `given ${sentence}`,
      status: "passed",
      step: undefined
    }))
    const broken = (state: State, atTheEnd: boolean): Failure | undefined => {
      for (const invariant of exploration.invariants) {
        if (invariant.holds === "atTheEnd" && !atTheEnd) continue
        const problems = invariant.check(state)
        if (problems.length > 0) return { _tag: "BrokenInvariant", sentence: invariant.sentence, problems }
      }
      return undefined
    }
    const session = yield* exploration.open(sequence.config)
    let state = yield* exploration.observe(session)
    const start = broken(state, false)
    if (start !== undefined) return { entries, failure: start }

    for (const step of sequence.steps) {
      const [name, args] = step
      const action = actions.find((each) => each.name === name)
      const sentence = action === undefined
        ? `when ${name}`
        : `${action.kind ?? "when"} ${action.sentence(args)}`
      if (action === undefined || (action.enabled !== undefined && !action.enabled(state, args))) {
        if (options.strict !== true) {
          entries.push({ sentence, status: "skipped", step })
          continue
        }
        entries.push({ sentence, status: "failed", step })
        const problem = action === undefined
          ? `${world.name} has no action named ${name}`
          : "its precondition does not hold: the sequence no longer applies"
        return { entries, failure: { _tag: "FailedStep", sentence, problems: [problem] } satisfies Failure }
      }
      const exit = yield* Effect.exit(action.run(session, args))
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
        entries.push({ sentence, status: "failed", step })
        return {
          entries,
          failure: { _tag: "FailedStep", sentence, problems: [messageOf(exit.cause)] } satisfies Failure
        }
      }
      entries.push({ sentence, status: "passed", step })
      state = yield* exploration.observe(session)
      const failure = broken(state, false)
      if (failure !== undefined) return { entries, failure }
    }

    if (exploration.rest !== undefined) {
      const sentence = `when ${exploration.rest.sentence}`
      const exit = yield* Effect.exit(exploration.rest.run(session))
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt
        entries.push({ sentence, status: "failed", step: undefined })
        return {
          entries,
          failure: { _tag: "FailedStep", sentence, problems: [messageOf(exit.cause)] } satisfies Failure
        }
      }
      entries.push({ sentence, status: "passed", step: undefined })
      state = yield* exploration.observe(session)
    }
    return { entries, failure: broken(state, true) }
  }).pipe(Effect.scoped)
  return exploration.isolate === undefined ? run : exploration.isolate(run)
}

// A value as the source of a test: the configuration and the arguments of a fixed sequence
export const print = (value: unknown): string => {
  // through a string: a number literal loses the digits of a bigint above 2 ** 53
  if (typeof value === "bigint") return `BigInt("${value}")`
  if (typeof value === "string") return JSON.stringify(value)
  if (value === null || typeof value !== "object") return String(value)
  if (Array.isArray(value)) return `[${value.map(print).join(", ")}]`
  const fields = Object.entries(value).map(([key, each]) =>
    `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${print(each)}`
  )
  return fields.length === 0 ? "{}" : `{ ${fields.join(", ")} }`
}

// the sequence as the argument of `replay`, one step per line
export const printSequence = <Config>(sequence: Sequence<Config>): string =>
  [
    "{",
    `  config: ${print(sequence.config)},`,
    "  steps: [",
    sequence.steps.map(([name, args]) => `    [${print(name)}, ${print(args)}]`).join(",\n"),
    "  ]",
    "}"
  ].filter((line) => line !== "").join("\n")

// the played sequence as a story: the steps it ran, and what broke it
const storyOf = (played: Played): string =>
  [
    "Steps of the story:",
    ...played.entries.flatMap((entry) =>
      entry.status === "skipped" ? [] : [`  ${marks[entry.status]} ${entry.sentence}`]
    ),
    ...(played.failure === undefined ? [] : [
      "",
      played.failure._tag === "BrokenInvariant"
        ? `Broken invariant: ${played.failure.sentence}`
        : `Failed step: ${played.failure.sentence}`,
      ...played.failure.problems.map((problem) => `  - ${problem}`)
    ])
  ].join("\n")

export interface Passed {
  readonly _tag: "Passed"
  readonly seed: number
  // the sequences generated
  readonly runs: number
  // the steps they ran, and the ones a precondition skipped
  readonly steps: number
  readonly skipped: number
  // the actions the world explores without, each with the reason
  readonly leftOut: ReadonlyArray<string>
}

export interface Failed<Config> {
  readonly _tag: "Failed"
  readonly seed: number
  // the sequences generated up to the failing one, and the ones played to shrink it
  readonly runs: number
  readonly shrinks: number
  // the shrunk sequence, without the steps a precondition skipped: what `replay` takes
  readonly sequence: Sequence<Config>
  readonly failure: Failure
  // what `Options.replay` takes to play the shrunk sequence again
  readonly replay: string
  readonly report: string
  readonly leftOut: ReadonlyArray<string>
}

export type Explored<Config> = Passed | Failed<Config>

// The parts of a `Replay` line, `<longest sequence>/<seed>/<token of effect/Arbitrary>`. The token is opaque: it is
// given back to `effect/Arbitrary` as it is, and the line carries what the report tells beside it
const replayOf = (line: string) => {
  const [, steps, seed, token] = /^(\d+)\/(-?\d+)\/(.*)$/s.exec(line) ?? []
  return steps === undefined || seed === undefined || token === undefined
    ? undefined
    : { token, seed: Number(seed), steps: Number(steps) }
}

const int = (maximum: number) => Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum })))

// Generates sequences and plays each of them. It answers the first one that breaks an invariant, shrunk, with its
// report: the steps as a story, the invariant, the seed, the `Replay` line and the sequence as a fixed test
export const explore = <Capability extends string, World, Config, Session, State>(
  exploration: Exploration<Capability, World, Config, Session, State>,
  world: Story.Capabilities<Capability>,
  options: Options = {}
): Effect.Effect<Explored<Config>, never, World> =>
  Effect.gen(function*() {
    const { actions, leftOut } = actionsOf(exploration, world)
    if (actions.length === 0) return yield* Effect.die(new Error(`${world.name} can run no action`))
    // a replay carries the longest sequence and the seed of the run that found it: the same token names another
    // sequence under another length
    const replayed = options.replay === undefined ? undefined : replayOf(options.replay)
    if (options.replay !== undefined && replayed === undefined) {
      return yield* Effect.die(
        new Error(`${options.replay} is not the \`Replay\` line of a report: <longest sequence>/<seed>/<token>`)
      )
    }
    const seed = replayed?.seed ??
      (options.seed === "random" ? Math.floor(Math.random() * 0x1_0000_0000) : options.seed ?? 1)
    const steps = replayed?.steps ?? options.steps ?? 30
    // one index per unit of weight: an action is drawn as often as its weight says
    const drawn = actions.flatMap((action, index) => Array.from({ length: action.weight ?? 1 }, () => index))
    const step = Arbitrary.flatMap(int(drawn.length - 1), (index): Arbitrary.Arbitrary<Step> => {
      const action = actions[drawn[index] ?? 0]
      if (action === undefined) throw new Error("no action was drawn")
      return Arbitrary.map(action.args, (args) => [action.name, args] as const)
    })
    const sequences = Arbitrary.all({
      config: exploration.config,
      steps: Arbitrary.array(step, { maxLength: steps })
    })

    let ran = 0
    let skipped = 0
    const result = yield* Arbitrary.checkEffect(
      sequences,
      (sequence) =>
        Effect.map(play(exploration, world, sequence), (played) => {
          for (const entry of played.entries) {
            if (entry.step === undefined) continue
            if (entry.status === "skipped") skipped += 1
            else ran += 1
          }
          return played.failure === undefined
        }),
      replayed === undefined
        ? { runs: options.runs ?? 100, seed, size: steps, maxShrinks: options.shrinks ?? 500 }
        : { replay: replayed.token }
    )
    if (result._tag === "Passed") {
      return { _tag: "Passed", seed, runs: result.runs, steps: ran, skipped, leftOut } satisfies Passed
    }
    if (options.replay !== undefined && result._tag === "ReplayMismatch") {
      // the token is a path in what the generator draws: it names the same sequence only for the same actions
      return yield* Effect.die(
        new Error(
          `the sequence of ${options.replay} breaks no invariant of ${exploration.name} on ${world.name}: either ` +
            "it is fixed, or the actions changed since the report, which the fixed test of the report does not depend on"
        )
      )
    }
    if (result._tag !== "Falsified") {
      return yield* Effect.die(
        new Error(`the exploration of ${exploration.name} did not run: ${Arbitrary.formatCheckFailure(result)}`)
      )
    }

    // played once more for its report: the sequence fails again when the world is the same for the same steps
    const played = yield* play(exploration, world, result.shrunkInput)
    const sequence: Sequence<Config> = {
      config: result.shrunkInput.config,
      steps: played.entries.flatMap((entry) =>
        entry.step !== undefined && entry.status !== "skipped" ? [entry.step] : []
      )
    }
    const failure: Failure = played.failure ?? {
      _tag: "FailedStep",
      sentence: "the sequence, played again",
      problems: ["it passes when it is played again: the world is not the same for the same steps"]
    }
    const report = [
      `The exploration of ${exploration.name} on ${world.name} found a sequence that breaks an invariant.`,
      "",
      storyOf({ entries: played.entries, failure }),
      "",
      `Found by sequence ${result.runs} of seed ${seed}, and shrunk ${result.shrinks} times from ` +
      `${result.initialInput.steps.length} steps.`,
      `Replay: ${steps}/${seed}/${result.replay}`,
      "As a fixed test:",
      printSequence(sequence)
    ].join("\n")
    return {
      _tag: "Failed",
      seed,
      runs: result.runs,
      shrinks: result.shrinks,
      sequence,
      failure,
      replay: `${steps}/${seed}/${result.replay}`,
      report,
      leftOut
    } satisfies Failed<Config>
  })

// Plays a fixed sequence, as a report prints it, and dies with its story when it breaks an invariant or no longer
// applies
export const replay = <Capability extends string, World, Config, Session, State>(
  exploration: Exploration<Capability, World, Config, Session, State>,
  world: Story.Capabilities<Capability>,
  sequence: Sequence<Config>
): Effect.Effect<void, never, World> =>
  Effect.flatMap(
    play(exploration, world, sequence, { strict: true }),
    (played) => played.failure === undefined ? Effect.void : Effect.die(new Error(storyOf(played)))
  )

// the story of a fixed sequence, whether it passes or not: what a test of a known counterexample asserts on
export const tell = <Capability extends string, World, Config, Session, State>(
  exploration: Exploration<Capability, World, Config, Session, State>,
  world: Story.Capabilities<Capability>,
  sequence: Sequence<Config>
): Effect.Effect<{ readonly played: Played; readonly story: string }, never, World> =>
  Effect.map(
    play(exploration, world, sequence, { strict: true }),
    (played) => ({ played, story: storyOf(played) })
  )
