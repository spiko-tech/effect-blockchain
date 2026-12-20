import * as Options from "@effect-blockchain/core/test/utils/options"
import * as StellarIndexer from "@effect-blockchain/stellar/StellarIndexer"
import * as StellarNetwork from "@effect-blockchain/stellar/StellarNetwork"
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import { describe, it } from "@effect/vitest"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

const endpoints = [{ name: "a", url: Redacted.make("https://a.rpc.test") }] as const
const rpc = Layer.mock(StellarRpc.StellarRpc)({ network: StellarNetwork.make("Stellar") })

const rpcLayer = (options: { timeout?: Duration.Input; retries?: number; retryDelay?: Duration.Input }) =>
  StellarRpc.layer({ network: "Stellar", endpoints, ...options }).pipe(Layer.provide(FetchHttpClient.layer))
const indexer = (options: Parameters<typeof StellarIndexer.layer>[0]) =>
  StellarIndexer.layer(options).pipe(Layer.provide(rpc))
const relayer = (options: Parameters<typeof StellarRelayer.layer>[0]) =>
  StellarRelayer.layer(options).pipe(Layer.provide(rpc))
const fromEnv = (env: Record<string, string>) => Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))

describe("layer options", () => {
  it.effect("StellarRpc.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("timeout", [0, -1, "1 lightyears"], (timeout) => rpcLayer({ timeout }))
      yield* Options.rejects("retries", [-1, 1.5, Number.NaN], (retries) => rpcLayer({ retries }))
      yield* Options.rejects("retryDelay", [-1, "-1 millis"], (retryDelay) => rpcLayer({ retryDelay }))
    }))

  it.effect("StellarIndexer.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("confirmations", [-1, 1.5, Number.NaN], (confirmations) => indexer({ confirmations }))
      yield* Options.rejects("maxBlockRange", [0, -1, 1.5, 2 ** 53], (maxBlockRange) => indexer({ maxBlockRange }))
      yield* Options.rejects("limit", [0, -1, 1.5, 10001], (limit) => indexer({ limit }))
    }))

  it.effect("StellarRelayer.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("confirmations", [-1, 1.5], (confirmations) => relayer({ confirmations }))
      yield* Options.rejects("validity", [0, -1, 1.5], (validity) => relayer({ validity }))
      yield* Options.rejects(
        "resourceFeeMultiplier",
        [0.5, 0, Number.NaN, Number.POSITIVE_INFINITY],
        (resourceFeeMultiplier) => relayer({ resourceFeeMultiplier })
      )
    }))

  it.effect("builds with the smallest valid options", () =>
    Layer.build(Layer.mergeAll(
      rpcLayer({ timeout: "1 millis", retries: 0, retryDelay: 0 }),
      indexer({ confirmations: 0, maxBlockRange: 1, limit: 10000 }),
      relayer({ confirmations: 0, validity: 1, resourceFeeMultiplier: 1 })
    )).pipe(Effect.scoped, Effect.asVoid))

  it.effect("layerConfig fails with a ConfigError naming an invalid value", () =>
    Effect.gen(function*() {
      const rpcError = yield* Options.buildError(
        StellarRpc.layerConfig({
          network: Config.succeed("Stellar"),
          endpoints: Config.succeed(endpoints),
          timeout: Config.succeed(0)
        }).pipe(Layer.provide(FetchHttpClient.layer))
      )
      Options.expectInvalidOption(rpcError, "timeout")
      const indexerError = yield* Options.buildError(
        StellarIndexer.layerConfig({ confirmations: Config.Int("STELLAR_CONFIRMATIONS") }).pipe(
          Layer.provide(rpc),
          fromEnv({ STELLAR_CONFIRMATIONS: "-1" })
        )
      )
      Options.expectInvalidOption(indexerError, "confirmations")
      const relayerError = yield* Options.buildError(
        StellarRelayer.layerConfig({ validity: Config.Int("STELLAR_VALIDITY") }).pipe(
          Layer.provide(rpc),
          fromEnv({ STELLAR_VALIDITY: "0" })
        )
      )
      Options.expectInvalidOption(relayerError, "validity")
    }))
})
