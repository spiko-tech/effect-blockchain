import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetNetwork from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import * as TransactionHooks from "@effect-blockchain/workflow/TransactionHooks"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { readFileSync } from "node:fs"
import { hash } from "starknet"
import { transactionHash } from "../src/internal/transactionHash.ts"

const KEY = Redacted.make("0x71d7bb07b9a64f6f78ac4c816aff4da9")
const PUBLIC_KEY = "0x39d9e6ce352ad4530a0ef5d5a18fd3303c3606a7fa6ac5b620020ad681cc33b"
const CLASS_HASH = "0x05b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564"
// the address the class deploys at with this salt and this calldata, from the deployer 0
const ADDRESS = Schema.decodeSync(StarknetAddress)(
  hash.calculateContractAddressFromHash(PUBLIC_KEY, CLASS_HASH, [PUBLIC_KEY], 0)
)
const OTHER = StarknetAddress.make("0x064b48806902a367c8598f4f95c305e8c1a1acba5f082d294a43793113115691")

const payload: StarknetSubmission.StarknetDeployAccountSubmissionPayload = {
  classHash: CLASS_HASH,
  salt: PUBLIC_KEY,
  constructorCalldata: [PUBLIC_KEY]
}

const feesOf = (price: bigint, tip: bigint) => ({
  resourceBounds: {
    l1Gas: { maxAmount: BigInt(10), maxPricePerUnit: BigInt(1_000) },
    l1DataGas: { maxAmount: BigInt(200), maxPricePerUnit: BigInt(2_000) },
    l2Gas: { maxAmount: BigInt(1_000_000), maxPricePerUnit: price }
  },
  tip
})

const prepared = { ...feesOf(BigInt(3_000), BigInt(0)), overallFee: BigInt(123) }

// the hash of a transaction that is no attempt
const FOREIGN = "0x0000000000000000000000000000000000000000000000000000000000000f00"

const rpcError = (method: string, reason: JsonRpc.Reason, code?: number) =>
  new StarknetRpc.StarknetRpcError({ reason, method, endpoint: "fake", code, cause: new Error("fake") })

const refusal = (reason: StarknetRelayer.StarknetBroadcastReason, code?: number) =>
  new StarknetRelayer.StarknetBroadcastError({
    reason,
    cause: rpcError("starknet_addDeployAccountTransaction", new JsonRpc.Rejected(), code)
  })

const simulation = new StarknetRelayer.StarknetSimulationError({
  reason: new StarknetRelayer.SimulationFailed({ error: "Class with hash 0x1 is not declared." }),
  cause: rpcError("starknet_estimateFee", new JsonRpc.Rejected(), 41)
})

interface BlockTransaction {
  readonly hash: string
  // the account a `DEPLOY_ACCOUNT` deploys
  readonly deployed: StarknetAddress
}

