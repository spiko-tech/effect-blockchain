---
"@effect-blockchain/workflow": minor
---

`@effect-blockchain/workflow` 0.3.0 keeps one signed transaction per attempt when a runner stops running for longer than `shardLockExpiration` and runs again next to the runner that took its executions. In 0.2.0 one `bump` could then sign two replacements on `ClusterWorkflowEngine` of effect 4.2.0.

- Fixed: an execution continues with the first winner stored for each race of `observe/t` with the `cancel` and `bump/n` signals, and of `sequence` with `cancel` on a `Lease` lane. In 0.2.0 a runner continued with the winner of its own race, and stored the next races under names that a later replay read as a second `bump`.
- `sign/n`, `replace/r` and `fill/f` record the transaction they signed before they answer, and answer the transaction recorded first for that position of the execution. A step that two runners run gives one transaction, whatever the signer gives: `sign` no longer has to be deterministic.
- `Sequencer.layerSql` records a transaction with no lock and no transaction: it inserts the row with `ON CONFLICT DO NOTHING` on the primary key and reads the stored one. A runner that stops running inside `record` blocks no other runner.
- Set `idle_in_transaction_session_timeout` on the PostgreSQL sessions of the runners, below `shardLockExpiration` minus `shardLockRefreshInterval` (20 seconds with the defaults). Without it the executions of a runner that is paused inside a transaction wait for 10 minutes on effect 4.2.0 instead of `shardLockExpiration`. This holds for 0.2.0 too.
- New table `<prefix>_attempts` (`transaction_workflow_attempts` by default), created by migration `0002_create_attempts`. `Sequencer.layerSql` creates it when it is built. With `migrate: false`, run `Migrations.run` of 0.3.0 before the runners start: the layer is now a defect when the table is missing. An execution in flight that 0.2.0 started continues unchanged: its journal names are the same, and its earlier attempts are recorded when it signs the next one.
- `Sequencer` has two new methods, `record` and `forget`, and the new error `AttemptsDiverged`. A `Sequencer` layer written for 0.2.0 must implement them. `Retention` calls `forget` when it deletes the journal of an execution.
- Upgrade every runner before relying on the guarantee: a runner of 0.2.0 next to runners of 0.3.0 still continues with the winner of its own race.
- `docs/concepts.md` has a new section, "Stale runners", with what is guaranteed and what stays open. Keeping `shardLockExpiration` above the longest pause of a runner is no longer needed for safety.
