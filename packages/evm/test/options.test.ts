import * as Options from "@effect-blockchain/core/test/utils/options"
import * as EvmIndexer from "@effect-blockchain/evm/EvmIndexer"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import { describe, it } from "@effect/vitest"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

const endpoints = [{ name: "a", url: Redacted.make("https://a.rpc.test") }] as const
const rpc = Layer.mock(EvmRpc.EvmRpc)({ network: EvmNetwork.make("Ethereum") })

const rpcLayer = (options: { timeout?: Duration.Input; retries?: number; retryDelay?: Duration.Input }) =>
  EvmRpc.layer({ network: "Ethereum", endpoints, ...options }).pipe(Layer.provide(FetchHttpClient.layer))
const indexer = (options: Parameters<typeof EvmIndexer.layer>[0]) => EvmIndexer.layer(options).pipe(Layer.provide(rpc))
const relayer = (options: Parameters<typeof EvmRelayer.layer>[0]) => EvmRelayer.layer(options).pipe(Layer.provide(rpc))
const fromEnv = (env: Record<string, string>) => Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))

describe("layer options", () => {
  it.effect("EvmRpc.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("timeout", [0, -1, "1 lightyears"], (timeout) => rpcLayer({ timeout }))
      yield* Options.rejects("retries", [-1, 1.5, Number.NaN], (retries) => rpcLayer({ retries }))
      yield* Options.rejects("retryDelay", [-1, "-1 millis"], (retryDelay) => rpcLayer({ retryDelay }))
    }))

  it.effect("EvmIndexer.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("confirmations", [-1, 1.5, Number.NaN], (confirmations) => indexer({ confirmations }))
      yield* Options.rejects("maxBlockRange", [0, -1, 1.5, 2 ** 53], (maxBlockRange) => indexer({ maxBlockRange }))
    }))

  it.effect("EvmRelayer.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("confirmations", [-1, 1.5], (confirmations) => relayer({ confirmations }))
      yield* Options.rejects(
        "gasMultiplier",
        [0.5, 0, Number.NaN, Number.POSITIVE_INFINITY],
        (gasMultiplier) => relayer({ gasMultiplier })
      )
    }))

  it.effect("builds with the smallest valid options", () =>
    Layer.build(Layer.mergeAll(
      rpcLayer({ timeout: "1 millis", retries: 0, retryDelay: 0 }),
      indexer({ confirmations: 0, maxBlockRange: 1 }),
      relayer({ confirmations: 0, gasMultiplier: 1 })
    )).pipe(Effect.scoped, Effect.asVoid))

  it.effect("layerConfig fails with a ConfigError naming an invalid value", () =>
    Effect.gen(function*() {
      const rpcError = yield* Options.buildError(
        EvmRpc.layerConfig({
          network: Config.succeed("Ethereum"),
          endpoints: Config.succeed(endpoints),
          retries: Config.Int("ETHEREUM_RETRIES")
        }).pipe(Layer.provide(FetchHttpClient.layer), fromEnv({ ETHEREUM_RETRIES: "-1" }))
      )
      Options.expectInvalidOption(rpcError, "retries")
      const indexerError = yield* Options.buildError(
        EvmIndexer.layerConfig({ confirmations: Config.Int("ETHEREUM_CONFIRMATIONS") }).pipe(
          Layer.provide(rpc),
          fromEnv({ ETHEREUM_CONFIRMATIONS: "-1" })
        )
      )
      Options.expectInvalidOption(indexerError, "confirmations")
      const relayerError = yield* Options.buildError(
        EvmRelayer.layerConfig({ gasMultiplier: Config.Number("ETHEREUM_GAS_MULTIPLIER") }).pipe(
          Layer.provide(rpc),
          fromEnv({ ETHEREUM_GAS_MULTIPLIER: "0.9" })
        )
      )
      Options.expectInvalidOption(relayerError, "gasMultiplier")
    }))
})
