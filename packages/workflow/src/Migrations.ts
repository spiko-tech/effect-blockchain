/**
 * The migrations of the tables of `Sequencer.layerSql` and `Retention.layer`, for an application that creates its
 * tables from another connection than the one its runners use. Both layers run them by default.
 *
 * @example
 * ```ts
 * import * as Migrations from "@effect-blockchain/workflow/Migrations"
 * import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
 * import * as Layer from "effect/Layer"
 * import type * as SqlClient from "effect/sql/SqlClient"
 *
 * // a `SqlClient` of the role that owns the schema, in a deploy step
 * declare const OwnerClient: Layer.Layer<SqlClient.SqlClient>
 * const Migrated = Migrations.layer({ prefix: "transfers" }).pipe(Layer.provide(OwnerClient))
 *
 * // the runners then create nothing
 * const SequencerLive = Sequencer.layerSql({ prefix: "transfers", migrate: false })
 * ```
 *
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Migrator from "effect/sql/Migrator"
import type * as SqlClient from "effect/sql/SqlClient"
import * as SqlSchema from "./internal/sqlSchema.ts"

/**
 * The options of the migrations: `prefix` is the prefix of the table names, `transaction_workflow` by default.
 *
 * @since 0.1.0
 * @category models
 */
export interface Options {
  readonly prefix?: string | undefined
}

/**
 * The migrations as a loader of `effect/sql/Migrator`. They create `<prefix>_allocations`, `<prefix>_attempts` and
 * `<prefix>_executions` with their indexes, on PostgreSQL.
 *
 * @since 0.1.0
 * @category migrations
 */
export const loader = (options?: Options): Migrator.Loader => SqlSchema.loader(options?.prefix)

/**
 * Runs the migrations and records them in `<prefix>_migrations`. A failure is a defect, and so is any other dialect
 * than PostgreSQL.
 *
 * @since 0.1.0
 * @category migrations
 */
export const run = (options?: Options): Effect.Effect<void, never, SqlClient.SqlClient> =>
  SqlSchema.migrate(options?.prefix)

/**
 * Runs the migrations when the layer is built.
 *
 * @since 0.1.0
 * @category layers
 */
export const layer = (options?: Options): Layer.Layer<never, never, SqlClient.SqlClient> =>
  Layer.effectDiscard(run(options))
