---
"@effect-blockchain/solana": minor
---

`SolanaRpc` covers every method of the Solana HTTP RPC (https://solana.com/docs/rpc/http) that is not deprecated. New methods: `getBlock`, `getBlockCommitment`, `getBlockProduction`, `getBlocks`, `getFirstAvailableBlock`, `minimumLedgerSlot`, `getHighestSnapshotSlot`, `getMaxRetransmitSlot`, `getMaxShredInsertSlot`, `getSlotLeader`, `getSlotLeaders`, `getLeaderSchedule`, `getRecentPerformanceSamples`, `getMultipleAccounts`, `getProgramAccounts`, `getLargestAccounts`, `getMinimumBalanceForRentExemption`, `getTokenAccountBalance`, `getTokenAccountsByDelegate`, `getTokenLargestAccounts`, `getTokenSupply`, `getFeeForMessage`, `getTransactionCount`, `isBlockhashValid`, `requestAirdrop`, `getHealth`, `getVersion`, `getIdentity`, `getClusterNodes`, `getEpochSchedule`, `getSupply`, `getVoteAccounts`, `getStakeMinimumDelegation`, `getInflationGovernor`, `getInflationRate` and `getInflationReward`.

A reply read at a context slot is a `SolanaAtSlot`: `{ slot, value }`. `SolanaTokenBalance` types its `uiTokenAmount` as the new `SolanaTokenAmount`, with the same shape. A stub of the `SolanaRpc` service needs the new members.
