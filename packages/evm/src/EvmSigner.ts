/**
 * Signers of EIP-1559 transactions: a private key held in memory, or a custody API that only signs a hash. The
 * reason a signer receives the whole transaction is described in
 * [Concepts](https://github.com/spiko-tech/effect-blockchain/blob/main/docs/concepts.md#signers).
 *
 * @since 0.3.0
 */
import * as Config from "effect/Config"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { isHex, keccak256, parseSignature, recoverTransactionAddress, serializeTransaction } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { EvmAddress } from "./EvmAddress.ts"
import { EvmHexData } from "./EvmHexData.ts"
import type { EvmChainId } from "./EvmNetwork.ts"
import { isCreationWithoutInitCode, MISSING_INIT_CODE } from "./internal/creation.ts"

/**
 * A signature could not be produced: `cause` is the signer's own failure, or why its signature was refused. It never
 * holds a private key.
 *
 * @since 0.3.0
 * @category errors
 */
export class EvmSignerError extends Schema.TaggedError<EvmSignerError>()("EvmSignerError", {
  cause: Schema.Defect()
}) {}

/**
 * An EIP-1559 transaction before its signature. `value` (default 0), `maxFeePerGas` and `maxPriorityFeePerGas` are in
 * wei, `data` defaults to `0x`. Without `to` it creates a contract from the init code in `data`, at
 * `createdAddress({ sender, nonce })`.
 *
 * @since 0.3.0
 * @category models
 */
export interface EvmUnsignedTransaction {
  readonly chainId: EvmChainId
  readonly nonce: bigint
  readonly to?: EvmAddress | undefined
  readonly value?: bigint | undefined
  readonly data?: EvmHexData | undefined
  readonly gas: bigint
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
}

/**
 * Signs transactions sent from `address`. `signTransaction` returns the signed transaction, serialized as
 * `eth_sendRawTransaction` takes it.
 *
 * @since 0.3.0
 * @category models
 */
export interface EvmSigner {
  readonly address: EvmAddress
  readonly signTransaction: (transaction: EvmUnsignedTransaction) => Effect.Effect<EvmHexData, EvmSignerError>
}

const toError = (cause: unknown) => new EvmSignerError({ cause })

// EIP-1559 (https://eips.ethereum.org/EIPS/eip-1559): the `destination` of a creation is the empty byte string,
// which viem writes for a missing `to`
const serializable = (transaction: EvmUnsignedTransaction) => {
  if (isCreationWithoutInitCode(transaction)) throw new Error(MISSING_INIT_CODE)
  return {
    type: "eip1559" as const,
    chainId: transaction.chainId,
    nonce: Number(transaction.nonce),
    ...(transaction.to === undefined ? {} : { to: transaction.to }),
    value: transaction.value ?? BigInt(0),
    data: transaction.data ?? ("0x" as const),
    gas: transaction.gas,
    maxFeePerGas: transaction.maxFeePerGas,
    maxPriorityFeePerGas: transaction.maxPriorityFeePerGas
  }
}

/**
 * A signer holding a secp256k1 private key (32 bytes, 0x-prefixed hex) in memory. An invalid key fails with an
 * {@link EvmSignerError} that does not repeat it, and so does a transaction without `to` and without `data`.
 *
 * @since 0.3.0
 * @category constructors
 */
export const fromPrivateKey = (options: {
  readonly key: Redacted.Redacted<string>
}): Effect.Effect<EvmSigner, EvmSignerError> =>
  Effect.try({
    try: () => {
      const value = Redacted.value(options.key)
      if (!isHex(value)) throw new Error("not hex")
      return privateKeyToAccount(value)
    },
    // the thrown error can quote the key
    catch: () => new EvmSignerError({ cause: new Error("invalid private key") })
  }).pipe(Effect.map((account) => ({
    address: Schema.decodeSync(EvmAddress)(account.address),
    signTransaction: (transaction) =>
      Effect.tryPromise({ try: async () => account.signTransaction(serializable(transaction)), catch: toError }).pipe(
        Effect.map((signed) => EvmHexData.make(signed))
      )
  })))

/**
 * A signer for a key held elsewhere (a custody API, an HSM) that only signs a 32-byte hash. `signHash` receives the
 * keccak256 of the unsigned EIP-1559 serialization and returns the 65-byte signature `r || s || v`, `v` being 0, 1, 27
 * or 28. A failure of `signHash`, a malformed signature, one that does not recover to `address` and a transaction
 * without `to` and without `data` fail with an {@link EvmSignerError}.
 *
 * @since 0.3.0
 * @category constructors
 */
export const fromHashSigner = <E>(options: {
  readonly address: EvmAddress
  readonly signHash: (hash: EvmHexData) => Effect.Effect<EvmHexData, E>
}): EvmSigner => ({
  address: options.address,
  signTransaction: Effect.fnUntraced(function*(transaction) {
    const { hash, unsigned } = yield* Effect.try({
      try: () => {
        const unsigned = serializable(transaction)
        return { unsigned, hash: keccak256(serializeTransaction(unsigned)) }
      },
      catch: toError
    })
    const signature = yield* Effect.mapError(options.signHash(EvmHexData.make(hash)), toError)
    return yield* Effect.tryPromise({
      try: async () => {
        const signed = serializeTransaction(unsigned, parseSignature(signature))
        const signer = await recoverTransactionAddress({ serializedTransaction: signed })
        if (signer.toLowerCase() !== options.address) {
          throw new Error(`signed by ${signer}, expected ${options.address}`)
        }
        return EvmHexData.make(signed)
      },
      catch: toError
    })
  })
})

/**
 * Provides the signer `service` from a private key read from `Config`, as {@link fromPrivateKey} builds it. `service`
 * is a `Context.Service` of the application with an {@link EvmSigner} shape, one per account. The layer fails with a
 * `ConfigError` when the key is missing, and with an {@link EvmSignerError} when it is invalid.
 *
 * @example
 * ```ts
 * import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
 * import * as Config from "effect/Config"
 * import * as Context from "effect/Context"
 * import * as Effect from "effect/Effect"
 * import * as Layer from "effect/Layer"
 *
 * class Treasury extends Context.Service<Treasury, EvmSigner.EvmSigner>()("app/Treasury") {}
 * class Payouts extends Context.Service<Payouts, EvmSigner.EvmSigner>()("app/Payouts") {}
 *
 * declare const kmsSigner: EvmSigner.EvmSigner
 *
 * const program = Effect.gen(function*() {
 *   const treasury = yield* Treasury
 *   const payouts = yield* Payouts
 *   yield* Effect.log(`treasury ${treasury.address}, payouts ${payouts.address}`)
 * })
 *
 * const SignersLive = Layer.mergeAll(
 *   EvmSigner.layerConfig(Treasury, { key: Config.Redacted("TREASURY_PRIVATE_KEY") }),
 *   Layer.succeed(Payouts, kmsSigner)
 * )
 *
 * const main = program.pipe(Effect.provide(SignersLive))
 * ```
 *
 * @since 0.12.0
 * @category layers
 */
export const layerConfig = <I>(
  service: Context.Key<I, EvmSigner>,
  options: Config.Wrap<Parameters<typeof fromPrivateKey>[0]>
): Layer.Layer<I, EvmSignerError | Config.ConfigError> =>
  Layer.effect(service, Effect.flatMap(Config.unwrap(options), fromPrivateKey))
