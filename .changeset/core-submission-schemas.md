---
"@effect-blockchain/core": patch
---

Add the `hash` and `reason` schemas to `Submission.schemas` in `@effect-blockchain/core` 0.6.0, next to the `observation` schema built from them, so that a caller can store the outcome of a submission: `@effect-blockchain/workflow` 0.1.0 builds the success schema of its workflow from them.
