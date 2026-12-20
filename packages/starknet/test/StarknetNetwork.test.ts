import {
  isTestnet,
  mainnets,
  make,
  networks,
  StarknetChainId,
  StarknetNetwork,
  StarknetNetworkInput,
  StarknetNetworkName,
  STRK_TOKEN_ADDRESS,
  testnets
} from "@effect-blockchain/starknet/StarknetNetwork"
import { describe, expect, it } from "@effect/vitest"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

describe("StarknetNetworkName", () => {
  it("decodes the preset names and rejects others", () => {
    expect(Schema.decodeUnknownSync(StarknetNetworkName)("Starknet")).toBe("Starknet")
    expect(Schema.decodeUnknownSync(StarknetNetworkName)("StarknetSepolia")).toBe("StarknetSepolia")
    expect(Result.isFailure(Schema.decodeUnknownResult(StarknetNetworkName)("Ethereum"))).toBe(true)
  })
})

describe("StarknetNetwork", () => {
  it("resolves each preset to its chain ID, testnet tag and the STRK token", () => {
    expect(networks.map((name) => make(name).chainId)).toStrictEqual(["SN_MAIN", "SN_SEPOLIA"])
    expect(networks.map(isTestnet)).toStrictEqual([false, true])
    expect(networks.length).toBe(mainnets.length + testnets.length)
    for (const name of networks) {
      expect(Schema.is(StarknetNetwork)(make(name)), name).toBe(true)
      expect(make(name).name).toBe(name)
      expect(make(name).feeTokenAddress).toBe(STRK_TOKEN_ADDRESS)
    }
  })

  it("pins the STRK token address", () => {
    expect(STRK_TOKEN_ADDRESS).toBe("0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d")
  })

  it("waits for no confirmation on top of an accepted block", () => {
    expect(networks.map((name) => make(name).confirmations)).toStrictEqual([0, 0])
  })

  it("returns a custom network as given", () => {
    const custom = { ...make("StarknetSepolia"), name: "Devnet", chainId: "SN_DEVNET", confirmations: 1 }
    expect(make(custom)).toBe(custom)
  })

  it("decodes a preset name or a custom network from Config", () => {
    const config = Config.schema(StarknetNetworkInput, ["STARKNET", "NETWORK"])
    const parse = (env: Record<string, string>) =>
      Effect.runSync(Effect.map(config.parse(ConfigProvider.fromEnv({ env })), make))
    expect(parse({ STARKNET_NETWORK: "Starknet" })).toStrictEqual(make("Starknet"))
    expect(parse({
      STARKNET_NETWORK_name: "Devnet",
      STARKNET_NETWORK_chainId: "SN_DEVNET",
      STARKNET_NETWORK_confirmations: "0",
      STARKNET_NETWORK_feeTokenAddress: STRK_TOKEN_ADDRESS
    })).toStrictEqual({ name: "Devnet", chainId: "SN_DEVNET", confirmations: 0, feeTokenAddress: STRK_TOKEN_ADDRESS })
  })
})

describe("StarknetChainId", () => {
  it("accepts a short string and rejects the rest", () => {
    expect(Schema.decodeUnknownSync(StarknetChainId)("SN_MAIN")).toBe("SN_MAIN")
    expect(Schema.decodeUnknownSync(StarknetChainId)("SN_GOERLI")).toBe("SN_GOERLI")
    for (const input of ["", "x".repeat(32), "SN_É", 1]) {
      expect(Result.isFailure(Schema.decodeUnknownResult(StarknetChainId)(input))).toBe(true)
    }
  })
})
