---
"@effect-blockchain/core": minor
---

Add the `Submission` module to `@effect-blockchain/core` 0.6.0: the shape of the submission of one transaction in steps a caller stores one by one (`prepare`, `lane`, `sign`, `broadcast`, `observe`, `replace` and the optional `fill`), with a schema for each value stored between two steps. It exports the `Attempt`, `Lane`, `Observation`, `AttemptStatus` and `Policy` types, the `Observation` schema, the `Unreplaceable` error with its `FeeCapReached` and `NotReplaceableYet` reasons, and the helpers `observationOf`, `isFinal`, `landed`, `makePolicy` and `bumpFee`. No chain package builds a `Submission` yet. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#submission.
