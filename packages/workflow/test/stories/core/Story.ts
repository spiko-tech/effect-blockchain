// A behaviour story, written once and run on every world that has what it requires. This module knows no domain: a
// domain gives its world service, its capabilities and its vocabulary of steps, built on the cursor of `make`.
//
// `make` is a scoped Effect. Each step of the cursor records a full sentence when it runs, and a failing step reports
// the steps run before it. When the scope closes, the end checks the domain registered run, unless the story already
// failed, so that a failure reports only itself.
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"

// What a story reads of a world: its name, what it can do, and why it cannot do the rest
export interface Capabilities<Capability extends string> {
  readonly name: string
  readonly capabilities: ReadonlySet<Capability>
  // why the world lacks each capability that is not in `capabilities`
  readonly absent: Partial<Record<Capability, string>>
}

// A world as the runner registers it: `layer` provides the world service `World` of the domain. `live` runs its
// stories in real time. `disabled` is why it does not run here, such as a missing environment variable
export interface Definition<Capability extends string, World> extends Capabilities<Capability> {
  readonly live: boolean
  readonly disabled?: string | undefined
  readonly layer: Layer.Layer<World>
}

// A named story. `requires` lists the capabilities its steps use: a world that lacks one reports the story as
// skipped, with the reason. `knownFailure` is the defect that makes the story fail today: the runner reports it as
// skipped with that reason, and runs it when `STORIES_KNOWN_FAILURES` is set. With `unless`, the defect only shows in
// a world that lacks that capability, and the story runs in the other ones
export interface KnownFailure<Capability extends string> {
  readonly reason: string
  readonly unless?: Capability | undefined
}

export interface Story<Capability extends string, World> {
  readonly name: string
  readonly requires: ReadonlyArray<Capability>
  readonly knownFailure?: KnownFailure<Capability> | undefined
  readonly run: Effect.Effect<void, never, World | Scope.Scope>
}

export const story = <Capability extends string, World>(
  name: string,
  options: {
    readonly requires?: ReadonlyArray<Capability> | undefined
    readonly knownFailure?: KnownFailure<Capability> | undefined
  },
  run: Effect.Effect<void, never, World | Scope.Scope>
): Story<Capability, World> => ({
  name,
  requires: options.requires ?? [],
  ...(options.knownFailure === undefined ? {} : { knownFailure: options.knownFailure }),
  run
})

// the defect that makes `story` fail in `world` today
export const knownFailure = <Capability extends string>(
  story: { readonly knownFailure?: KnownFailure<Capability> | undefined },
  world: Capabilities<Capability>
): string | undefined =>
  story.knownFailure === undefined ||
    (story.knownFailure.unless !== undefined && world.capabilities.has(story.knownFailure.unless))
    ? undefined
    : story.knownFailure.reason

// why `world` cannot run `story`: one line per capability it lacks
export const unmet = <Capability extends string>(
  story: { readonly requires: ReadonlyArray<Capability> },
  world: Capabilities<Capability>
): ReadonlyArray<string> =>
  story.requires.filter((capability) => !world.capabilities.has(capability)).map((capability) =>
    `${world.name} lacks ${capability}: ${world.absent[capability] ?? "no reason given"}`
  )

// Receives the report of a failing story. The runner sends it to `annotate` of the Vitest test context
export const Reporter = Context.Reference<(report: string) => Effect.Effect<void>>(
  "effect-stories/Story/Reporter",
  { defaultValue: () => () => Effect.void }
)

export type Kind = "given" | "when" | "then"

export interface Cursor<Capability extends string> {
  // Defines a step: `kind` and `sentence` make the line of the report, and `effect` runs when the step is yielded.
  // An expectation that throws, a failure and a defect all fail the step
  readonly step: <A, E, R>(kind: Kind, sentence: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  // fails the step that yields it when the world lacks `capability`: the story must list it in `requires`
  readonly need: (capability: Capability) => Effect.Effect<void>
  // Registers an end check, which answers one line per thing the story left unsettled. The checks run in the order
  // they were registered when the scope closes, and the story fails with all their lines
  readonly atTheEnd: (check: () => ReadonlyArray<string>) => void
  // the sentences of the steps run so far, in order
  readonly steps: () => ReadonlyArray<string>
}

interface Entry {
  readonly sentence: string
  status: "running" | "passed" | "failed"
}

const marks = { running: "?", passed: "+", failed: "x" }

const reportOf = (entries: ReadonlyArray<Entry>): string =>
  ["Steps of the story:", ...entries.map((entry) => `  ${marks[entry.status]} ${entry.sentence}`)].join("\n")

const reported = new WeakSet<object>()

// puts the report in front of the message of the error a step failed with, once
const prefix = (cause: Cause.Cause<unknown>, report: string): void => {
  const error = Cause.squash(cause)
  if (!(error instanceof Error) || reported.has(error)) return
  reported.add(error)
  error.message = `${report}\n\n${error.message}`
}

export const make = Effect.fnUntraced(function*<Capability extends string>(
  world: Capabilities<Capability>
): Effect.fn.Return<Cursor<Capability>, never, Scope.Scope> {
  const report = yield* Reporter
  const entries: Array<Entry> = []
  const checks: Array<() => ReadonlyArray<string>> = []

  yield* Effect.acquireRelease(Effect.void, (_, exit) => {
    if (!Exit.isSuccess(exit)) return Effect.void
    const problems = checks.flatMap((check) => check())
    if (problems.length === 0) return Effect.void
    const text = [
      "The story ends with work it did not account for:",
      ...problems.map((problem) => `  - ${problem}`),
      "",
      reportOf(entries)
    ].join("\n")
    return Effect.andThen(report(text), Effect.die(new Error(text)))
  })

  return {
    step: (kind, sentence, effect) =>
      Effect.suspend(() => {
        const entry: Entry = { sentence: `${kind} ${sentence}`, status: "running" }
        entries.push(entry)
        return effect.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              entry.status = "passed"
            })
          ),
          Effect.tapCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void
            entry.status = "failed"
            const text = reportOf(entries)
            prefix(cause, text)
            return report(text)
          })
        )
      }),
    need: (capability) =>
      world.capabilities.has(capability)
        ? Effect.void
        : Effect.die(new Error(`${world.name} lacks ${capability}: the story must list it in \`requires\``)),
    atTheEnd: (check) => void checks.push(check),
    steps: () => entries.map((entry) => entry.sentence)
  }
})
