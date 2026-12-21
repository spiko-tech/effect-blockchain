import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import { describe, expect, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"

const event: TransactionHooks.TransactionEvent = {
  _tag: "Prepared",
  workflow: "Transfers",
  key: "payment-1",
  attempt: 0,
  idempotencyKey: "0123"
}

class Database extends Context.Service<Database, { readonly rows: Array<string> }>()("test/Database") {}

describe("TransactionHooks", () => {
  it.effect("proceeds when the handler answers nothing, and runs it with the services of the layer", () =>
    Effect.gen(function*() {
      const rows: Array<string> = []
      const layer = TransactionHooks.layer((event) =>
        Effect.map(Database, (database) => void database.rows.push(event.idempotencyKey))
      )
      const hooks = yield* TransactionHooks.TransactionHooks.pipe(
        Effect.provide(layer),
        Effect.provideService(Database, { rows })
      )
      expect(yield* hooks.handle(event)).toBe("Proceed")
      expect(rows).toStrictEqual(["0123"])
      expect(hooks.transactional).toBe(false)
    }))

  it.effect("reports a refusal as a value and a failure as a HookError", () =>
    Effect.gen(function*() {
      const hooks = yield* TransactionHooks.TransactionHooks.pipe(
        Effect.provide(TransactionHooks.layerTransactional((event) =>
          event._tag === "Prepared" ? Effect.succeed("Refuse" as const) : Effect.fail("down")
        ))
      )
      expect(hooks.transactional).toBe(true)
      expect(yield* hooks.handle(event)).toBe("Refuse")
      const error = yield* Effect.flip(hooks.handle({ ...event, _tag: "Expired" }))
      expect(error).toBeInstanceOf(TransactionHooks.HookError)
      expect(error.cause).toBe("down")
    }))

  it.effect("reports a defect of the handler as a HookError, so that the event is delivered again", () =>
    Effect.gen(function*() {
      const hooks = yield* TransactionHooks.TransactionHooks.pipe(
        Effect.provide(TransactionHooks.layer(() => Effect.die("a bad deploy")))
      )
      const error = yield* Effect.flip(hooks.handle(event))
      expect(error).toBeInstanceOf(TransactionHooks.HookError)
      expect(error.cause).toBe("a bad deploy")
    }))

  it.effect("has a layer that proceeds on every event", () =>
    Effect.gen(function*() {
      const hooks = yield* TransactionHooks.TransactionHooks.pipe(Effect.provide(TransactionHooks.layerNoop))
      expect(yield* hooks.handle(event)).toBe("Proceed")
    }))

  it("tells the final events apart", () => {
    const tags = ["Prepared", "Signed", "Broadcast", "Replaced", "Included", "Reorganized", "Expired", "Stuck"] as const
    expect(tags.map((_tag) => TransactionHooks.isFinal({ _tag }))).toStrictEqual(tags.map(() => false))
    const final = ["Confirmed", "Failed", "SequenceTaken", "Cancelled", "Rejected", "Abandoned"] as const
    expect(final.map((_tag) => TransactionHooks.isFinal({ _tag }))).toStrictEqual(final.map(() => true))
  })
})
