---
"@effect-blockchain/starknet": patch
---

Document in `@effect-blockchain/starknet` 0.12.1 that a Braavos account (v1.2.0) refuses the empty `INVOKE` of `StarknetSubmission.fill`: its `__validate__` reads the first call, so a node answers `ValidationFailure` to the broadcast and the nonce stays unused. Checked on Starknet Sepolia with a fee estimate. No behaviour changes.
