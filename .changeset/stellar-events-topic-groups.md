---
"@effect-blockchain/stellar": minor
---

Group topic filters, keep event indexes and read the events of failed transactions

- `StellarIndexer.fetchEvents` and `streamEvents` take any number of `topics` patterns: they are split into groups of 25, the most one `getEvents` request takes (5 filters of 5 patterns), next to the groups of 5 `contractIds`. An event matching patterns of several groups is returned once, and the result stays in chain order.
- `StellarRpc.getEvents` takes up to 25 `topics` patterns, sent as up to 5 filters of 5 in one request.
- `StellarContractEvent` keeps `transactionIndex` and `operationIndex`, which stellar-rpc sends since v23.0.0. They are required: an event built by hand needs them. `fetchArchivedEvents` fills them with the values `getEvents` returns.
- The events filter of `fetchEvents`, `streamEvents` and `fetchArchivedEvents` takes `includeFailed` (default `false`) to keep the events of failed transactions: since protocol 23, their `fee` events on the native asset contract. `fetchArchivedEvents` flags them `inSuccessfulContractCall: false`.
- stellar-rpc v30.0.0 no longer sends `inSuccessfulContractCall`: `getEvents` on such a node returns the `fee` events of failed transactions as successful ones, whatever `includeFailed`.
