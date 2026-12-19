/**
 * Stellar networks: the presets the library lists, and custom networks for any other passphrase. See
 * [Networks](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#networks).
 *
 * @since 0.1.0
 */
import * as Schema from "effect/Schema"

/**
 * @since 0.1.0
 * @category constants
 */
export const mainnets = ["Stellar"] as const

/**
 * `StellarStandalone` is a local network with the passphrase of `stellar/quickstart --local`.
 *
 * @since 0.1.0
 * @category constants
 */
export const testnets = ["StellarTestnet", "StellarStandalone"] as const

/**
 * Every preset name, mainnets first.
 *
 * @since 0.1.0
 * @category constants
 */
export const networks = [...mainnets, ...testnets] as const

/**
 * The name of a preset network: `Stellar` (public mainnet), `StellarTestnet` or `StellarStandalone` (a local network).
 *
 * @since 0.13.0
 * @category schemas
 */
export const StellarNetworkName = Schema.Literals(networks).annotate({
  identifier: "StellarNetworkName",
  title: "Stellar network name",
  description: "the name of a preset Stellar network"
})

/**
 * @since 0.13.0
 * @category models
 */
export type StellarNetworkName = typeof StellarNetworkName.Type

/**
 * A resolved network: `name` labels metrics, spans and errors, `passphrase` is what the network check compares with
 * `getNetwork` and what transactions are signed for, and `confirmations` is the default of the Relayer and the
 * Indexer.
 *
 * @since 0.1.0
 * @category schemas
 */
export const StellarNetwork = Schema.Struct({
  name: Schema.NonEmptyString,
  passphrase: Schema.NonEmptyString,
  confirmations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
}).annotate({
  identifier: "StellarNetwork",
  title: "Stellar network",
  description: "a Stellar network: its name, passphrase and default confirmations"
})

/**
 * @since 0.1.0
 * @category models
 */
export type StellarNetwork = typeof StellarNetwork.Type

/**
 * A preset name or a custom network, as the `network` option of `StellarRpc.layer` takes it.
 *
 * @since 0.13.0
 * @category schemas
 */
export const StellarNetworkInput = Schema.Union([StellarNetworkName, StellarNetwork]).annotate({
  identifier: "StellarNetworkInput",
  title: "Stellar network input",
  description: "the name of a preset Stellar network, or a custom network"
})

/**
 * @since 0.13.0
 * @category models
 */
export type StellarNetworkInput = typeof StellarNetworkInput.Type

// passphrases are `Networks.PUBLIC` / `Networks.TESTNET` / `Networks.STANDALONE` in `@stellar/stellar-sdk`. SCP gives
// deterministic finality, a closed ledger is never reverted, and testnet resets wipe all history without reorganising
// closed ledgers: https://developers.stellar.org/docs/learn/fundamentals/stellar-consensus-protocol
const presets: Record<StellarNetworkName, StellarNetwork> = {
  Stellar: { name: "Stellar", passphrase: "Public Global Stellar Network ; September 2015", confirmations: 0 },
  StellarTestnet: { name: "StellarTestnet", passphrase: "Test SDF Network ; September 2015", confirmations: 0 },
  StellarStandalone: {
    name: "StellarStandalone",
    passphrase: "Standalone Network ; February 2017",
    confirmations: 0
  }
}

/**
 * Resolves a preset name to its network, and returns a custom network as given.
 *
 * @example
 * ```ts
 * import * as StellarNetwork from "@effect-blockchain/stellar/StellarNetwork"
 *
 * StellarNetwork.make("Stellar") // { name: "Stellar", passphrase: "Public Global Stellar Network ; September 2015", ... }
 * StellarNetwork.make({
 *   name: "StellarFuturenet",
 *   passphrase: "Test SDF Future Network ; October 2022",
 *   confirmations: 0
 * })
 * ```
 *
 * @since 0.13.0
 * @category constructors
 */
export const make = (network: StellarNetworkInput): StellarNetwork =>
  typeof network === "string" ? presets[network] : network

/**
 * @since 0.1.0
 * @category predicates
 */
export const isTestnet = (name: StellarNetworkName): boolean =>
  (testnets as ReadonlyArray<StellarNetworkName>).includes(name)
