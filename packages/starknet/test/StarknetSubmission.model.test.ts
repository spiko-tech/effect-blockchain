// `StarknetSubmission` and `StarknetRelayer` against the sequencer model of `utils/sequencerModel.ts`: the rules of the
// Apollo mempool and the wording of Juno, read in their source. Only the Sepolia suite confirms them on a network.
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import { STRK_TOKEN_ADDRESS } from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { hash } from "starknet"
import * as SequencerModel from "./utils/sequencerModel.ts"

const ADDRESS = StarknetAddress.make(`0x${"0".repeat(62)}a1`)
const payload = {
  calls: [{ contractAddress: STRK_TOKEN_ADDRESS, entrypoint: "transfer", calldata: [ADDRESS, "0x1", "0x0"] }] as const
}

const feesOf = (price: bigint, tip: bigint): StarknetRelayer.StarknetFees => ({
  resourceBounds: {
    l1Gas: { maxAmount: BigInt(0), maxPricePerUnit: BigInt(0) },
    l1DataGas: { maxAmount: BigInt(1000), maxPricePerUnit: BigInt(1) },
    l2Gas: { maxAmount: BigInt(1_000_000), maxPricePerUnit: price }
  },
  tip
})

// a new model, the relayer over it, and the submission of one account
const setupWith = Effect.fnUntraced(function*(options?: SequencerModel.Options) {
  const model = yield* SequencerModel.start(options)
  const chain = yield* Layer.build(
    StarknetRelayer.layer({ confirmations: 0 }).pipe(
      Layer.provideMerge(
        StarknetRpc.layer({
          network: SequencerModel.NETWORK,
          endpoints: [{ name: "model", url: Redacted.make(model.url) }],
          retries: 0
        })
      ),
      Layer.provide(FetchHttpClient.layer),
      Layer.orDie
    )
  )
  const signer = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: Redacted.make("0x1234") })
  const submission = StarknetSubmission.make({ signer, network: SequencerModel.NETWORK })
  const relayer = yield* Effect.provide(StarknetRelayer.StarknetRelayer, chain)
  const sign = (nonce: bigint, fees: StarknetRelayer.StarknetFees) =>
    relayer.sign({ signer, calls: payload.calls, nonce, fees })
  // `Accepted`, or the reason of the refusal
  const answer = (signed: StarknetRelayer.StarknetSignedTransaction) =>
    relayer.broadcast(signed).pipe(
      Effect.as("Accepted"),
      Effect.catchTag("StarknetBroadcastError", (error) => Effect.succeed(error.reason._tag))
    )
  const statusOf = (hash: StarknetRelayer.StarknetSignedTransaction["hash"]) =>
    Effect.map(relayer.fetchTransactionStatus({ hash }), (status) => status._tag)
  return { model, chain, submission, relayer, sign, answer, statusOf }
})

const setup = setupWith()

const PRICE = SequencerModel.L2_GAS_PRICE

