// Reads the relayer and indexer metrics a test recorded, from a fresh registry
import * as Effect from "effect/Effect"
import * as Metric from "effect/Metric"

// the relayer and indexer metrics `effect` recorded, whether it succeeds or fails, as sorted
// `name attribute=value... count` lines, a gauge showing its value
export const recorded = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<Array<string>, never, R> =>
  Effect.gen(function*() {
    yield* Effect.exit(effect)
    return (yield* Metric.snapshot).flatMap((snapshot) => {
      if (!/^effect_blockchain_(relayer|indexer)_/.test(snapshot.id)) return []
      const attributes = Object.entries(snapshot.attributes ?? {}).map(([key, value]) => `${key}=${value}`).sort()
      const name = snapshot.id.replace("effect_blockchain_", "")
      if (snapshot.type === "Counter") return [[name, ...attributes, snapshot.state.count].join(" ")]
      if (snapshot.type === "Gauge") return [[name, ...attributes, snapshot.state.value].join(" ")]
      return []
    }).sort()
  }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
