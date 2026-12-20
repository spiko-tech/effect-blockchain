import * as Options from "@effect-blockchain/core/test/utils/options"
import * as SolanaIndexer from "@effect-blockchain/solana/SolanaIndexer"
import * as SolanaNetwork from "@effect-blockchain/solana/SolanaNetwork"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import { describe, it } from "@effect/vitest"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

const endpoints = [{ name: "a", url: Redacted.make("https://a.rpc.test") }] as const
const rpc = Layer.mock(SolanaRpc.SolanaRpc)({ network: SolanaNetwork.make("Solana") })

const rpcLayer = (options: { timeout?: Duration.Input; retries?: number; retryDelay?: Duration.Input }) =>
  SolanaRpc.layer({ network: "Solana", endpoints, ...options }).pipe(Layer.provide(FetchHttpClient.layer))
const indexer = (options: Parameters<typeof SolanaIndexer.layer>[0]) =>
  SolanaIndexer.layer(options).pipe(Layer.provide(rpc))
const relayer = (options: Parameters<typeof SolanaRelayer.layer>[0]) =>
  SolanaRelayer.layer(options).pipe(Layer.provide(rpc))
const fromEnv = (env: Record<string, string>) => Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))

describe("layer options", () => {
  it.effect("SolanaRpc.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("timeout", [0, -1, "1 lightyears"], (timeout) => rpcLayer({ timeout }))
      yield* Options.rejects("retries", [-1, 1.5, Number.NaN], (retries) => rpcLayer({ retries }))
      yield* Options.rejects("retryDelay", [-1, "-1 millis"], (retryDelay) => rpcLayer({ retryDelay }))
    }))

  it.effect("SolanaIndexer.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("confirmations", [-1, 1.5, Number.NaN], (confirmations) => indexer({ confirmations }))
      yield* Options.rejects("maxBatchSize", [0, -1, 1.5, 2 ** 53], (maxBatchSize) => indexer({ maxBatchSize }))
    }))

  it.effect("SolanaRelayer.layer fails with a ConfigError naming an invalid option", () =>
    Effect.gen(function*() {
      yield* Options.rejects("confirmations", [-1, 1.5], (confirmations) => relayer({ confirmations }))
      yield* Options.rejects(
        "computeUnitMultiplier",
        [0.5, 0, Number.NaN, Number.POSITIVE_INFINITY],
        (computeUnitMultiplier) => relayer({ computeUnitMultiplier })
      )
    }))

  it.effect("builds with the smallest valid options", () =>
    Layer.build(Layer.mergeAll(
      rpcLayer({ timeout: "1 millis", retries: 0, retryDelay: 0 }),
      indexer({ confirmations: 0, maxBatchSize: 1 }),
      relayer({ confirmations: 0, computeUnitMultiplier: 1 })
    )).pipe(Effect.scoped, Effect.asVoid))

  it.effect("layerConfig fails with a ConfigError naming an invalid value", () =>
    Effect.gen(function*() {
      const rpcError = yield* Options.buildError(
        SolanaRpc.layerConfig({
          network: Config.succeed("Solana"),
          endpoints: Config.succeed(endpoints),
          timeout: Config.succeed(0)
        }).pipe(Layer.provide(FetchHttpClient.layer))
      )
      Options.expectInvalidOption(rpcError, "timeout")
      const indexerError = yield* Options.buildError(
        SolanaIndexer.layerConfig({ confirmations: Config.Int("SOLANA_CONFIRMATIONS") }).pipe(
          Layer.provide(rpc),
          fromEnv({ SOLANA_CONFIRMATIONS: "-1" })
        )
      )
      Options.expectInvalidOption(indexerError, "confirmations")
      const relayerError = yield* Options.buildError(
        SolanaRelayer.layerConfig({ computeUnitMultiplier: Config.Number("SOLANA_COMPUTE_UNIT_MULTIPLIER") }).pipe(
          Layer.provide(rpc),
          fromEnv({ SOLANA_COMPUTE_UNIT_MULTIPLIER: "0.9" })
        )
      )
      Options.expectInvalidOption(relayerError, "computeUnitMultiplier")
    }))
})
