/**
 * Starknet networks: the presets the library lists, and custom networks for any other chain ID. See
 * [Networks](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#networks).
 *
 * @since 0.1.0
 */
import * as Schema from "effect/Schema"
import { StarknetAddress } from "./StarknetAddress.ts"

/**
 * @since 0.1.0
 * @category constants
 */
export const mainnets = ["Starknet"] as const

/**
 * @since 0.1.0
 * @category constants
 */
export const testnets = ["StarknetSepolia"] as const

/**
 * Every preset name, mainnets first.
 *
 * @since 0.1.0
 * @category constants
 */
export const networks = [...mainnets, ...testnets] as const

/**
 * The name of a preset network.
 *
 * @since 0.10.0
 * @category schemas
 */
export const StarknetNetworkName = Schema.Literals(networks).annotate({
  identifier: "StarknetNetworkName",
  title: "Starknet network name",
  description: "the name of a preset Starknet network: \"Starknet\" (mainnet) or \"StarknetSepolia\" (testnet)"
})

/**
 * @since 0.10.0
 * @category models
 */
export type StarknetNetworkName = typeof StarknetNetworkName.Type

/**
 * A Starknet chain ID, the short string `starknet_chainId` returns: 1 to 31 ASCII characters, such as `SN_MAIN`.
 *
 * @since 0.1.0
 * @category schemas
 */
// a short string is a felt below 2^248: 31 bytes, https://docs.starknet.io/learn/protocol/cairo#data-types
export const StarknetChainId = Schema.String.check(Schema.isPattern(/^[\x20-\x7e]{1,31}$/)).annotate({
  identifier: "StarknetChainId",
  title: "Starknet chain ID",
  description: "a Starknet chain ID as a short string of 1 to 31 ASCII characters e.g. \"SN_MAIN\""
})

/**
 * @since 0.1.0
 * @category models
 */
export type StarknetChainId = typeof StarknetChainId.Type

/**
 * The STRK token contract, the token Starknet fees are paid in, counted in fri (10^-18 STRK). The same address on
 * mainnet and Sepolia: https://docs.starknet.io/resources/chain-info
 *
 * @since 0.2.0
 * @category constants
 */
export const STRK_TOKEN_ADDRESS: StarknetAddress = StarknetAddress.make(
  "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"
)

/**
 * A resolved network: `name` labels metrics, spans and errors, `chainId` is what the network check compares with
 * `starknet_chainId`, and `confirmations` is the default of the Relayer and the Indexer. `feeTokenAddress` is the
 * token fees are paid in, whose balances and transfers the Indexer reads as the native coin.
 *
 * @since 0.1.0
 * @category schemas
 */
export const StarknetNetwork = Schema.Struct({
  name: Schema.NonEmptyString,
  chainId: StarknetChainId,
  confirmations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  feeTokenAddress: StarknetAddress
}).annotate({
  identifier: "StarknetNetwork",
  title: "Starknet network",
  description: "a Starknet network: its name, chain ID, default confirmations and fee token"
})

/**
 * @since 0.1.0
 * @category models
 */
export type StarknetNetwork = typeof StarknetNetwork.Type

/**
 * A preset name or a custom network, as the `network` option of `StarknetRpc.layer` takes it.
 *
 * @since 0.10.0
 * @category schemas
 */
export const StarknetNetworkInput = Schema.Union([StarknetNetworkName, StarknetNetwork]).annotate({
  identifier: "StarknetNetworkInput",
  title: "Starknet network input",
  description: "the name of a preset Starknet network, or a custom network"
})

/**
 * @since 0.10.0
 * @category models
 */
export type StarknetNetworkInput = typeof StarknetNetworkInput.Type

const presets: Record<StarknetNetworkName, StarknetNetwork> = {
  // ACCEPTED_ON_L2 blocks are "finalized by the consensus protocol": https://docs.starknet.io/learn/protocol/transactions
  Starknet: { name: "Starknet", chainId: "SN_MAIN", confirmations: 0, feeTokenAddress: STRK_TOKEN_ADDRESS },
  // same protocol and finality rules as mainnet: https://docs.starknet.io/learn/protocol/transactions
  StarknetSepolia: {
    name: "StarknetSepolia",
    chainId: "SN_SEPOLIA",
    confirmations: 0,
    feeTokenAddress: STRK_TOKEN_ADDRESS
  }
}

/**
 * Resolves a preset name to its network, and returns a custom network as given.
 *
 * @example
 * ```ts
 * import * as StarknetNetwork from "@effect-blockchain/starknet/StarknetNetwork"
 *
 * StarknetNetwork.make("Starknet") // { name: "Starknet", chainId: "SN_MAIN", confirmations: 0, feeTokenAddress: ... }
 * StarknetNetwork.make({ ...StarknetNetwork.make("StarknetSepolia"), name: "Devnet", chainId: "SN_DEVNET" })
 * ```
 *
 * @since 0.10.0
 * @category constructors
 */
export const make = (network: StarknetNetworkInput): StarknetNetwork =>
  typeof network === "string" ? presets[network] : network

/**
 * @since 0.1.0
 * @category predicates
 */
export const isTestnet = (name: StarknetNetworkName): boolean =>
  (testnets as ReadonlyArray<StarknetNetworkName>).includes(name)
