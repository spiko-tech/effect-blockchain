import {
  isTestnet,
  mainnets,
  make,
  networks,
  StellarNetwork,
  StellarNetworkInput,
  StellarNetworkName,
  testnets
} from "@effect-blockchain/stellar/StellarNetwork"
import { describe, expect, it } from "@effect/vitest"
import { Networks } from "@stellar/stellar-sdk"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

const FUTURENET = "Test SDF Future Network ; October 2022"

describe("StellarNetworkName", () => {
  it("should decode the preset names and reject others", () => {
    expect(Schema.decodeSync(StellarNetworkName)("Stellar")).toBe("Stellar")
    expect(Schema.decodeSync(StellarNetworkName)("StellarTestnet")).toBe("StellarTestnet")
    expect(Schema.is(StellarNetworkName)("StellarFuturenet")).toBe(false)
  })
})

describe("StellarNetwork", () => {
  it("should match the stellar-sdk passphrases", () => {
    expect(networks.map((name) => make(name).passphrase)).toStrictEqual([
      Networks.PUBLIC,
      Networks.TESTNET,
      Networks.STANDALONE
    ])
    for (const name of networks) {
      expect(Schema.is(StellarNetwork)(make(name)), name).toBe(true)
      expect(make(name).name).toBe(name)
    }
  })

  it("should tag testnets", () => {
    expect(networks.map(isTestnet)).toStrictEqual([false, true, true])
    expect(networks.length).toBe(mainnets.length + testnets.length)
  })

  it("should need no confirmations: closed ledgers are final", () => {
    expect(networks.map((name) => make(name).confirmations)).toStrictEqual([0, 0, 0])
  })

  it("should return a custom network as given", () => {
    const custom = { name: "StellarFuturenet", passphrase: FUTURENET, confirmations: 0 }
    expect(make(custom)).toBe(custom)
  })

  it("should decode a preset name or a custom network from Config", () => {
    const config = Config.schema(StellarNetworkInput, ["STELLAR", "NETWORK"])
    const parse = (env: Record<string, string>) =>
      Effect.runSync(Effect.map(config.parse(ConfigProvider.fromEnv({ env })), make))
    expect(parse({ STELLAR_NETWORK: "StellarTestnet" })).toStrictEqual(make("StellarTestnet"))
    expect(
      parse({
        STELLAR_NETWORK_name: "StellarFuturenet",
        STELLAR_NETWORK_passphrase: FUTURENET,
        STELLAR_NETWORK_confirmations: "0"
      })
    ).toStrictEqual({ name: "StellarFuturenet", passphrase: FUTURENET, confirmations: 0 })
  })
})
