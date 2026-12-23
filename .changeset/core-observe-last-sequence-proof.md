---
"@effect-blockchain/core": minor
---

`@effect-blockchain/core` 0.7.0 lets a `Submission` conclude through a load-balanced provider, where one URL answers each request from another node.

- `Submission.observe` takes the new optional field `last`, the observation the caller holds. After an `Included` one, an implementation answers that the attempt left its block only on the evidence of a node that reached that block, and answers `last` again otherwise. An implementation written for 0.6.0 compiles unchanged and behaves as before.
- The `SequenceTaken` observation has the new optional field `usedBy`, the hash of the transaction that used the sequence, on the chains whose adapter finds it. A stored observation of 0.6.0 decodes unchanged.
- `Submission.keepIncluded` applies the rule of `last` for an adapter, from a check that the block no longer holds the attempt.
- `Submission.sequenceBlock` finds the block in which the sequence counter of an account passed a sequence, by reading the counter at block numbers, in at most 64 reads by default.
- `docs/concepts.md` has a new section, "Load-balanced providers", with what each conclusion of `observe` rests on.
