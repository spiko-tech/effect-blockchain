---
"@effect-blockchain/evm": minor
"@effect-blockchain/solana": minor
"@effect-blockchain/starknet": minor
"@effect-blockchain/stellar": minor
---

The `network` option of `EvmRpc.layer`, `SolanaRpc.layer`, `StarknetRpc.layer` and `StellarRpc.layer` takes a preset name, as before, or a custom network for a chain the library does not list: `{ name, chainId, confirmations }` on EVM, `{ name, genesisHash, confirmations }` on Solana, `{ name, chainId, confirmations, feeTokenAddress }` on Starknet and `{ name, passphrase, confirmations }` on Stellar. The network check compares the identity of the network, `name` labels metrics, spans and errors, and `confirmations` is the default of the Relayer and the Indexer. `<Chain>Network.make` resolves a preset name to its network, and `layerConfig` reads either form with `Config.schema(<Chain>Network.<Chain>NetworkInput, path)`. See https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#networks.

Breaking: `<Chain>Network.<Chain>Network` (`EvmNetwork`, `SolanaNetwork`, `StarknetNetwork`, `StellarNetwork`) is the resolved network struct. The literal union of preset names is now `<Chain>NetworkName`, and `isTestnet` takes one.

Breaking: `<Chain>Rpc.network` is the resolved network struct instead of the preset name: read `rpc.network.name` for the name.

Breaking: `EvmNetwork.toChainId`, `SolanaNetwork.toGenesisHash`, `StarknetNetwork.toChainId`, `StellarNetwork.toPassphrase` and the `defaultConfirmations` of the four chains are removed: read `<Chain>Network.make(name).chainId`, `.genesisHash`, `.passphrase` or `.confirmations`, or the same fields of `rpc.network`.

Breaking: `EvmNetwork.fromChainId` returns the preset network struct instead of its name.

Breaking: the `genesisHash` option of `SolanaRpc.layer` is removed: pass a custom network with that genesis hash.

Breaking: `StarknetNetwork.StarknetChainId` accepts any short string of 1 to 31 ASCII characters instead of `"SN_MAIN" | "SN_SEPOLIA"`, so that a transaction can be signed for a devnet or an appchain.

Breaking: the `network` of a `StellarUnsignedTransaction` and of the entry passed to `StellarSigner.signAuthEntry` is a `StellarNetwork` struct instead of a preset name: read its `passphrase`.
