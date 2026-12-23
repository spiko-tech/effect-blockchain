---
"@effect-blockchain/workflow": patch
---

Document in `@effect-blockchain/workflow` 0.1.1 the order of the `TransactionHooks` events across two executions of one account: on a `Lease` lane the lease is released before the final event is emitted, so the `Signed` event of the next execution can arrive before the `Confirmed` event of the previous one. No behaviour changes.
