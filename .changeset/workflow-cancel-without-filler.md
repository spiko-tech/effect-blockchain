---
"@effect-blockchain/workflow": patch
---

Fix in `@effect-blockchain/workflow` 0.1.1 a cancelled execution of a `Counter` lane that never ended: after a `cancel` sent once an attempt was broadcast, when no `fill` transaction could be signed (the fee cap is reached, the chain has no `fill`, or `fill` failed with a final error), 0.1.0 stopped sending the attempt, so a node that dropped it, or a broadcast lost on its way, left the execution observing for ever and its nonce unused in front of every later one of the account. The last attempt is now sent again after `rebroadcastAfter` of `NotFound` in that case, and the execution ends with the outcome of the attempt. A cancelled execution that has a `fill` transaction, and the `Lease` and `None` lanes, behave as in 0.1.0.
