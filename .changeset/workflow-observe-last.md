---
"@effect-blockchain/workflow": minor
---

`@effect-blockchain/workflow` 0.2.0 tells its hooks `Reorganized` only on the evidence of a node that reached the block of the attempt. `TransactionWorkflow` gives `Submission.observe` its last observation as `last`, and the chain adapters answer `Included` again while no node proves that the attempt left its block. In 0.1.0, behind a provider that balances its requests between nodes at different heads, a node behind that block made the hooks receive `Reorganized`, then `Included` again, at each change of node.

- The `SequenceTaken` outcome and the `SequenceTaken` event have the new optional field `usedBy`, the hash of the transaction that used the sequence, on EVM and Starknet.
- An execution in flight continues on 0.2.0: no activity is renamed, nothing new is stored, and the observations and outcomes that 0.1.0 stored decode unchanged. 0.1.0 reads what 0.2.0 stores and drops `usedBy`.
- A chain that became shorter than the block of an attempt has no block at that height: `Reorganized` is then told once the chain has a block at that height again.
