---
"@effect-blockchain/workflow": patch
---

`@effect-blockchain/workflow` 0.2.1 documents the wiring of several runners: the example of `TransactionWorkflow.cancel` builds a runner with `NodeClusterSocket.layer` and its own `runnerAddress`, and a client-only process that submits and cancels. The README and Concepts give what was run with 2 to 5 runner processes on PostgreSQL 17 and 15 (effect 4.2.0, @effect/platform-node 4.2.0), the time an execution spends without a runner after a SIGTERM, a join and a kill, and what a rolling deployment needs. The behaviour of 0.2.0 is unchanged.
