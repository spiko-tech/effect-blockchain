---
"@effect-blockchain/stellar": minor
---

`StellarSigner` takes and returns `StellarXdr.StellarTransactionEnvelopeXdr` in `@effect-blockchain/stellar` 0.13.0, the type `StellarRelayer.sign` already returns and `StellarRelayer.broadcast` takes.

Breaking: `StellarUnsignedTransaction.envelope` and the result of `StellarSigner.signTransaction` are `StellarXdr.StellarTransactionEnvelopeXdr` instead of `string`. Decode a base64 envelope with `Schema.decodeUnknownEffect(StellarXdr.StellarTransactionEnvelopeXdr)`, and have a custom signer return one.
