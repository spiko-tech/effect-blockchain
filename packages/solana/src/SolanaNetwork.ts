/**
 * Solana clusters: the presets the library lists, and custom networks for any other cluster. See
 * [Networks](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#networks).
 *
 * @since 0.1.0
 */
import { isBlockhash } from "@solana/kit"
import * as Schema from "effect/Schema"

/**
 * @since 0.1.0
 * @category constants
 */
export const mainnets = ["Solana"] as const

/**
 * @since 0.1.0
 * @category constants
 */
export const testnets = ["SolanaDevnet", "SolanaTestnet"] as const

/**
 * Every preset name, mainnets first.
 *
 * @since 0.1.0
 * @category constants
 */
export const networks = [...mainnets, ...testnets] as const

/**
 * The name of a preset cluster.
 *
 * @since 0.12.0
 * @category schemas
 */
export const SolanaNetworkName = Schema.Literals(networks).annotate({
  identifier: "SolanaNetworkName",
  title: "Solana network name",
  description: "the name of a preset Solana cluster: Solana (mainnet-beta), SolanaDevnet or SolanaTestnet"
})

/**
 * @since 0.12.0
 * @category models
 */
export type SolanaNetworkName = typeof SolanaNetworkName.Type

// like `SolanaAddress`: always 32 bytes once decoded
const solanaGenesisHashPattern = "^[2-9A-H][1-9A-HJ-NP-Za-km-z]{43}$"

/**
 * A Solana genesis hash: a base58-encoded 32-byte hash, validated with `@solana/kit`.
 *
 * @since 0.1.0
 * @category schemas
 */
export const SolanaGenesisHash = Schema.String.annotate({
  title: "Solana genesis hash",
  description: "a valid Solana genesis hash (base58-encoded 32-byte hash)"
}).pipe(
  Schema.check(
    Schema.makeFilter((s: string) => isBlockhash(s) || `${s} is not a valid Solana genesis hash`, {
      arbitraryConstraint: { patterns: [{ source: solanaGenesisHashPattern, flags: "" }] }
    })
  ),
  Schema.brand("SolanaGenesisHash"),
  Schema.annotate({ identifier: "SolanaGenesisHash" })
)

/**
 * @since 0.1.0
 * @category models
 */
export type SolanaGenesisHash = typeof SolanaGenesisHash.Type

/**
 * A resolved network: `name` labels metrics, spans and errors, `genesisHash` is what the network check compares with
 * `getGenesisHash`, and `confirmations` is the default of the Relayer and the Indexer.
 *
 * @since 0.1.0
 * @category schemas
 */
export const SolanaNetwork = Schema.Struct({
  name: Schema.NonEmptyString,
  genesisHash: SolanaGenesisHash,
  confirmations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
}).annotate({
  identifier: "SolanaNetwork",
  title: "Solana network",
  description: "a Solana cluster: its name, genesis hash and default confirmations"
})

/**
 * @since 0.1.0
 * @category models
 */
export type SolanaNetwork = typeof SolanaNetwork.Type

/**
 * A preset name or a custom network, as the `network` option of `SolanaRpc.layer` takes it.
 *
 * @since 0.12.0
 * @category schemas
 */
export const SolanaNetworkInput = Schema.Union([SolanaNetworkName, SolanaNetwork]).annotate({
  identifier: "SolanaNetworkInput",
  title: "Solana network input",
  description: "the name of a preset Solana cluster, or a custom network"
})

/**
 * @since 0.12.0
 * @category models
 */
export type SolanaNetworkInput = typeof SolanaNetworkInput.Type

// `--expected-genesis-hash` of each cluster, https://docs.anza.xyz/clusters/available
const genesisHashes: Record<SolanaNetworkName, SolanaGenesisHash> = {
  Solana: SolanaGenesisHash.make("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"),
  SolanaDevnet: SolanaGenesisHash.make("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"),
  SolanaTestnet: SolanaGenesisHash.make("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY")
}

// the indexer reads at `finalized` commitment, and a block is finalized once 31+ confirmed blocks are built on top of
// it (https://docs.anza.xyz/consensus/commitments), so the finalized slot needs no further margin
const presets = Object.fromEntries(
  networks.map((name) => [name, { name, genesisHash: genesisHashes[name], confirmations: 0 }])
) as Record<SolanaNetworkName, SolanaNetwork>

/**
 * Resolves a preset name to its network, and returns a custom network as given.
 *
 * @example
 * ```ts
 * import * as SolanaNetwork from "@effect-blockchain/solana/SolanaNetwork"
 *
 * SolanaNetwork.make("Solana") // { name: "Solana", genesisHash: "5eykt4Us...", confirmations: 0 }
 * SolanaNetwork.make({
 *   name: "LocalValidator",
 *   genesisHash: SolanaNetwork.SolanaGenesisHash.make("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"),
 *   confirmations: 0
 * })
 * ```
 *
 * @since 0.12.0
 * @category constructors
 */
export const make = (network: SolanaNetworkInput): SolanaNetwork =>
  typeof network === "string" ? presets[network] : network

/**
 * @since 0.1.0
 * @category predicates
 */
export const isTestnet = (name: SolanaNetworkName): boolean =>
  (testnets as ReadonlyArray<SolanaNetworkName>).includes(name)
