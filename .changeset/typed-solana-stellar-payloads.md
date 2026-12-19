---
"@effect-blockchain/solana": minor
"@effect-blockchain/stellar": minor
---

Signed transactions and Stellar operations are branded schemas instead of bare strings, on Solana as on EVM and Starknet.

- Solana 0.12.0: the new `SolanaWireTransaction` module holds the base64 wire transaction that `sendTransaction` and `simulateTransaction` take. Decoding checks the base64 shape.
- Stellar 0.13.0: the new `StellarXdr` module holds `StellarTransactionEnvelopeXdr` and `StellarOperationXdr`, the base64 `TransactionEnvelope` and `Operation` XDR. Decoding checks that the XDR decodes with `@stellar/stellar-sdk`. `StellarXdr.fromOperation` turns an SDK operation, such as `Operation.payment(...)`, into a `StellarOperationXdr`.

Breaking:

- Solana: `SolanaSignedTransaction.signed` and the `signed` of `SolanaRelayer.broadcast` are a `SolanaWireTransaction`.
- Solana: the `transaction` of `SolanaRpc.sendTransaction` and `SolanaRpc.simulateTransaction` is a `SolanaWireTransaction`. A value that is not base64 fails `Rejected` without a request.
- Stellar: `StellarSignedTransaction.signed` and the `signed` of `StellarRelayer.feeBump` and `StellarRelayer.broadcast` are a `StellarTransactionEnvelopeXdr`.
- Stellar: the `operations` of `StellarRelayer.sign` are `StellarOperationXdr` values: wrap an SDK operation with `StellarXdr.fromOperation` instead of calling `toXdr("base64")`. `createSponsoredAccount` returns `StellarOperationXdr` values.
- Stellar: the `transaction` of `StellarRpc.sendTransaction` and `StellarRpc.simulateTransaction` is a `StellarTransactionEnvelopeXdr`. An envelope that is not XDR fails `simulateTransaction` with `Rejected` without a request, as it already failed `sendTransaction`.