describe("StarknetSubmission on the sequencer model", () => {
  // the policy raises by nothing: the raise is the one of the adapter
  it.live.each([
    { price: PRICE, tip: BigInt(0) },
    { price: PRICE, tip: BigInt(1) },
    { price: PRICE + BigInt(1), tip: BigInt(9) },
    { price: PRICE + BigInt(7), tip: BigInt(10) },
    { price: PRICE * BigInt(3) + BigInt(99), tip: BigInt(1_000_001) }
  ])(
    "replace offers a raise the mempool takes, from a price of $price and a tip of $tip",
    ({ price, tip }) =>
      Effect.gen(function*() {
        const { answer, chain, sign, statusOf, submission } = yield* setup
        const policy = yield* Submission.makePolicy({ feeMultiplier: 1 })
        const prepared = { ...feesOf(price, tip), overallFee: BigInt(0) }
        const original = yield* submission.sign({ payload, prepared, sequence: BigInt(0), previous: [] }).pipe(
          Effect.provide(chain)
        )
        yield* Effect.provide(submission.broadcast(original), chain)
        const replacement = yield* Effect.provide(
          submission.replace({ attempts: [original], payload, prepared, policy }),
          chain
        )
        const { l2Gas } = replacement.signed.resourceBounds
        // one FRI less on either field is under the rule
        expect(yield* answer(yield* sign(BigInt(0), feesOf(l2Gas.maxPricePerUnit - BigInt(1), replacement.signed.tip))))
          .toBe("ReplacementUnderpriced")
        if (tip > BigInt(0)) {
          expect(
            yield* answer(yield* sign(BigInt(0), feesOf(l2Gas.maxPricePerUnit, replacement.signed.tip - BigInt(1))))
          ).toBe("ReplacementUnderpriced")
        }
        expect(yield* statusOf(original.hash)).toBe("Pending")
        yield* Effect.provide(submission.broadcast(replacement), chain)
        expect(yield* statusOf(replacement.hash)).toBe("Pending")
        expect(yield* statusOf(original.hash)).toBe("NotFound")
      }).pipe(Effect.scoped)
  )

  it.live("the mempool takes a replacement that keeps a tip of 0 and raises the price by 10%", () =>
    Effect.gen(function*() {
      const { answer, sign } = yield* setup
      expect(yield* answer(yield* sign(BigInt(0), feesOf(PRICE, BigInt(0))))).toBe("Accepted")
      expect(yield* answer(yield* sign(BigInt(0), feesOf(PRICE * BigInt(11) / BigInt(10) - BigInt(1), BigInt(0)))))
        .toBe("ReplacementUnderpriced")
      expect(yield* answer(yield* sign(BigInt(0), feesOf(PRICE * BigInt(11) / BigInt(10), BigInt(0))))).toBe("Accepted")
    }).pipe(Effect.scoped))

  it.live("an underpriced replacement, answered under the code of a used nonce, is no used nonce", () =>
    Effect.gen(function*() {
      const { model, relayer, sign, statusOf } = yield* setup
      const original = yield* sign(BigInt(0), feesOf(PRICE, BigInt(5)))
      yield* relayer.broadcast(original)
      const error = yield* Effect.flip(relayer.broadcast(yield* sign(BigInt(0), feesOf(PRICE, BigInt(6)))))
      expect(error).toBeInstanceOf(StarknetRelayer.StarknetBroadcastError)
      const refusal = error as StarknetRelayer.StarknetBroadcastError
      expect(refusal.reason._tag).toBe("ReplacementUnderpriced")
      expect(StarknetSubmission.isFinal(refusal, "broadcast")).toBe(false)
      // the node says 52, the code of a used nonce, and words the refusal of the mempool in `data`
      const cause = refusal.cause as StarknetRpc.StarknetRpcError
      expect(cause.code).toBe(52)
      expect(JsonRpc.errorDataOf(cause)).toStrictEqual([expect.stringContaining("MempoolError(DuplicateNonce")])
      // the nonce is unused, and the original lands
      expect(yield* relayer.fetchNonce({ address: ADDRESS })).toBe(BigInt(0))
      yield* model.produceBlock
      expect(yield* statusOf(original.hash)).toBe("Confirmed")
    }).pipe(Effect.scoped))

  it.live("a nonce outside the window of 200 above the account's, or below it, is an InvalidNonce", () =>
    Effect.gen(function*() {
      const { answer, model, sign } = yield* setup
      const fees = feesOf(PRICE, BigInt(0))
      expect(yield* answer(yield* sign(SequencerModel.MAX_NONCE_GAP + BigInt(1), fees))).toBe("InvalidNonce")
      expect(yield* answer(yield* sign(SequencerModel.MAX_NONCE_GAP, fees))).toBe("Accepted")
      expect(yield* answer(yield* sign(BigInt(0), fees))).toBe("Accepted")
      yield* model.produceBlock
      // the nonce 0 is used: another transaction at it is refused, and the same one is known
      expect(yield* answer(yield* sign(BigInt(0), feesOf(PRICE * BigInt(2), BigInt(0))))).toBe("InvalidNonce")
      expect(yield* answer(yield* sign(BigInt(0), fees))).toBe("Accepted")
    }).pipe(Effect.scoped))

  it.live("a price under the one of the block, answered as an unexpected error, is an InsufficientResources", () =>
    Effect.gen(function*() {
      const { model, relayer, sign } = yield* setup
      yield* model.setL2GasPrice(PRICE * BigInt(2))
      const error = yield* Effect.flip(relayer.broadcast(yield* sign(BigInt(0), feesOf(PRICE, BigInt(0)))))
      expect(error).toBeInstanceOf(StarknetRelayer.StarknetBroadcastError)
      const refusal = error as StarknetRelayer.StarknetBroadcastError
      expect(refusal.reason._tag).toBe("InsufficientResources")
      expect((refusal.cause as StarknetRpc.StarknetRpcError).code).toBe(63)
      expect(StarknetSubmission.isFinal(refusal, "broadcast")).toBe(false)
    }).pipe(Effect.scoped))

  // Madara 0.11.0-alpha.9 gives both refusals the code 55: only the text of `data` tells the price, which a later
  // broadcast can meet, from the validation of the account, which is final
  it.live("a price under the one of the block, answered as a validation failure, is an InsufficientResources", () =>
    Effect.gen(function*() {
      const { chain, model, relayer, sign, submission } = yield* setupWith({ madaraWording: true, refusesNoCall: true })
      yield* model.setL2GasPrice(PRICE * BigInt(2))
      const error = yield* Effect.flip(relayer.broadcast(yield* sign(BigInt(0), feesOf(PRICE, BigInt(0)))))
      expect(error).toBeInstanceOf(StarknetRelayer.StarknetBroadcastError)
      const refusal = error as StarknetRelayer.StarknetBroadcastError
      expect(refusal.reason._tag).toBe("InsufficientResources")
      const cause = refusal.cause as StarknetRpc.StarknetRpcError
      expect(cause.code).toBe(55)
      expect(JsonRpc.errorDataOf(cause)).toStrictEqual([
        `Resource bounds were not satisfied: Max L2Gas price (${PRICE}) is lower than the actual gas price: ${
          PRICE * BigInt(2)
        }.`
      ])
      expect(StarknetSubmission.isFinal(refusal, "broadcast")).toBe(false)
      // the account refuses an `INVOKE` without a call under the same code: that one stays final
      const policy = yield* Submission.makePolicy({ feeMultiplier: 1 })
      const prepared = { ...feesOf(PRICE * BigInt(2), BigInt(0)), overallFee: BigInt(0) }
      // called through a constant: oxlint reads `.fill(object)` as `Array.prototype.fill`
      const { fill } = submission
      const filler = yield* Effect.provide(
        fill({ payload, prepared, sequence: BigInt(0), attempts: [], policy }),
        chain
      )
      const refused = yield* Effect.flip(Effect.provide(submission.broadcast(filler), chain))
      expect(refused).toMatchObject({ _tag: "StarknetBroadcastError", reason: { _tag: "ValidationFailure" } })
      expect(StarknetSubmission.isFinal(refused, "broadcast")).toBe(true)
    }).pipe(Effect.scoped))

  describe("DEPLOY_ACCOUNT", () => {
    const KEY = Redacted.make("0x71d7bb07b9a64f6f78ac4c816aff4da9")
    const PUBLIC_KEY = "0x39d9e6ce352ad4530a0ef5d5a18fd3303c3606a7fa6ac5b620020ad681cc33b"
    const deployment = {
      classHash: "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564",
      salt: PUBLIC_KEY,
      constructorCalldata: [PUBLIC_KEY]
    }
    const DEPLOYED = Schema.decodeSync(StarknetAddress)(
      hash.calculateContractAddressFromHash(PUBLIC_KEY, deployment.classHash, [PUBLIC_KEY], 0)
    )
    // the model, the relayer over it, and the deployment submission of an address without a contract
    const deploying = Effect.fnUntraced(function*(options?: SequencerModel.Options) {
      const { answer, chain, model, relayer, statusOf } = yield* setupWith(options)
      const signer = yield* StarknetSigner.fromPrivateKey({ address: DEPLOYED, key: KEY })
      const submission = StarknetSubmission.makeDeployAccount({ signer, network: SequencerModel.NETWORK })
      const sign = (fees: StarknetRelayer.StarknetFees) => relayer.signDeployAccount({ signer, ...deployment, fees })
      const invoke = (nonce: bigint) =>
        relayer.sign({ signer, calls: payload.calls, nonce, fees: feesOf(PRICE, BigInt(0)) })
      return { answer, chain, model, relayer, statusOf, signer, submission, sign, invoke }
    })

    it.live("lands at the nonce 0 of the address it deploys, and the block names the account in its receipt", () =>
      Effect.gen(function*() {
        const { chain, model, relayer, submission } = yield* deploying()
        const prepared = { ...feesOf(PRICE, BigInt(0)), overallFee: BigInt(0) }
        const attempt = yield* submission.sign({ payload: deployment, prepared, sequence: BigInt(0), previous: [] })
          .pipe(Effect.provide(chain))
        yield* Effect.provide(submission.broadcast(attempt), chain)
        const observe = Effect.provide(
          submission.observe({ payload: deployment, attempts: [attempt], sequence: BigInt(0) }),
          chain
        )
        expect(yield* observe).toStrictEqual({ _tag: "Pending" })
        expect(yield* relayer.fetchNonce({ address: DEPLOYED })).toBe(BigInt(0))
        yield* model.produceBlock
        expect(yield* observe).toStrictEqual({ _tag: "Confirmed", hash: attempt.hash, block: expect.any(BigInt) })
        expect(yield* relayer.fetchNonce({ address: DEPLOYED })).toBe(BigInt(1))
      }).pipe(Effect.scoped))

    it.live("another deployment of a deployed account is an InvalidNonce, the same one again a success", () =>
      Effect.gen(function*() {
        const { answer, model, relayer, sign } = yield* deploying()
        const first = yield* sign(feesOf(PRICE, BigInt(0)))
        expect(yield* answer(first)).toBe("Accepted")
        yield* model.produceBlock
        const error = yield* Effect.flip(relayer.broadcast(yield* sign(feesOf(PRICE, BigInt(1)))))
        expect(error).toMatchObject({ _tag: "StarknetBroadcastError", reason: { _tag: "InvalidNonce" } })
        // `validate_nonce` of the gateway
        expect(JsonRpc.errorDataOf(error.cause)).toStrictEqual([
          "Invalid deploy account transaction. Account is already deployed (nonce=0x1)."
        ])
        expect(StarknetSubmission.isFinal(error, "broadcast")).toBe(false)
        expect(yield* answer(first)).toBe("Accepted")
      }).pipe(Effect.scoped))

    it.live("a deployment that pays more replaces the one that waits, under the rule of an INVOKE", () =>
      Effect.gen(function*() {
        const { answer, chain, model, sign, statusOf, submission } = yield* deploying()
        const policy = yield* Submission.makePolicy({ feeMultiplier: 1 })
        const prepared = { ...feesOf(PRICE, BigInt(5)), overallFee: BigInt(0) }
        const original = yield* submission.sign({ payload: deployment, prepared, sequence: BigInt(0), previous: [] })
          .pipe(Effect.provide(chain))
        yield* Effect.provide(submission.broadcast(original), chain)
        const replacement = yield* Effect.provide(
          submission.replace({ attempts: [original], payload: deployment, prepared, policy }),
          chain
        )
        const { l2Gas } = replacement.signed.resourceBounds
        // one FRI less on either field is under the rule
        expect(yield* answer(yield* sign(feesOf(l2Gas.maxPricePerUnit - BigInt(1), replacement.signed.tip))))
          .toBe("ReplacementUnderpriced")
        expect(yield* answer(yield* sign(feesOf(l2Gas.maxPricePerUnit, replacement.signed.tip - BigInt(1)))))
          .toBe("ReplacementUnderpriced")
        yield* Effect.provide(submission.broadcast(replacement), chain)
        expect(yield* statusOf(original.hash)).toBe("NotFound")
        yield* model.produceBlock
        expect(yield* statusOf(replacement.hash)).toBe("Confirmed")
      }).pipe(Effect.scoped))

    it.live("the first INVOKE of the account waits behind its deployment in the mempool, and lands after it", () =>
      Effect.gen(function*() {
        const { answer, invoke, model, relayer, sign, statusOf } = yield* deploying()
        const deployed = yield* sign(feesOf(PRICE, BigInt(0)))
        expect(yield* answer(deployed)).toBe("Accepted")
        const first = yield* invoke(BigInt(1))
        expect(yield* answer(first)).toBe("Accepted")
        yield* model.produceBlock
        expect(yield* statusOf(deployed.hash)).toBe("Confirmed")
        expect(yield* statusOf(first.hash)).toBe("Confirmed")
        expect(yield* relayer.fetchNonce({ address: DEPLOYED })).toBe(BigInt(2))
      }).pipe(Effect.scoped))

    it.live("a balance under the resource bounds, answered as a validation failure, is an InsufficientFunds", () =>
      Effect.gen(function*() {
        const { answer, model, relayer, sign, statusOf } = yield* deploying({ balances: true })
        const signed = yield* sign(feesOf(PRICE, BigInt(0)))
        const error = yield* Effect.flip(relayer.broadcast(signed))
        expect(error).toMatchObject({ _tag: "StarknetBroadcastError", reason: { _tag: "InsufficientFunds" } })
        // the validator of the blockifier, which the gateway answers under the code of a validation failure
        const cause = error.cause as StarknetRpc.StarknetRpcError
        expect(cause.code).toBe(55)
        expect(JsonRpc.errorDataOf(cause)).toStrictEqual([
          expect.stringMatching(/^Resources bounds \(.*\) exceed balance \(0\)\.$/)
        ])
        // not final: the same transaction lands once the address holds its bounds
        expect(StarknetSubmission.isFinal(error, "broadcast")).toBe(false)
        const { l1DataGas, l2Gas } = signed.signed.resourceBounds
        const bounds = l1DataGas.maxAmount * l1DataGas.maxPricePerUnit + l2Gas.maxAmount * l2Gas.maxPricePerUnit
        yield* model.fund(DEPLOYED, bounds - BigInt(1))
        expect(yield* answer(signed)).toBe("InsufficientFunds")
        yield* model.fund(DEPLOYED, BigInt(1))
        expect(yield* answer(signed)).toBe("Accepted")
        yield* model.produceBlock
        expect(yield* statusOf(signed.hash)).toBe("Confirmed")
      }).pipe(Effect.scoped))
  })

  it.live("the mempool forgets a transaction after its time to live, and takes it again", () =>
    Effect.gen(function*() {
      const { answer, model, sign, statusOf } = yield* setup
      const signed = yield* sign(BigInt(0), feesOf(PRICE, BigInt(0)))
      expect(yield* answer(signed)).toBe("Accepted")
      // the same hash is known: a success
      expect(yield* answer(signed)).toBe("Accepted")
      yield* model.expire(signed.hash)
      expect(yield* statusOf(signed.hash)).toBe("NotFound")
      expect(yield* answer(signed)).toBe("Accepted")
      expect(yield* statusOf(signed.hash)).toBe("Pending")
    }).pipe(Effect.scoped))
})
