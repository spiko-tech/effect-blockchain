import {
  EvmChainId,
  EvmNetwork,
  EvmNetworkInput,
  EvmNetworkName,
  fromChainId,
  isTestnet,
  mainnets,
  make,
  networks,
  testnets
} from "@effect-blockchain/evm/EvmNetwork"
import { describe, expect, it } from "@effect/vitest"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as chains from "viem/chains"

const viemChains: Record<EvmNetworkName, chains.Chain> = {
  Ethereum: chains.mainnet,
  Sepolia: chains.sepolia,
  Polygon: chains.polygon,
  PolygonAmoy: chains.polygonAmoy,
  Base: chains.base,
  BaseSepolia: chains.baseSepolia,
  Arbitrum: chains.arbitrum,
  ArbitrumSepolia: chains.arbitrumSepolia,
  Etherlink: chains.etherlink,
  EtherlinkTestnet: chains.etherlinkTestnet,
  Optimism: chains.optimism,
  OptimismSepolia: chains.optimismSepolia,
  Avalanche: chains.avalanche,
  AvalancheFuji: chains.avalancheFuji,
  BnbSmartChain: chains.bsc,
  BnbSmartChainTestnet: chains.bscTestnet,
  Gnosis: chains.gnosis,
  Linea: chains.linea,
  LineaSepolia: chains.lineaSepolia,
  // viem leaves foundry untagged, a local dev node is a testnet here
  Anvil: { ...chains.foundry, testnet: true }
}

const SCROLL = { name: "Scroll", chainId: EvmChainId.make(534352), confirmations: 30 }

describe("EvmNetwork", () => {
  it("chain IDs and testnet tags match viem/chains", () => {
    for (const network of networks) {
      const chain = viemChains[network]
      expect(make(network).chainId, network).toBe(chain.id)
      expect(isTestnet(network), network).toBe(chain.testnet === true)
    }
  })

  it("resolves each preset to a valid network named after it", () => {
    for (const network of networks) {
      expect(Schema.is(EvmNetwork)(make(network)), network).toBe(true)
      expect(make(network).name).toBe(network)
    }
  })

  it("fromChainId finds the preset of a chain ID", () => {
    for (const network of networks) {
      expect(fromChainId(make(network).chainId)).toStrictEqual(Option.some(make(network)))
    }
    expect(fromChainId(1337)).toStrictEqual(Option.none())
  })

  it("Anvil is the local Foundry node on chain 31337 with no confirmations", () => {
    expect(make("Anvil")).toStrictEqual({ name: "Anvil", chainId: 31337, confirmations: 0 })
  })

  it("chain IDs are unique and mainnets/testnets partition networks", () => {
    expect(new Set(networks.map((network) => make(network).chainId)).size).toBe(networks.length)
    expect(networks.length).toBe(mainnets.length + testnets.length)
  })

  it("confirmations are non-negative integers, testnets as their mainnet", () => {
    for (const network of networks) {
      expect(Number.isSafeInteger(make(network).confirmations), network).toBe(true)
      expect(make(network).confirmations, network).toBeGreaterThanOrEqual(0)
    }
    expect(make("Ethereum").confirmations).toBe(64)
    expect(make("Sepolia").confirmations).toBe(64)
    expect(make("Arbitrum").confirmations).toBe(240)
  })

  it("returns a custom network as given", () => {
    expect(make(SCROLL)).toBe(SCROLL)
  })

  it("decodes preset names and rejects others", () => {
    expect(Schema.decodeUnknownSync(EvmNetworkName)("Base")).toBe("Base")
    expect(Result.isFailure(Schema.decodeUnknownResult(EvmNetworkName)("ArbitrumUk"))).toBe(true)
  })

  it("rejects a custom network without a name or with negative confirmations", () => {
    for (const input of [{ ...SCROLL, name: "" }, { ...SCROLL, confirmations: -1 }, { ...SCROLL, chainId: 0 }]) {
      expect(Result.isFailure(Schema.decodeUnknownResult(EvmNetwork)(input))).toBe(true)
    }
  })

  it("decodes a preset name or a custom network from Config", () => {
    const config = Config.schema(EvmNetworkInput, ["EVM", "NETWORK"])
    const parse = (env: Record<string, string>) =>
      Effect.runSync(Effect.map(config.parse(ConfigProvider.fromEnv({ env })), make))
    expect(parse({ EVM_NETWORK: "Base" })).toStrictEqual(make("Base"))
    expect(parse({ EVM_NETWORK_name: "Scroll", EVM_NETWORK_chainId: "534352", EVM_NETWORK_confirmations: "30" }))
      .toStrictEqual(SCROLL)
  })
})

describe("EvmChainId", () => {
  it("accepts positive integers and rejects the rest", () => {
    expect(Schema.decodeUnknownSync(EvmChainId)(1)).toBe(1)
    for (const input of [0, -1, 1.5, "1"]) {
      expect(Result.isFailure(Schema.decodeUnknownResult(EvmChainId)(input))).toBe(true)
    }
  })
})
