import {
  isTestnet,
  mainnets,
  make,
  networks,
  SolanaGenesisHash,
  SolanaNetwork,
  SolanaNetworkInput,
  SolanaNetworkName,
  testnets
} from "@effect-blockchain/solana/SolanaNetwork"
import { describe, expect, it } from "@effect/vitest"
import * as Arbitrary from "effect/Arbitrary"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

const LOCAL = SolanaGenesisHash.make("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY")

describe("SolanaNetworkName", () => {
  it("decodes every preset name", () => {
    for (const network of ["Solana", "SolanaDevnet", "SolanaTestnet"]) {
      expect(Schema.decodeUnknownResult(SolanaNetworkName)(network)).toStrictEqual(Result.succeed(network))
    }
  })

  it("rejects an unknown name", () => {
    expect(Schema.decodeUnknownResult(SolanaNetworkName)("Ethereum")).toStrictEqual(
      Result.fail(expect.objectContaining({ _tag: "SchemaError" }))
    )
    expect(Schema.is(SolanaNetworkName)("solana")).toBe(false)
  })
})

describe("SolanaNetwork", () => {
  it("tags mainnet and testnets", () => {
    expect(networks.map(isTestnet)).toStrictEqual([false, true, true])
    expect(networks.length).toBe(mainnets.length + testnets.length)
  })

  it("resolves each preset to its name and a distinct genesis hash", () => {
    expect(make("Solana")).toStrictEqual({
      name: "Solana",
      genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
      confirmations: 0
    })
    expect(new Set(networks.map((name) => make(name).genesisHash)).size).toBe(networks.length)
    for (const name of networks) {
      expect(Schema.is(SolanaNetwork)(make(name)), name).toBe(true)
      expect(make(name).name).toBe(name)
    }
  })

  it("has no default confirmations: the indexer reads finalized slots", () => {
    expect(networks.map((name) => make(name).confirmations)).toStrictEqual([0, 0, 0])
  })

  it("returns a custom network as given", () => {
    const custom = { name: "LocalValidator", genesisHash: LOCAL, confirmations: 2 }
    expect(make(custom)).toBe(custom)
  })

  it("decodes a preset name or a custom network from Config", () => {
    const config = Config.schema(SolanaNetworkInput, ["SOLANA", "NETWORK"])
    const parse = (env: Record<string, string>) =>
      Effect.runSync(Effect.map(config.parse(ConfigProvider.fromEnv({ env })), make))
    expect(parse({ SOLANA_NETWORK: "SolanaDevnet" })).toStrictEqual(make("SolanaDevnet"))
    expect(
      parse({
        SOLANA_NETWORK_name: "LocalValidator",
        SOLANA_NETWORK_genesisHash: LOCAL,
        SOLANA_NETWORK_confirmations: "2"
      })
    ).toStrictEqual({ name: "LocalValidator", genesisHash: LOCAL, confirmations: 2 })
  })
})

describe("SolanaGenesisHash", () => {
  it("rejects an invalid genesis hash", () => {
    for (const value of ["invalid-hash", "0".repeat(44), "1111"]) {
      expect(Schema.decodeResult(SolanaGenesisHash)(value)).toStrictEqual(
        Result.fail(expect.objectContaining({ _tag: "SchemaError" }))
      )
    }
  })

  it("arbitrary generates valid genesis hashes", () => {
    const samples = Effect.runSync(Arbitrary.sampleEffect(Arbitrary.schema(SolanaGenesisHash), { count: 10 }))
    expect(samples.every(Schema.is(SolanaGenesisHash))).toBe(true)
  })
})
