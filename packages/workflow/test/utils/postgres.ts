// What the PostgreSQL suites share. They run against a local server and are skipped without one:
//   docker run --rm -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:17-alpine -c max_connections=300
//   WORKFLOW_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm vitest run packages/workflow
import * as PgClient from "@effect/sql-pg/PgClient"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { randomBytes } from "node:crypto"

export const url = process.env.WORKFLOW_POSTGRES_URL ?? ""

// one pool, as one process of an application has
export const client = (options?: { readonly applicationName?: string | undefined }) =>
  PgClient.layer({
    url: Redacted.make(url),
    maxConnections: 10,
    ...(options?.applicationName === undefined ? {} : { applicationName: options.applicationName })
  })

// each test gets its own tables, so that the suites can run together on one database
export const prefix = (name: string) => `${name}_${randomBytes(6).toString("hex")}`

// waits in real time: the engine and the database work outside the test clock
export const pause = (millis: number) => Effect.promise(() => new Promise((resolve) => setTimeout(resolve, millis)))

export const eventually = <E, R>(what: string, condition: Effect.Effect<boolean, E, R>, timeout = 30_000) =>
  Effect.gen(function*() {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (yield* condition) return
      yield* pause(20)
    }
    return yield* Effect.die(new Error(`${what}: not within ${timeout} ms`))
  })
