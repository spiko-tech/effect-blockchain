import * as Options from "@effect-blockchain/core/test/utils/options"
import * as StarknetIndexer from "@effect-blockchain/starknet/StarknetIndexer"
import * as StarknetNetwork from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import { describe, it } from "@effect/vitest"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

const endpoints = [{ name: "a", url: Redacted.make("https://a.rpc.test") }] as const
const rpc = Layer.mock(StarknetRpc.StarknetRpc)({ network: StarknetNetwork.make("Starknet") })

const rpcLayer = (options: { timeout?: Duration.Input; retries?: number; retryDelay?: Duration.Input }) =>
  StarknetRpc.layer({ network: "Starknet", endpoints, ...options }).pipe(Layer.provide(FetchHttpClient.layer))
const indexer = (options: Parameters<typeof StarknetIndexer.layer>[0]) =>
  StarknetIndexer.layer(options).pipe(Layer.provide(rpc))
const relayer = (options: Parameters<typeof StarknetRelayer.layer>[0]) =>
  StarknetRelayer.layer(options).pipe(Layer.provide(rpc))
const fromEnv = (env: Record<string, string>) => Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))

describe("layer options", () => {
  it.effect("StarknetRpc.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("timeout", [0, -1, "1 lightyears"], (timeout) => rpcLayer({ timeout }))
      yield* Options.rejects("retries", [-1, 1.5, Number.NaN], (retries) => rpcLayer({ retries }))
      yield* Options.rejects("retryDelay", [-1, "-1 millis"], (retryDelay) => rpcLayer({ retryDelay }))
    }))

  it.effect("StarknetIndexer.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("confirmations", [-1, 1.5, Number.NaN], (confirmations) => indexer({ confirmations }))
      yield* Options.rejects("maxBlockRange", [0, -1, 1.5, 2 ** 53], (maxBlockRange) => indexer({ maxBlockRange }))
      yield* Options.rejects("chunkSize", [0, -1, 1.5], (chunkSize) => indexer({ chunkSize }))
    }))

  it.effect("StarknetRelayer.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("confirmations", [-1, 1.5], (confirmations) => relayer({ confirmations }))
      yield* Options.rejects("feeMultiplier", [0.5, 0, Number.NaN, Number.POSITIVE_INFINITY], (feeMultiplier) =>
        relayer({ feeMultiplier }))
    }))

  it.effect("builds with the smallest valid options", () =>
    Layer.build(Layer.mergeAll(
      rpcLayer({ timeout: "1 millis", retries: 0, retryDelay: 0 }),
      indexer({ confirmations: 0, maxBlockRange: 1, chunkSize: 1 }),
      relayer({ confirmations: 0, feeMultiplier: 1 })
    )).pipe(Effect.scoped, Effect.asVoid))

  it.effect("layerConfig fails with a ConfigError naming an invalid value", () =>
    Effect.gen(function*() {
      const rpcError = yield* Options.buildError(
        StarknetRpc.layerConfig({
          network: Config.succeed("Starknet"),
          endpoints: Config.succeed(endpoints),
          timeout: Config.succeed(0)
        }).pipe(Layer.provide(FetchHttpClient.layer))
      )
      Options.expectInvalidOption(rpcError, "timeout")
      const indexerError = yield* Options.buildError(
        StarknetIndexer.layerConfig({ confirmations: Config.Int("STARKNET_CONFIRMATIONS") }).pipe(
          Layer.provide(rpc),
          fromEnv({ STARKNET_CONFIRMATIONS: "-1" })
        )
      )
      Options.expectInvalidOption(indexerError, "confirmations")
      const relayerError = yield* Options.buildError(
        StarknetRelayer.layerConfig({ feeMultiplier: Config.Number("STARKNET_FEE_MULTIPLIER") }).pipe(
          Layer.provide(rpc),
          fromEnv({ STARKNET_FEE_MULTIPLIER: "0.9" })
        )
      )
      Options.expectInvalidOption(relayerError, "feeMultiplier")
    }))
})