// A relayer and an rpc answering from `node`, which a test changes between two steps. `calls` lists every request
// a step sent, in order
const setup = Effect.fnUntraced(function*(address: StarknetAddress = ADDRESS) {
  const signer = yield* StarknetSigner.fromPrivateKey({ address, key: KEY })
  const node = {
    // 0 while the address has no contract
    nonce: BigInt(0),
    confirmed: { nonce: BigInt(0), block: BigInt(100) },
    statuses: new Map<string, StarknetRelayer.StarknetTransactionStatus>(),
    // the nonce of the address at a block: "undeployed" before its contract
    nonceAt: (_block: bigint): bigint | "undeployed" => "undeployed",
    blocks: new Map<bigint, ReadonlyArray<BlockTransaction>>(),
    estimateError: undefined as StarknetRelayer.StarknetSimulationError | undefined,
    broadcastError: undefined as StarknetRelayer.StarknetBroadcastError | StarknetRpc.StarknetRpcError | undefined
  }
  const calls: Array<string> = []
  const relayer = StarknetRelayer.StarknetRelayer.of({
    sign: () => Effect.die("unused"),
    signDeployAccount: (options) =>
      Effect.sync(() => {
        calls.push("signDeployAccount")
        const unsigned = {
          type: "DEPLOY_ACCOUNT" as const,
          chainId: "SN_MAIN",
          classHash: options.classHash,
          contractAddressSalt: options.salt,
          constructorCalldata: options.constructorCalldata,
          nonce: BigInt(0),
          ...(options.fees ?? feesOf(BigInt(1), BigInt(0)))
        }
        return { hash: transactionHash(unsigned), nonce: unsigned.nonce, signed: { ...unsigned, signature: ["0x1"] } }
      }),
    estimateFees: () => Effect.die("unused"),
    estimateDeployAccountFees: (options) =>
      Effect.suspend(() => {
        calls.push(`estimateDeployAccountFees ${options.classHash} ${options.salt} ${options.constructorCalldata}`)
        return node.estimateError === undefined ? Effect.succeed(prepared) : Effect.fail(node.estimateError)
      }),
    fetchNonce: ({ address }) =>
      Effect.sync(() => {
        calls.push(`fetchNonce ${address}`)
        return node.nonce
      }),
    fetchConfirmedNonce: ({ address }) =>
      Effect.sync(() => {
        calls.push(`fetchConfirmedNonce ${address}`)
        return node.confirmed
      }),
    broadcast: ({ signed }) =>
      Effect.suspend(() => {
        calls.push(`broadcast ${signed.type}`)
        return node.broadcastError === undefined
          ? Effect.succeed(transactionHash(signed))
          : Effect.fail(node.broadcastError)
      }),
    fetchTransactionStatus: ({ hash }) =>
      Effect.sync(() => {
        calls.push("fetchTransactionStatus")
        return node.statuses.get(hash) ?? { _tag: "NotFound" }
      }),
    awaitConfirmation: () => Effect.die("unused")
  })
  // a node answers `BLOCK_NOT_FOUND` for a block it does not have, and `CONTRACT_NOT_FOUND` before the account
  const request = (
    method: JsonRpc.Method<unknown, unknown>,
    params: { readonly block_id: { readonly block_number: bigint } }
  ) =>
    Effect.suspend((): Effect.Effect<unknown, StarknetRpc.StarknetRpcError> => {
      const number = params.block_id.block_number
      calls.push(`${method.name} at ${number}`)
      if (method.name === "starknet_getNonce") {
        const nonce = node.nonceAt(number)
        return nonce === "undeployed"
          ? Effect.fail(rpcError(method.name, new JsonRpc.Rejected(), 20))
          : Effect.succeed(nonce)
      }
      const transactions = node.blocks.get(number)
      if (transactions === undefined) return Effect.fail(rpcError(method.name, new JsonRpc.Rejected(), 24))
      // a `DEPLOY_ACCOUNT` has no `sender_address`: its receipt names the account as `contract_address`
      return Effect.succeed({
        block_number: number,
        transactions: transactions.map(({ deployed, hash }) => ({
          transaction: { type: "DEPLOY_ACCOUNT", nonce: BigInt(0) },
          receipt: { transaction_hash: hash, contract_address: deployed, execution_status: "SUCCEEDED" }
        }))
      })
    })
  const layer = Layer.merge(
    Layer.succeed(StarknetRelayer.StarknetRelayer, relayer),
    // the steps use no other member
    Layer.succeed(
      StarknetRpc.StarknetRpc,
      { network: StarknetNetwork.make("Starknet"), request } as unknown as StarknetRpc.StarknetRpc["Service"]
    )
  )
  const submission = StarknetSubmission.makeDeployAccount({ network: "Starknet", signer })
  // signs the first attempt and forgets its requests
  const first = Effect.gen(function*() {
    const attempt = yield* submission.sign({ payload, prepared, sequence: BigInt(0), previous: [] })
    calls.length = 0
    return attempt
  })
  // the deployment landed in block 100, which is confirmed
  const land = (hash: string) => {
    node.nonce = BigInt(1)
    node.confirmed = { nonce: BigInt(1), block: BigInt(100) }
    node.nonceAt = (block) => block >= BigInt(100) ? BigInt(1) : "undeployed"
    node.blocks.set(BigInt(100), [{ hash, deployed: ADDRESS }])
  }
  return { node, calls, signer, layer, submission, first, land }
})

