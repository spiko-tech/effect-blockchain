---
"@effect-blockchain/evm": minor
"@effect-blockchain/solana": minor
"@effect-blockchain/starknet": minor
"@effect-blockchain/stellar": minor
---

Signers can be provided through layers. `EvmSigner.layerConfig` (evm 0.12.0), `SolanaSigner.layerConfig` (solana 0.12.0), `StarknetSigner.layerConfig` (starknet 0.10.0) and `StellarSigner.layerConfig` (stellar 0.13.0) provide a `Context.Service` that the application declares per account, with a `<Chain>Signer` shape, from a key read from `Config` (`Config.Redacted`). A custody adapter is provided under the same service with `Layer.succeed`. The existing constructors are unchanged.
