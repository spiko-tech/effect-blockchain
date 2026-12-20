import { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
import * as StellarNetwork from "@effect-blockchain/stellar/StellarNetwork"
import * as StellarSigner from "@effect-blockchain/stellar/StellarSigner"
import { StellarTransactionEnvelopeXdr } from "@effect-blockchain/stellar/StellarXdr"
import { describe, expect, it } from "@effect/vitest"
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

// a throwaway seed, used on no network
const SEED = "SCZANGBA5YHTNYVVV4C3U252E2B6P6F5T3U6MM63WBSBZATAQI3EBTQ4"
const keypair = Keypair.fromSecret(SEED)
const ADDRESS = StellarAccountAddress.make(keypair.publicKey())
const OTHER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2))

const unsigned = () =>
  new TransactionBuilder(new Account(ADDRESS, "41"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: OTHER.publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimeout(0)
    .build()
const envelope = StellarTransactionEnvelopeXdr.make(unsigned().toEnvelope().toXdr("base64"))
const transaction = { network: StellarNetwork.make("StellarTestnet"), envelope }

describe("StellarSigner", () => {
  it.effect("fromPrivateKey signs like the SDK", () =>
    Effect.gen(function*() {
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(SEED) })
      expect(signer.address).toBe(ADDRESS)
      const expected = unsigned()
      expected.sign(keypair)
      expect(yield* signer.signTransaction(transaction)).toBe(expected.toEnvelope().toXdr("base64"))
      // the passphrase is part of what is signed
      expect(yield* signer.signTransaction({ ...transaction, network: StellarNetwork.make("Stellar") })).not.toBe(
        expected.toEnvelope().toXdr("base64")
      )
    }))

  it.effect("fromPrivateKey fails on an invalid seed without repeating it", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(StellarSigner.fromPrivateKey({ key: Redacted.make("SNOTASEED") }))
      expect(error._tag).toBe("StellarSignerError")
      expect(JSON.stringify(error) + String(error.cause)).not.toContain("SNOTASEED")
    }))

  it.effect("fromHashSigner hands the transaction hash over and adds the signature", () =>
    Effect.gen(function*() {
      const hashes: Array<string> = []
      const signer = StellarSigner.fromHashSigner({
        address: ADDRESS,
        signHash: (hash) => {
          hashes.push(hash)
          return Effect.succeed(new Uint8Array(keypair.sign(Buffer.from(hash.slice(2), "hex"))))
        }
      })
      const signed = TransactionBuilder.fromXdr(yield* signer.signTransaction(transaction), Networks.TESTNET)
      expect(hashes).toStrictEqual([`0x${Buffer.from(unsigned().hash()).toString("hex")}`])
      expect(signed.signatures.map((signature) => signature.hint.toBytes())).toStrictEqual([keypair.signatureHint()])

      // a fee bump has its own hash
      const inner = unsigned()
      inner.sign(keypair)
      const bump = TransactionBuilder.buildFeeBumpTransaction(ADDRESS, "200", inner, Networks.TESTNET)
      const bumped = TransactionBuilder.fromXdr(
        yield* signer.signTransaction({
          ...transaction,
          envelope: StellarTransactionEnvelopeXdr.make(bump.toEnvelope().toXdr("base64"))
        }),
        Networks.TESTNET
      )
      expect(hashes[1]).toBe(`0x${Buffer.from(bump.hash()).toString("hex")}`)
      expect(bumped.signatures).toHaveLength(1)
    }))

  it.effect("signAuthEntry signs the hash of an authorization entry", () =>
    Effect.gen(function*() {
      const hash = new Uint8Array(32).fill(7)
      const signAuthEntry = (signer: StellarSigner.StellarSigner) =>
        signer.signAuthEntry?.({ network: StellarNetwork.make("StellarTestnet"), hash }) ??
          Effect.die("no signAuthEntry")
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(SEED) })
      expect(yield* signAuthEntry(signer)).toStrictEqual(new Uint8Array(keypair.sign(Buffer.from(hash))))
      const failing = StellarSigner.fromHashSigner({ address: ADDRESS, signHash: () => Effect.fail("policy refused") })
      expect(yield* Effect.flip(signAuthEntry(failing))).toMatchObject({
        _tag: "StellarSignerError",
        cause: "policy refused"
      })
    }))

  it.effect("fromHashSigner fails on a failing signer, a foreign signature and a broken envelope", () =>
    Effect.gen(function*() {
      const failing = StellarSigner.fromHashSigner({ address: ADDRESS, signHash: () => Effect.fail("policy refused") })
      expect(yield* Effect.flip(failing.signTransaction(transaction))).toMatchObject({
        _tag: "StellarSignerError",
        cause: "policy refused"
      })
      const foreign = StellarSigner.fromHashSigner({
        address: ADDRESS,
        signHash: (hash) => Effect.succeed(new Uint8Array(OTHER.sign(Buffer.from(hash.slice(2), "hex"))))
      })
      expect((yield* Effect.flip(foreign.signTransaction(transaction)))._tag).toBe("StellarSignerError")
      expect(
        (yield* Effect.flip(foreign.signTransaction({
          ...transaction,
          // a cast: a value that skipped the schema still fails
          envelope: "not XDR" as StellarTransactionEnvelopeXdr
        })))._tag
      ).toBe(
        "StellarSignerError"
      )
    }))

  describe("layerConfig", () => {
    class Treasury extends Context.Service<Treasury, StellarSigner.StellarSigner>()("test/Treasury") {}
    const TreasuryLive = StellarSigner.layerConfig(Treasury, { key: Config.Redacted("TREASURY_SEED") })
    const env = (env: Record<string, string>) => ConfigProvider.layer(ConfigProvider.fromEnv({ env }))
    const program = Effect.flatMap(Treasury, (signer) => signer.signTransaction(transaction))

    it.effect("provides the signer whose seed it reads from Config", () =>
      Effect.gen(function*() {
        const expected = unsigned()
        expected.sign(keypair)
        expect((yield* Treasury).address).toBe(ADDRESS)
        expect(yield* program).toBe(expected.toEnvelope().toXdr("base64"))
      }).pipe(Effect.provide(TreasuryLive.pipe(Layer.provide(env({ TREASURY_SEED: SEED }))))))

    it.effect("fails with a ConfigError on a missing seed, and a StellarSignerError on an invalid one", () =>
      Effect.gen(function*() {
        const missing = yield* Effect.flip(Effect.provide(program, TreasuryLive.pipe(Layer.provide(env({})))))
        expect(missing._tag).toBe("ConfigError")
        const invalid = yield* Effect.flip(
          Effect.provide(program, TreasuryLive.pipe(Layer.provide(env({ TREASURY_SEED: "SNOTASEED" }))))
        )
        expect(invalid).toMatchObject({ _tag: "StellarSignerError", cause: new Error("invalid secret seed") })
      }))

    it.effect("lets a custody signer replace the in-memory seed under the same service", () =>
      Effect.gen(function*() {
        const custody = StellarSigner.fromHashSigner({
          address: ADDRESS,
          signHash: (hash) => Effect.succeed(new Uint8Array(keypair.sign(Buffer.from(hash.slice(2), "hex"))))
        })
        const inMemory = yield* Effect.provide(program, TreasuryLive.pipe(Layer.provide(env({ TREASURY_SEED: SEED }))))
        expect(yield* Effect.provide(program, Layer.succeed(Treasury, custody))).toBe(inMemory)
      }))
  })
})