const scenario = <A, E>(
  name: string,
  body: (
    h: Effect.Success<ReturnType<typeof setup>>
  ) => Effect.Effect<A, E, StarknetRelayer.StarknetRelayer | StarknetRpc.StarknetRpc>
) => it.effect(name, () => Effect.flatMap(setup(), (h) => body(h).pipe(Effect.provide(h.layer))))

const reasonOf = (error: unknown) =>
  error instanceof StarknetSubmission.StarknetDeployAccountError ? error.reason : undefined

describe("StarknetSubmission.makeDeployAccount", () => {
  describe("lane", () => {
    scenario(
      "is the lane of the account the payload deploys, with its pre-confirmed nonce as floor",
      (h) =>
        Effect.gen(function*() {
          const lane = h.submission.lane(payload)
          expect(lane).toMatchObject({ _tag: "Counter", key: `starknet:SN_MAIN:${ADDRESS}` })
          expect(lane._tag === "Counter" ? yield* lane.floor : undefined).toBe(BigInt(0))
          expect(h.calls).toStrictEqual([`fetchNonce ${ADDRESS}`])
          // the lane `make` answers for the transactions of the same account: one sequencer orders both
          const invokes = StarknetSubmission.make({ network: "Starknet", signer: h.signer })
          expect(invokes.lane({ calls: [{ contractAddress: OTHER, entrypoint: "ping", calldata: [] }] })).toMatchObject(
            { _tag: "Counter", key: `starknet:SN_MAIN:${ADDRESS}` }
          )
        })
    )

    scenario("is the lane of the signer for a payload that gives no address", (h) =>
      Effect.sync(() => {
        expect(h.submission.lane({ ...payload, classHash: "not a felt" })).toMatchObject({
          _tag: "Counter",
          key: `starknet:SN_MAIN:${ADDRESS}`
        })
      }))
  })

  describe("prepare", () => {
    scenario(
      "answers the fees of estimateDeployAccountFees for an address without a contract",
      (h) =>
        Effect.gen(function*() {
          expect(yield* h.submission.prepare(payload)).toStrictEqual(prepared)
          expect(h.calls).toStrictEqual([
            `fetchNonce ${ADDRESS}`,
            `estimateDeployAccountFees ${CLASS_HASH} ${PUBLIC_KEY} ${PUBLIC_KEY}`
          ])
        })
    )

    it.effect("fails with AddressMismatch when the payload deploys at another address than the signer's", () =>
      Effect.gen(function*() {
        const h = yield* setup(OTHER)
        const error = yield* Effect.flip(h.submission.prepare(payload).pipe(Effect.provide(h.layer)))
        expect(reasonOf(error)).toStrictEqual(
          new StarknetSubmission.AddressMismatch({ signer: OTHER, deployed: ADDRESS })
        )
        expect(StarknetSubmission.isFinal(error, "prepare")).toBe(true)
        // no request is sent
        expect(h.calls).toStrictEqual([])
      }))

    scenario("fails with AddressMismatch for a payload that gives no address", (h) =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(h.submission.prepare({ ...payload, salt: "not a felt" }))
        expect(reasonOf(error)).toStrictEqual(
          new StarknetSubmission.AddressMismatch({ signer: ADDRESS, deployed: undefined })
        )
        expect(h.calls).toStrictEqual([])
      }))

    scenario(
      "fails with AccountAlreadyDeployed when the nonce of the address is above 0",
      (h) =>
        Effect.gen(function*() {
          h.node.nonce = BigInt(3)
          const error = yield* Effect.flip(h.submission.prepare(payload))
          expect(reasonOf(error)).toStrictEqual(
            new StarknetSubmission.AccountAlreadyDeployed({ address: ADDRESS, nonce: BigInt(3) })
          )
          expect(StarknetSubmission.isFinal(error, "prepare")).toBe(true)
          // nothing is estimated
          expect(h.calls).toStrictEqual([`fetchNonce ${ADDRESS}`])
        })
    )

    scenario("fails with the simulation error of a deployment the node cannot estimate", (h) =>
      Effect.gen(function*() {
        h.node.estimateError = simulation
        const error = yield* Effect.flip(h.submission.prepare(payload))
        expect(error).toBe(simulation)
        expect(StarknetSubmission.isFinal(error, "prepare")).toBe(true)
      }))
  })

  describe("sign", () => {
    scenario(
      "signs the DEPLOY_ACCOUNT of the payload at the nonce 0, with the prepared fees",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.submission.sign({ payload, prepared, sequence: BigInt(0), previous: [] })
          expect(attempt).toStrictEqual({
            hash: attempt.hash,
            nonce: BigInt(0),
            signed: {
              type: "DEPLOY_ACCOUNT",
              chainId: "SN_MAIN",
              classHash: CLASS_HASH,
              contractAddressSalt: PUBLIC_KEY,
              constructorCalldata: [PUBLIC_KEY],
              nonce: BigInt(0),
              ...feesOf(BigInt(3_000), BigInt(0)),
              signature: ["0x1"]
            }
          })
          // the estimate of `prepare` is not asked again
          expect(h.calls).toStrictEqual(["signDeployAccount"])
        })
    )

    scenario("signs the same hash again from the same payload and prepared fees", (h) =>
      Effect.gen(function*() {
        const options = { payload, prepared, sequence: BigInt(0), previous: [] }
        const one = yield* h.submission.sign(options)
        const two = yield* h.submission.sign(options)
        expect(two).toStrictEqual(one)
      }))

    scenario("fails with SequenceNotZero for a sequence above 0, and signs nothing", (h) =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(
          h.submission.sign({ payload, prepared, sequence: BigInt(1), previous: [] })
        )
        expect(reasonOf(error)).toStrictEqual(new StarknetSubmission.SequenceNotZero({ sequence: BigInt(1) }))
        expect(StarknetSubmission.isFinal(error, "sign")).toBe(true)
        expect(h.calls).toStrictEqual([])
      }))
  })

  describe("sign with the relayer of the package", () => {
    // `StarknetRelayer.layer` over an rpc that fails every request: `sign` with fees sends none
    const real = StarknetRelayer.layer().pipe(
      Layer.provideMerge(
        Layer.succeed(
          StarknetRpc.StarknetRpc,
          new Proxy({ network: StarknetNetwork.make("Starknet") }, {
            get: (target, property) =>
              property in target
                ? target[property as keyof typeof target]
                : () => Effect.die(new Error(`unexpected request: ${String(property)}`))
          }) as unknown as StarknetRpc.StarknetRpc["Service"]
        )
      )
    )

    it.effect("gives one hash and one signature for one input, and another hash for other fees", () =>
      Effect.gen(function*() {
        const signer = yield* StarknetSigner.fromPrivateKey({ address: ADDRESS, key: KEY })
        const submission = StarknetSubmission.makeDeployAccount({ network: "Starknet", signer })
        const options = { payload, prepared, sequence: BigInt(0), previous: [] }
        const one = yield* submission.sign(options)
        const two = yield* submission.sign(options)
        expect(two).toStrictEqual(one)
        expect(one.hash).toBe(transactionHash(one.signed))
        const dearer = yield* submission.sign({ ...options, prepared: { ...prepared, tip: BigInt(1) } })
        expect(dearer.hash).not.toBe(one.hash)
      }).pipe(Effect.provide(real)))
  })

  describe("broadcast", () => {
    scenario("sends the signed DEPLOY_ACCOUNT", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        yield* h.submission.broadcast(attempt)
        expect(h.calls).toStrictEqual(["broadcast DEPLOY_ACCOUNT"])
      }))

    scenario("fails with the refusal of the node", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        h.node.broadcastError = refusal(new StarknetRelayer.InsufficientFunds(), 54)
        const error = yield* Effect.flip(h.submission.broadcast(attempt))
        expect(error).toBe(h.node.broadcastError)
        expect(StarknetSubmission.isFinal(error, "broadcast")).toBe(false)
      }))
  })

  describe("observe", () => {
    scenario(
      "is NotFound while the address has no contract and no node knows the attempt",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(0) })).toStrictEqual({
            _tag: "NotFound"
          })
          expect(h.calls).toStrictEqual(["fetchTransactionStatus", `fetchConfirmedNonce ${ADDRESS}`])
        })
    )

    scenario("is Pending while the node holds the attempt", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        h.node.statuses.set(attempt.hash, { _tag: "Pending" })
        expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(0) })).toStrictEqual({
          _tag: "Pending"
        })
      }))

    scenario("is Confirmed with the status of the attempt", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        h.node.statuses.set(attempt.hash, { _tag: "Confirmed", block: BigInt(100) })
        expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(0) })).toStrictEqual({
          _tag: "Confirmed",
          hash: attempt.hash,
          block: BigInt(100)
        })
      }))

    scenario(
      "is Confirmed from the block of the deployment when the node does not answer for the attempt",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.land(attempt.hash)
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(0) })).toStrictEqual({
            _tag: "Confirmed",
            hash: attempt.hash,
            block: BigInt(100)
          })
        })
    )

    scenario(
      "is SequenceTaken, with the hash of the deployment, when another DEPLOY_ACCOUNT deployed it",
      (h) =>
        Effect.gen(function*() {
          const attempt = yield* h.first
          h.land(FOREIGN)
          expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(0) })).toStrictEqual({
            _tag: "SequenceTaken",
            block: BigInt(100),
            usedBy: FOREIGN
          })
          expect(h.calls).toContain("starknet_getBlockWithReceipts at 100")
        })
    )

    scenario("leaves aside the DEPLOY_ACCOUNT of another address in the same block", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        h.land(attempt.hash)
        h.node.blocks.set(BigInt(100), [{ hash: FOREIGN, deployed: OTHER }, { hash: attempt.hash, deployed: ADDRESS }])
        expect(yield* h.submission.observe({ payload, attempts: [attempt], sequence: BigInt(0) })).toStrictEqual({
          _tag: "Confirmed",
          hash: attempt.hash,
          block: BigInt(100)
        })
      }))
  })

  describe("replace", () => {
    scenario("signs the same deployment at the nonce 0 with fees the mempool takes", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        const policy = yield* Submission.makePolicy({ feeMultiplier: 1.5 })
        const replacement = yield* h.submission.replace({ attempts: [attempt], payload, prepared, policy })
        expect(replacement.nonce).toBe(BigInt(0))
        expect(replacement.hash).not.toBe(attempt.hash)
        expect(replacement.signed).toStrictEqual({
          ...attempt.signed,
          resourceBounds: {
            ...attempt.signed.resourceBounds,
            l2Gas: { maxAmount: BigInt(1_000_000), maxPricePerUnit: BigInt(4_500) }
          },
          // a tip of 0 is raised to 1 FRI: 10% above 0 is 0
          tip: BigInt(1)
        })
        expect(h.calls).toStrictEqual(["signDeployAccount"])
      }))

    scenario("fails with FeeCapReached above the cap of the policy, and signs nothing", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        const policy = yield* Submission.makePolicy({ feeCap: BigInt(3_100) })
        const error = yield* Effect.flip(h.submission.replace({ attempts: [attempt], payload, prepared, policy }))
        expect(error).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "FeeCapReached" } })
        expect(h.calls).toStrictEqual([])
      }))
  })

  describe("fill", () => {
    scenario(
      "is absent: only the DEPLOY_ACCOUNT of an address uses its nonce 0",
      (h) => Effect.sync(() => expect("fill" in h.submission).toBe(false))
    )
  })

  describe("isFinal", () => {
    const deployment = (reason: StarknetSubmission.StarknetDeployAccountError["reason"]) =>
      new StarknetSubmission.StarknetDeployAccountError({ reason })
    const errors: ReadonlyArray<readonly [string, StarknetSubmission.StarknetDeployAccountSubmissionError]> = [
      ["simulation", simulation],
      ["unavailable", rpcError("starknet_estimateFee", new JsonRpc.Unavailable({}))],
      ["contract not found", rpcError("starknet_getNonce", new JsonRpc.Rejected(), 20)],
      ["class not declared", rpcError("starknet_addDeployAccountTransaction", new JsonRpc.Rejected(), 28)],
      ["signer", new StarknetSigner.StarknetSignerError({ cause: new Error("custody is down") })],
      ["InvalidNonce", refusal(new StarknetRelayer.InvalidNonce(), 52)],
      ["InsufficientFunds", refusal(new StarknetRelayer.InsufficientFunds(), 54)],
      ["InsufficientResources", refusal(new StarknetRelayer.InsufficientResources(), 53)],
      ["ValidationFailure", refusal(new StarknetRelayer.ValidationFailure(), 55)],
      ["ReplacementUnderpriced", refusal(new StarknetRelayer.ReplacementUnderpriced(), 64)],
      ["AddressMismatch", deployment(new StarknetSubmission.AddressMismatch({ signer: OTHER, deployed: ADDRESS }))],
      [
        "AccountAlreadyDeployed",
        deployment(new StarknetSubmission.AccountAlreadyDeployed({ address: ADDRESS, nonce: BigInt(1) }))
      ],
      ["SequenceNotZero", deployment(new StarknetSubmission.SequenceNotZero({ sequence: BigInt(1) }))]
    ]
    const steps = ["prepare", "sequence", "sign", "broadcast", "observe"] as const
    const finalOf = (read: (error: StarknetSubmission.StarknetDeployAccountSubmissionError) => typeof error) =>
      errors.flatMap(([name, error]) => {
        const final = steps.filter((step) => StarknetSubmission.isFinal(read(error), step))
        return final.length === 0 ? [] : [`${name} at ${final.length === steps.length ? "any step" : final.join(", ")}`]
      })
    const expected = [
      "simulation at prepare",
      "class not declared at broadcast",
      "ValidationFailure at broadcast",
      "AddressMismatch at any step",
      "AccountAlreadyDeployed at any step",
      "SequenceNotZero at any step"
    ]

    it("accepts what no retry changes, and leaves a balance, a nonce and an outage to a later try", () => {
      expect(finalOf((error) => error)).toStrictEqual(expected)
    })

    it("answers the same for an error read back from storage", () => {
      const codec = Schema.toCodecJson(StarknetSubmission.StarknetDeployAccountSubmissionError)
      expect(
        finalOf((error) => Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(error)))))
      ).toStrictEqual(expected)
    })
  })

  describe("schemas", () => {
    const roundTrip = <A>(schema: Schema.Codec<A, unknown>, value: A): A => {
      const codec = Schema.toCodecJson(schema)
      return Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(value))))
    }

    scenario("every value a caller stores survives a JSON round trip", (h) =>
      Effect.gen(function*() {
        const { schemas } = h.submission
        const attempt = yield* h.first
        expect(roundTrip(schemas.payload, payload)).toStrictEqual(payload)
        expect(roundTrip(schemas.prepared, prepared)).toStrictEqual(prepared)
        expect(roundTrip(schemas.attempt, attempt)).toStrictEqual(attempt)
        expect(roundTrip(schemas.hash, attempt.hash)).toBe(attempt.hash)
        expect(roundTrip(schemas.observation, { _tag: "SequenceTaken", block: BigInt(100), usedBy: attempt.hash }))
          .toStrictEqual({ _tag: "SequenceTaken", block: BigInt(100), usedBy: attempt.hash })
        const error = new StarknetSubmission.StarknetDeployAccountError({
          reason: new StarknetSubmission.AddressMismatch({ signer: ADDRESS, deployed: undefined })
        })
        expect(roundTrip(schemas.error, error)).toStrictEqual(error)
      }))

    scenario("an attempt of the deployment is no attempt of `make`, and the reverse", (h) =>
      Effect.gen(function*() {
        const attempt = yield* h.first
        const invokes = StarknetSubmission.make({ network: "Starknet", signer: h.signer })
        const stored = Schema.encodeSync(Schema.toCodecJson(h.submission.schemas.attempt))(attempt)
        expect(() => Schema.decodeUnknownSync(Schema.toCodecJson(invokes.schemas.attempt))(stored)).toThrow()
      }))
  })

  // What `StarknetSubmission.make` of starknet 0.13.0 stores through `TransactionWorkflow` of workflow 0.2.0, written
  // by that version: `fixtures/journal/starknet-0.13.0.json`. This version reads each value and writes it back
  // unchanged
  describe("the journal of starknet 0.13.0", () => {
    const stored = JSON.parse(
      readFileSync(new URL("./fixtures/journal/starknet-0.13.0.json", import.meta.url), "utf8")
    ) as Record<"payload" | "prepared" | "attempt" | "hash" | "reason", unknown> & {
      readonly observations: ReadonlyArray<unknown>
      readonly errors: ReadonlyArray<unknown>
      readonly outcomes: ReadonlyArray<unknown>
    }
    const same = <A>(schema: Schema.Codec<A, unknown>, value: unknown) => {
      const codec = Schema.toCodecJson(schema)
      expect(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(Schema.decodeUnknownSync(codec)(value)))))
        .toStrictEqual(value)
    }

    scenario("is read and written back unchanged by the schemas of `make`", (h) =>
      Effect.sync(() => {
        const { schemas } = StarknetSubmission.make({ network: "Starknet", signer: h.signer })
        same(schemas.payload, stored.payload)
        same(schemas.prepared, stored.prepared)
        same(schemas.attempt, stored.attempt)
        same(schemas.hash, stored.hash)
        same(schemas.reason, stored.reason)
        expect(stored.observations).toHaveLength(6)
        for (const observation of stored.observations) same(schemas.observation, observation)
        expect(stored.errors).toHaveLength(5)
        for (const error of stored.errors) same(schemas.error, error)
        expect(stored.outcomes).toHaveLength(2)
        for (const outcome of stored.outcomes) same(TransactionWorkflow.Outcome(schemas), outcome)
      }))

    scenario("keeps the classification of its errors, which the wider `isFinal` reads", (h) =>
      Effect.sync(() => {
        const { schemas } = StarknetSubmission.make({ network: "Starknet", signer: h.signer })
        const codec = Schema.toCodecJson(schemas.error)
        const [rpc, validation, nonce, simulated, signer] = stored.errors.map((error) =>
          Schema.decodeUnknownSync(codec)(error)
        )
        expect(StarknetSubmission.isFinal(rpc!, "broadcast")).toBe(false)
        expect(StarknetSubmission.isFinal(validation!, "broadcast")).toBe(true)
        expect(StarknetSubmission.isFinal(nonce!, "broadcast")).toBe(false)
        expect(StarknetSubmission.isFinal(simulated!, "prepare")).toBe(true)
        expect(StarknetSubmission.isFinal(signer!, "sign")).toBe(false)
      }))
  })

  describe("under TransactionWorkflow", () => {
    // the real workflow on the memory engine and the real clock, over the fake relayer
    const run = Effect.fnUntraced(function*(
      h: Effect.Success<ReturnType<typeof setup>>,
      policy: Submission.PolicyOptions,
      onEvent: (event: TransactionHooks.TransactionEvent) => void,
      // an execution that allocated before this one on the same lane
      before?: bigint
    ) {
      const transactions = TransactionWorkflow.make({
        name: "StarknetDeploymentsMocked",
        submission: h.submission,
        policy: yield* Submission.makePolicy(policy),
        pollInterval: "10 millis",
        retry: Schedule.spaced("10 millis"),
        isFinal: StarknetSubmission.isFinal
      })
      const events: Array<TransactionHooks.TransactionEvent> = []
      const hooks = TransactionHooks.layer((event) =>
        Effect.sync(() => {
          events.push(event)
          onEvent(event)
        })
      )
      const outcome = yield* Effect.gen(function*() {
        if (before !== undefined) {
          const sequencer = yield* Sequencer.Sequencer
          const lane = h.submission.lane(payload)
          if (lane._tag === "Counter") {
            yield* sequencer.allocate({ lane: { ...lane, floor: Effect.succeed(before) }, key: "another execution" })
          }
        }
        return yield* transactions.workflow.execute({ key: "deployment-1", payload })
      }).pipe(
        Effect.provide(
          transactions.layer.pipe(
            Layer.provideMerge(WorkflowEngine.layerMemory),
            Layer.provideMerge(Sequencer.layerMemory),
            Layer.provide([hooks, h.layer])
          )
        )
      )
      return { outcome, tags: events.map((event) => event._tag) }
    })

    it.live("confirms the deployment that lands at the nonce 0", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        const { outcome, tags } = yield* run(h, {}, (event) => {
          if (event._tag === "Broadcast") h.land(event.hash as string)
        })
        expect(tags).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(outcome).toMatchObject({ _tag: "Confirmed", block: BigInt(100), attempts: [{ nonce: BigInt(0) }] })
      }))

    it.live("rejects the deployment of an account that is deployed, and takes no sequence", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        h.node.nonce = BigInt(1)
        const { outcome, tags } = yield* run(h, {}, () => {})
        expect(tags).toStrictEqual(["Rejected"])
        expect(outcome).toMatchObject({
          _tag: "Rejected",
          error: { _tag: "StarknetDeployAccountError", reason: { _tag: "AccountAlreadyDeployed", nonce: BigInt(1) } }
        })
        expect(h.calls).toStrictEqual([`fetchNonce ${ADDRESS}`])
      }))

    it.live("ends with SequenceTaken and the hash of the deployment another process sent after the signature", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        h.node.broadcastError = refusal(new StarknetRelayer.InvalidNonce(), 52)
        const { outcome, tags } = yield* run(h, { rebroadcastAfter: "1 minute" }, (event) => {
          if (event._tag === "Signed") h.land(FOREIGN)
        })
        expect(tags).toStrictEqual(["Prepared", "Signed", "SequenceTaken"])
        expect(outcome).toMatchObject({
          _tag: "SequenceTaken",
          block: BigInt(100),
          usedBy: FOREIGN,
          attempts: [{ nonce: BigInt(0) }]
        })
      }))

    it.live("sends the deployment again once the address holds its fee", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        h.node.broadcastError = refusal(new StarknetRelayer.InsufficientFunds(), 54)
        let refused = 0
        const { outcome, tags } = yield* run(h, { rebroadcastAfter: "100 millis" }, (event) => {
          if (event._tag === "Signed") {
            // funded after the first broadcast and its two retries
            const watch = setInterval(() => {
              refused = h.calls.filter((call) => call === "broadcast DEPLOY_ACCOUNT").length
              if (refused < 3) return
              clearInterval(watch)
              h.node.broadcastError = undefined
            }, 5)
          }
          if (event._tag === "Broadcast") h.land(event.hash as string)
        })
        expect(refused).toBeGreaterThanOrEqual(3)
        expect(tags).toStrictEqual(["Prepared", "Signed", "Broadcast", "Confirmed"])
        expect(outcome).toMatchObject({ _tag: "Confirmed", attempts: [{ nonce: BigInt(0) }] })
        expect(outcome._tag === "Confirmed" ? outcome.attempts : []).toHaveLength(1)
      }))

    it.live("abandons a deployment whose class is not declared, and gives its sequence back", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        h.node.broadcastError = rpcError("starknet_addDeployAccountTransaction", new JsonRpc.Rejected(), 28)
        const { outcome, tags } = yield* run(h, {}, () => {})
        expect(tags).toStrictEqual(["Prepared", "Signed", "Abandoned"])
        expect(outcome).toMatchObject({
          _tag: "Abandoned",
          cause: { _tag: "StepFailed", step: "broadcast", error: { _tag: "StarknetRpcError", code: 28 } },
          sequence: "Released"
        })
        // a final error is not retried
        expect(h.calls.filter((call) => call === "broadcast DEPLOY_ACCOUNT")).toHaveLength(1)
      }))

    it.live("abandons a deployment whose lane already gave the nonce 0 to another execution", () =>
      Effect.gen(function*() {
        const h = yield* setup()
        const { outcome, tags } = yield* run(h, {}, () => {}, BigInt(0))
        expect(tags).toStrictEqual(["Prepared", "Abandoned"])
        expect(outcome).toMatchObject({
          _tag: "Abandoned",
          cause: {
            _tag: "StepFailed",
            step: "sign",
            error: { _tag: "StarknetDeployAccountError", reason: { _tag: "SequenceNotZero", sequence: BigInt(1) } }
          },
          sequence: "Released"
        })
        expect(h.calls).not.toContain("signDeployAccount")
      }))
  })
})
