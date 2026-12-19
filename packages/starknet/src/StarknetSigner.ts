/**
 * Signers of V3 `INVOKE` and `DEPLOY_ACCOUNT` transactions: a private key held in memory, or a custody API that only
 * signs a hash. The reason a signer receives the whole transaction is described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#signers).
 *
 * A Starknet signature is whatever the account contract at `address` validates, so a signer returns felts and its
 * address is given, not derived from the key. OpenZeppelin and Argent accounts validate `[r, s]` on the Stark curve.
 *
 * @since 0.2.0
 */
import * as Config from "effect/Config"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { ec, num } from "starknet"
import { transactionHash } from "./internal/transactionHash.ts"
import type { StarknetAddress } from "./StarknetAddress.ts"
import type { StarknetDeployAccountTransaction, StarknetInvokeTransaction } from "./StarknetTransaction.ts"
import type { StarknetTransactionHash } from "./StarknetTransactionHash.ts"

/**
 * A signature could not be produced: `cause` is the signer's own failure, or why its signature was refused. It never
 * holds a private key.
 *
 * @since 0.2.0
 * @category errors
 */
export class StarknetSignerError extends Schema.TaggedError<StarknetSignerError>()("StarknetSignerError", {
  cause: Schema.Defect()
}) {}

/**
 * A V3 transaction before its signature.
 *
 * @since 0.2.0
 * @category models
 */
export type StarknetUnsignedTransaction =
  | Omit<StarknetInvokeTransaction, "signature">
  | Omit<StarknetDeployAccountTransaction, "signature">

/**
 * Signs transactions sent from the account contract at `address`. `signTransaction` returns the signature felts, in
 * the format that account contract validates.
 *
 * @since 0.2.0
 * @category models
 */
export interface StarknetSigner {
  readonly address: StarknetAddress
  readonly signTransaction: (
    transaction: StarknetUnsignedTransaction
  ) => Effect.Effect<ReadonlyArray<string>, StarknetSignerError>
}

const toError = (cause: unknown) => cause instanceof StarknetSignerError ? cause : new StarknetSignerError({ cause })

const isFelts = Schema.is(Schema.Array(Schema.String.check(Schema.isPattern(/^0x[0-9a-fA-F]{1,64}$/))))

/**
 * A signer for a key held elsewhere (a custody API, an HSM) that only signs a hash. `signHash` receives the V3
 * transaction hash and returns the signature felts of the account at `address`, `[r, s]` for OpenZeppelin and Argent
 * accounts. A failure of `signHash` or a signature that is not 0x-prefixed felts fails with a
 * {@link StarknetSignerError}; the signature itself is only checked by the account contract.
 *
 * @since 0.2.0
 * @category constructors
 */
export const fromHashSigner = <E>(options: {
  readonly address: StarknetAddress
  readonly signHash: (hash: StarknetTransactionHash) => Effect.Effect<ReadonlyArray<string>, E>
}): StarknetSigner => ({
  address: options.address,
  signTransaction: Effect.fnUntraced(function*(transaction) {
    const hash = yield* Effect.try({ try: () => transactionHash(transaction), catch: toError })
    const signature = yield* Effect.mapError(options.signHash(hash), toError)
    if (!isFelts(signature)) return yield* toError(new Error("the signature is not an array of 0x-prefixed felts"))
    return signature
  })
})

/**
 * A signer holding the Stark curve private key (hex) of the account at `address` in memory, signing
 * `[r, s]` as OpenZeppelin and Argent accounts validate. An invalid key fails with a {@link StarknetSignerError} that
 * does not repeat it.
 *
 * @since 0.2.0
 * @category constructors
 */
export const fromPrivateKey = (options: {
  readonly address: StarknetAddress
  readonly key: Redacted.Redacted<string>
}): Effect.Effect<StarknetSigner, StarknetSignerError> =>
  Effect.try({
    try: () => {
      const key = Redacted.value(options.key)
      ec.starkCurve.getStarkKey(key)
      return key
    },
    // the thrown error can quote the key
    catch: () => new StarknetSignerError({ cause: new Error("invalid private key") })
  }).pipe(Effect.map((key) =>
    fromHashSigner({
      address: options.address,
      signHash: (hash) =>
        Effect.try({
          try: () => {
            const { r, s } = ec.starkCurve.sign(hash, key)
            return [num.toHex(r), num.toHex(s)]
          },
          catch: toError
        })
    })
  ))

/**
 * Provides the signer `service` from an account address and its private key read from `Config`, as
 * {@link fromPrivateKey} builds it. `service` is a `Context.Service` of the application with a {@link StarknetSigner}
 * shape, one per account. The layer fails with a `ConfigError` when the address or the key is missing or the address
 * is malformed, and with a {@link StarknetSignerError} when the key is invalid.
 *
 * @example
 * ```ts
 * import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
 * import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
 * import * as Config from "effect/Config"
 * import * as Context from "effect/Context"
 * import * as Effect from "effect/Effect"
 * import * as Layer from "effect/Layer"
 *
 * class Treasury extends Context.Service<Treasury, StarknetSigner.StarknetSigner>()("app/Treasury") {}
 * class Payouts extends Context.Service<Payouts, StarknetSigner.StarknetSigner>()("app/Payouts") {}
 *
 * declare const kmsSigner: StarknetSigner.StarknetSigner
 *
 * const program = Effect.gen(function*() {
 *   const treasury = yield* Treasury
 *   const payouts = yield* Payouts
 *   yield* Effect.log(`treasury ${treasury.address}, payouts ${payouts.address}`)
 * })
 *
 * const SignersLive = Layer.mergeAll(
 *   StarknetSigner.layerConfig(Treasury, {
 *     address: Config.schema(StarknetAddress, "TREASURY_ADDRESS"),
 *     key: Config.Redacted("TREASURY_PRIVATE_KEY")
 *   }),
 *   Layer.succeed(Payouts, kmsSigner)
 * )
 *
 * const main = program.pipe(Effect.provide(SignersLive))
 * ```
 *
 * @since 0.10.0
 * @category layers
 */
export const layerConfig = <I>(
  service: Context.Key<I, StarknetSigner>,
  options: Config.Wrap<Parameters<typeof fromPrivateKey>[0]>
): Layer.Layer<I, StarknetSignerError | Config.ConfigError> =>
  Layer.effect(service, Effect.flatMap(Config.unwrap(options), fromPrivateKey))
