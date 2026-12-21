import * as Effect from "effect/Effect"
import * as Migrator from "effect/sql/Migrator"
import * as SqlClient from "effect/sql/SqlClient"

/** @internal */
export const defaultPrefix = "transaction_workflow"

/** @internal */
export const tables = (prefix: string = defaultPrefix) => ({
  allocations: `${prefix}_allocations`,
  executions: `${prefix}_executions`,
  migrations: `${prefix}_migrations`
})

// The lane lock is `pg_advisory_xact_lock` and the lease lock is a partial unique index: no other dialect was run
/** @internal */
export const requirePostgres = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql.onDialectOrElse({
    pg: () => Effect.void,
    orElse: () => Effect.die(new Error("@effect-blockchain/workflow: the SQL layers support PostgreSQL only"))
  }))

/** @internal */
export const loader = (prefix: string = defaultPrefix): Migrator.Loader => {
  const names = tables(prefix)
  return Migrator.fromRecord({
    "0001_create_tables": Effect.gen(function*() {
      const sql = (yield* SqlClient.SqlClient).withoutTransforms()
      const allocations = sql(names.allocations)
      const executions = sql(names.executions)
      // `sequence` is NULL while the holder of a `Lease` lane has not read its floor, and `ended_at` (Unix
      // milliseconds) while the allocation is held. NUMERIC(78, 0) holds a 256-bit nonce. `claim` is the token of
      // one claim of a `Lease` lane
      yield* sql`
        CREATE TABLE IF NOT EXISTS ${allocations} (
          allocation_key TEXT PRIMARY KEY,
          lane_key TEXT NOT NULL,
          lane_tag VARCHAR(16) NOT NULL,
          sequence NUMERIC(78, 0),
          state VARCHAR(16) NOT NULL,
          ended_at BIGINT,
          claim TEXT
        )
      `
      // a `Counter` sequence is counted once, and also serves the read of the last sequence of a lane
      yield* sql`
        CREATE UNIQUE INDEX IF NOT EXISTS ${sql(`${names.allocations}_counter_idx`)}
        ON ${allocations} (lane_key, sequence)
        WHERE lane_tag = 'Counter' AND state <> 'Abandoned'
      `
      // a `Lease` lane has one holder
      yield* sql`
        CREATE UNIQUE INDEX IF NOT EXISTS ${sql(`${names.allocations}_lease_idx`)}
        ON ${allocations} (lane_key)
        WHERE lane_tag = 'Lease' AND state = 'Held'
      `
      yield* sql`
        CREATE INDEX IF NOT EXISTS ${sql(`${names.allocations}_held_idx`)}
        ON ${allocations} (lane_key)
        WHERE state = 'Held'
      `
      yield* sql`
        CREATE INDEX IF NOT EXISTS ${sql(`${names.allocations}_ended_idx`)}
        ON ${allocations} (ended_at)
        WHERE ended_at IS NOT NULL
      `
      yield* sql`
        CREATE TABLE IF NOT EXISTS ${executions} (
          workflow TEXT NOT NULL,
          execution_id TEXT NOT NULL,
          completed_at BIGINT NOT NULL,
          PRIMARY KEY (workflow, execution_id)
        )
      `
      yield* sql`
        CREATE INDEX IF NOT EXISTS ${sql(`${names.executions}_completed_idx`)}
        ON ${executions} (completed_at, workflow, execution_id)
      `
    })
  })
}

/** @internal */
export const migrate = (prefix: string = defaultPrefix): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.andThen(
    requirePostgres,
    Migrator.make({})({ loader: loader(prefix), table: tables(prefix).migrations })
  ).pipe(Effect.asVoid, Effect.orDie)
