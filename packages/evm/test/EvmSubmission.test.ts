import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Submission from "@effect-blockchain/core/Submission"
import { createdAddress, EvmAddress, NULL_ADDRESS } from "@effect-blockchain/evm/EvmAddress"
import { EvmBlockWithTransactions } from "@effect-blockchain/evm/EvmBlock"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSigner from "@effect-blockchain/evm/EvmSigner"
import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
import { EvmTransaction, EvmTransactionReceipt } from "@effect-blockchain/evm/EvmTransaction"
import { EvmTransactionHash } from "@effect-blockchain/evm/EvmTransactionHash"
import * as TransactionWorkflow from "@effect-blockchain/workflow/TransactionWorkflow"
import { describe, expect, it } from "@effect/vitest"
import type * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { readFileSync } from "node:fs"

const ADDRESS = Schema.decodeSync(EvmAddress)("0x" + "11".repeat(20))
const TO = Schema.decodeSync(EvmAddress)("0x" + "22".repeat(20))
const DATA = EvmHexData.make("0xa9059cbb")

// the relayer is a fake: the signer only gives its address
const signer: EvmSigner.EvmSigner = { address: ADDRESS, signTransaction: () => Effect.die("unused") }

const submission = EvmSubmission.make({ signer, network: "Ethereum" })
// called through a constant: oxlint reads `.fill(object)` as `Array.prototype.fill`
const fill = submission.fill

const payload: EvmSubmission.EvmPayload = { to: TO, data: DATA, value: BigInt(7) }

// init code that deploys the 6 bytes of `CODE`, which follow its first 12 bytes
const CODE = EvmHexData.make("0x60006000a000")
const INIT_CODE = EvmHexData.make(`0x6006600c60003960066000f3${CODE.slice(2)}`)
const creation: EvmSubmission.EvmPayload = { data: INIT_CODE, value: BigInt(7) }
// what the account deploys at the nonce of the attempts
const CREATED = createdAddress({ sender: ADDRESS, nonce: BigInt(5) })

const gwei = (value: number) => BigInt(value) * BigInt(1_000_000_000)

const fees = (maxFeePerGas: bigint, maxPriorityFeePerGas: bigint): EvmRelayer.EvmFees => ({
  maxFeePerGas,
  maxPriorityFeePerGas
})

const prepared: EvmSubmission.EvmPrepared = { gas: BigInt(60_000), fees: fees(gwei(20), gwei(2)) }

const hashOf = (index: number) => EvmTransactionHash.make("0x" + index.toString(16).padStart(2, "0").repeat(32))

const attempt = (index: number, feesOf: EvmRelayer.EvmFees = prepared.fees): EvmSubmission.EvmAttempt => ({
  hash: hashOf(index),
  signed: EvmHexData.make("0x02" + index.toString(16).padStart(2, "0")),
  nonce: BigInt(5),
  gas: prepared.gas,
  fees: feesOf
})

const rpcError = (reason: JsonRpc.Reason, message = "boom") =>
  new EvmRpc.EvmRpcError({ reason, method: "eth_call", endpoint: "a", code: -32000, cause: new Error(message) })

const simulationError = new EvmRelayer.EvmSimulationError({
  reason: new EvmRelayer.SimulationFailed({ error: "execution reverted" }),
  cause: rpcError(new JsonRpc.Rejected(), "execution reverted")
})

const broadcastError = (reason: EvmRelayer.EvmBroadcastReason) =>
  new EvmRelayer.EvmBroadcastError({ reason, cause: rpcError(new JsonRpc.Rejected(), reason._tag) })

const receipt = (hash: EvmTransactionHash, block: number, status = "0x1") =>
  Schema.decodeUnknownSync(EvmTransactionReceipt)({
    transactionHash: hash,
    transactionIndex: "0x0",
    blockNumber: `0x${block.toString(16)}`,
    blockHash: "0x" + "ab".repeat(32),
    from: ADDRESS,
    to: TO,
    status,
    gasUsed: "0x5208",
    effectiveGasPrice: "0x1",
    logs: []
  })

type Relayer = EvmRelayer.EvmRelayer["Service"]

interface BlockTransaction {
  readonly hash: EvmTransactionHash
  readonly from: EvmAddress
  readonly nonce: bigint
}

// a transaction of the account at the nonce of the attempts
const used = (hash: EvmTransactionHash, from = ADDRESS, nonce = BigInt(5)): BlockTransaction => ({ hash, from, nonce })

interface Node {
  // what `estimateFees` answers
  readonly estimate?: Effect.Effect<
    Effect.Success<ReturnType<Relayer["estimateFees"]>>,
    EvmSubmission.EvmSubmissionError
  >
  readonly pendingNonce?: bigint
  readonly confirmed?: { readonly nonce: bigint; readonly block: bigint }
  readonly statuses?: Record<string, EvmRelayer.EvmTransactionStatus>
  // the nonce of the account at a block, when an endpoint has the state of that block
  readonly nonceAt?: (block: bigint) => bigint | undefined
  // the transactions of the blocks an endpoint answers
  readonly blocks?: Record<number, ReadonlyArray<BlockTransaction>>
  readonly receipts?: Record<string, EvmTransactionReceipt>
  readonly broadcast?: Effect.Effect<EvmTransactionHash, EvmRelayer.EvmBroadcastError | EvmRpc.EvmRpcError>
  readonly network?: EvmNetwork.EvmNetworkName
  // what `eth_call` answers for a creation: the code it deploys
  readonly code?: Effect.Effect<EvmHexData, EvmRpc.EvmRpcError>
}

// a fake relayer and rpc answering from `node`, recording each call by member name in order
const setup = (node: Node = {}) => {
  const calls: Array<readonly [name: string, options: unknown]> = []
  const record = <A>(name: string, options: unknown, answer: A) =>
    Effect.sync(() => {
      calls.push([name, options])
      return answer
    })
  const relayer = EvmRelayer.EvmRelayer.of({
    sign: (options) =>
      record("sign", options, {
        hash: hashOf(calls.length + 100),
        signed: EvmHexData.make("0x02ab"),
        nonce: options.nonce ?? node.pendingNonce ?? BigInt(0)
      }),
    estimateFees: (options) =>
      Effect.andThen(
        record("estimateFees", options, undefined),
        (node.estimate ?? Effect.succeed({ gas: prepared.gas, fees: prepared.fees })) as ReturnType<
          Relayer["estimateFees"]
        >
      ),
    fetchNonce: (options) => record("fetchNonce", options, node.pendingNonce ?? BigInt(0)),
    fetchConfirmedNonce: (options) =>
      record("fetchConfirmedNonce", options, node.confirmed ?? { nonce: BigInt(5), block: BigInt(100) }),
    broadcast: (options) =>
      Effect.andThen(record("broadcast", options, undefined), node.broadcast ?? Effect.succeed(hashOf(1))),
    fetchTransactionStatus: (options) =>
      record("fetchTransactionStatus", options, node.statuses?.[options.hash] ?? { _tag: "NotFound" as const }),
    awaitConfirmation: () => Effect.die("unused")
  })
  // the submission only reads `network`, `call`, `request` and `getTransactionReceipt`
  const rpc = {
    network: EvmNetwork.make(node.network ?? "Ethereum"),
    call: (options: unknown) => Effect.andThen(record("call", options, undefined), node.code ?? Effect.succeed(CODE)),
    request: (method: JsonRpc.Method<unknown, unknown>, params: readonly [unknown, unknown]) =>
      Effect.flatMap(
        record(`request:${method.name}`, params, undefined),
        (): Effect.Effect<unknown, EvmRpc.EvmRpcError> => {
          if (method.name === "eth_getTransactionCount") {
            const nonce = node.nonceAt?.(params[1] as bigint)
            return nonce === undefined
              ? Effect.fail(rpcError(new JsonRpc.Rejected(), "header not found"))
              : Effect.succeed(nonce)
          }
          const transactions = node.blocks?.[Number(params[0])]
          if (transactions === undefined) return Effect.succeed(null)
          return Effect.succeed({
            number: params[0],
            transactions: params[1] === true ? transactions : transactions.map(({ hash }) => hash)
          })
        }
      ),
    getTransactionReceipt: (options: { readonly hash: EvmTransactionHash }) =>
      record("getTransactionReceipt", options, node.receipts?.[options.hash] ?? null)
  } as unknown as EvmRpc.EvmRpc["Service"]
  const run = <A, E>(effect: Effect.Effect<A, E, EvmRelayer.EvmRelayer | EvmRpc.EvmRpc>) =>
    effect.pipe(
      Effect.provide(Layer.merge(Layer.succeed(EvmRelayer.EvmRelayer, relayer), Layer.succeed(EvmRpc.EvmRpc, rpc)))
    )
  return { calls, run, names: () => calls.map(([name]) => name) }
}

const observe = (
  node: Node,
  attempts: Arr.NonEmptyReadonlyArray<EvmSubmission.EvmAttempt>,
  last?: EvmSubmission.EvmObservation
) => {
  const { calls, names, run } = setup(node)
  return Effect.map(
    run(submission.observe({ payload, attempts, sequence: BigInt(5), last })),
    (observation) => ({ observation, calls, names: names() })
  )
}

const replace = (
  node: Node,
  attempts: Arr.NonEmptyReadonlyArray<EvmSubmission.EvmAttempt>,
  policyOptions: Submission.PolicyOptions = {}
) => {
  const { calls, run } = setup(node)
  return Effect.gen(function*() {
    const policy = yield* Submission.makePolicy(policyOptions)
    const replaced = yield* run(submission.replace({ payload, prepared, attempts, policy }))
    return { replaced, calls }
  })
}

const roundTrip = <A>(schema: Schema.Codec<A, unknown>, value: A): A => {
  const codec = Schema.toCodecJson(schema)
  return Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(value))))
}

describe("EvmSubmission", () => {
  it.effect("names a Counter lane after the chain and the signer, with the pending nonce as its floor", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ pendingNonce: BigInt(9) })
      const lane = submission.lane(payload)
      expect(lane).toMatchObject({ _tag: "Counter", key: `evm:1:${ADDRESS}` })
      expect(submission.lane({ to: ADDRESS })).toBe(lane)
      expect(EvmSubmission.make({ signer, network: "Polygon" }).lane(payload)).toMatchObject({
        key: `evm:137:${ADDRESS}`
      })
      expect(yield* run(lane.floor)).toBe(BigInt(9))
      expect(calls).toStrictEqual([["fetchNonce", { address: ADDRESS }]])
    }))

  it.effect("prepares with estimateFees for the signer's address", () =>
    Effect.gen(function*() {
      const { calls, run } = setup()
      expect(yield* run(submission.prepare(payload))).toStrictEqual(prepared)
      expect(calls).toStrictEqual([["estimateFees", { address: ADDRESS, ...payload }]])
    }))

  it.effect("fails prepare with the simulation error of a call that reverts", () =>
    Effect.gen(function*() {
      const { run } = setup({ estimate: Effect.fail(simulationError) })
      expect(yield* Effect.flip(run(submission.prepare(payload)))).toBe(simulationError)
    }))

  it.effect("prepares a creation with an estimate without `to`, then reads the code it would deploy", () =>
    Effect.gen(function*() {
      const { calls, run } = setup()
      expect(yield* run(submission.prepare(creation))).toStrictEqual(prepared)
      expect(calls).toStrictEqual([
        ["estimateFees", { address: ADDRESS, ...creation }],
        // with the gas and the fees the attempt is signed with: a node runs a call without fees at a gas price of 0
        ["call", {
          from: ADDRESS,
          data: INIT_CODE,
          value: BigInt(7),
          gas: prepared.gas,
          maxFeePerGas: prepared.fees.maxFeePerGas,
          maxPriorityFeePerGas: prepared.fees.maxPriorityFeePerGas,
          blockTag: "latest"
        }]
      ])
    }))

  it.effect("fails prepare for a creation that would deploy no code, with a final error", () =>
    Effect.gen(function*() {
      const { run } = setup({ code: Effect.succeed(EvmHexData.make("0x")) })
      const error = yield* Effect.flip(run(submission.prepare(creation)))
      expect(error).toMatchObject({ _tag: "EvmSimulationError", reason: { _tag: "NoCodeDeployed" } })
      expect(EvmSubmission.isFinal(error, "prepare")).toBe(true)
    }))

  it.effect("fails prepare for a payload without `to` and without `data`, before any request", () =>
    Effect.gen(function*() {
      for (const empty of [{}, { value: BigInt(7) }, { data: EvmHexData.make("0x"), value: BigInt(7) }]) {
        const { names, run } = setup()
        const error = yield* Effect.flip(run(submission.prepare(empty)))
        expect(error).toMatchObject({
          _tag: "EvmSimulationError",
          reason: { _tag: "MissingInitCode" },
          cause: "a transaction without `to` creates a contract, and needs its init code in `data`"
        })
        expect(EvmSubmission.isFinal(error, "prepare")).toBe(true)
        expect(names()).toStrictEqual([])
      }
    }))

  it.effect("fails prepare for a creation the node refuses to estimate, and reads no code", () =>
    Effect.gen(function*() {
      const { names, run } = setup({ estimate: Effect.fail(simulationError) })
      expect(yield* Effect.flip(run(submission.prepare(creation)))).toBe(simulationError)
      expect(names()).toStrictEqual(["estimateFees"])
    }))

  it.effect("keeps the error of the read of the code, which is not final", () =>
    Effect.gen(function*() {
      const down = rpcError(new JsonRpc.Unavailable())
      const { run } = setup({ code: Effect.fail(down) })
      const error = yield* Effect.flip(run(submission.prepare(creation)))
      expect(error).toBe(down)
      expect(EvmSubmission.isFinal(error, "prepare")).toBe(false)
    }))

  it.effect("dies at prepare when the rpc serves another network than the lane names", () =>
    Effect.gen(function*() {
      const { names, run } = setup({ network: "Polygon" })
      const exit = yield* Effect.exit(run(submission.prepare(payload)))
      expect(Exit.hasDies(exit)).toBe(true)
      expect(names()).toStrictEqual([])
    }))

  it.effect("signs at the sequence with the prepared gas and fees, and reads nothing", () =>
    Effect.gen(function*() {
      const { calls, run } = setup()
      const signed = yield* run(submission.sign({ payload, prepared, sequence: BigInt(5), previous: [] }))
      expect(calls).toStrictEqual([["sign", { signer, ...payload, nonce: BigInt(5), ...prepared }]])
      expect(signed).toStrictEqual({
        hash: hashOf(100),
        signed: "0x02ab",
        nonce: BigInt(5),
        gas: prepared.gas,
        fees: prepared.fees
      })
    }))

  it.effect("leaves the nonce to the relayer when no sequence was allocated", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ pendingNonce: BigInt(3) })
      const signed = yield* run(submission.sign({ payload, prepared, sequence: undefined, previous: [] }))
      expect(calls).toStrictEqual([["sign", { signer, ...payload, nonce: undefined, ...prepared }]])
      expect(signed.nonce).toBe(BigInt(3))
    }))

  it.effect("signs a creation without `to`, and names the address it deploys to on the attempt", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ pendingNonce: BigInt(3) })
      const signed = yield* run(submission.sign({ payload: creation, prepared, sequence: BigInt(5), previous: [] }))
      expect(calls).toStrictEqual([["sign", { signer, ...creation, nonce: BigInt(5), ...prepared }]])
      expect(signed).toStrictEqual({
        hash: hashOf(100),
        signed: "0x02ab",
        nonce: BigInt(5),
        gas: prepared.gas,
        fees: prepared.fees,
        contractAddress: CREATED
      })
      // without a sequence the address follows the nonce the relayer read
      const unsequenced = yield* run(
        submission.sign({ payload: creation, prepared, sequence: undefined, previous: [] })
      )
      expect(unsequenced.contractAddress).toBe(createdAddress({ sender: ADDRESS, nonce: BigInt(3) }))
      // a call deploys nothing: its attempt has no such key
      const call = yield* run(submission.sign({ payload, prepared, sequence: BigInt(5), previous: [] }))
      expect("contractAddress" in call).toBe(false)
    }))

  it.effect("broadcasts the signed bytes, and fails with the node's refusal", () =>
    Effect.gen(function*() {
      const sent = setup()
      expect(yield* sent.run(submission.broadcast(attempt(1)))).toBeUndefined()
      expect(sent.calls).toStrictEqual([["broadcast", { signed: attempt(1).signed }]])
      const refusal = broadcastError(new EvmRelayer.InsufficientFunds())
      const refused = setup({ broadcast: Effect.fail(refusal) })
      expect(yield* Effect.flip(refused.run(submission.broadcast(attempt(1))))).toBe(refusal)
    }))

  describe("observe", () => {
    it.effect("reads the confirmed nonce before the status of every attempt", () =>
      Effect.gen(function*() {
        const { calls, observation } = yield* observe({}, [attempt(1), attempt(2)])
        expect(observation).toStrictEqual({ _tag: "NotFound" })
        expect(calls).toStrictEqual([
          ["fetchConfirmedNonce", { address: ADDRESS }],
          ["fetchTransactionStatus", { hash: hashOf(1) }],
          ["fetchTransactionStatus", { hash: hashOf(2) }]
        ])
      }))

    it.effect("is Pending when the node knows one attempt", () =>
      Effect.gen(function*() {
        const { observation } = yield* observe({ statuses: { [hashOf(2)]: { _tag: "Pending" } } }, [
          attempt(1),
          attempt(2)
        ])
        expect(observation).toStrictEqual({ _tag: "Pending" })
      }))

    it.effect("names the attempt that is in a block, an older one included", () =>
      Effect.gen(function*() {
        const attempts = [attempt(1), attempt(2)] as const
        const included = yield* observe({
          statuses: { [hashOf(1)]: { _tag: "Included", block: BigInt(101) }, [hashOf(2)]: { _tag: "Pending" } }
        }, attempts)
        expect(included.observation).toStrictEqual({ _tag: "Included", hash: hashOf(1), block: BigInt(101) })
        const confirmed = yield* observe(
          { statuses: { [hashOf(1)]: { _tag: "Confirmed", block: BigInt(99) } } },
          attempts
        )
        expect(confirmed.observation).toStrictEqual({ _tag: "Confirmed", hash: hashOf(1), block: BigInt(99) })
        const failed = yield* observe({
          statuses: { [hashOf(2)]: { _tag: "Failed", block: BigInt(99), reason: undefined } }
        }, attempts)
        expect(failed.observation).toStrictEqual({
          _tag: "Failed",
          hash: hashOf(2),
          block: BigInt(99),
          reason: undefined
        })
      }))

    // the nonce 5 is used in block 98, and the confirmed nonce is read at block 100
    const usedAt98 = {
      confirmed: { nonce: BigInt(6), block: BigInt(100) },
      nonceAt: (block: bigint) => block >= BigInt(98) ? BigInt(6) : BigInt(5)
    }

    it.effect("is SequenceTaken, with the transaction that used the nonce, read in the block that holds it", () =>
      Effect.gen(function*() {
        const { calls, observation } = yield* observe({
          ...usedAt98,
          statuses: { [hashOf(1)]: { _tag: "Pending" } },
          blocks: { 98: [used(hashOf(8), TO), used(hashOf(9))] }
        }, [attempt(1), attempt(2)])
        expect(observation).toStrictEqual({ _tag: "SequenceTaken", block: BigInt(100), usedBy: hashOf(9) })
        // the nonce is read at the blocks 99, 97 and 98, then the block 98 with its transactions
        expect(calls.slice(3)).toStrictEqual([
          ["request:eth_getTransactionCount", [ADDRESS, BigInt(99)]],
          ["request:eth_getTransactionCount", [ADDRESS, BigInt(97)]],
          ["request:eth_getTransactionCount", [ADDRESS, BigInt(98)]],
          ["request:eth_getBlockByNumber", [BigInt(98), true]]
        ])
      }))

    it.effect("reads the nonce once when the confirmed block itself used it", () =>
      Effect.gen(function*() {
        const { names, observation } = yield* observe({
          confirmed: { nonce: BigInt(6), block: BigInt(100) },
          nonceAt: (block) => block >= BigInt(100) ? BigInt(6) : BigInt(5),
          blocks: { 100: [used(hashOf(9))] }
        }, [attempt(1)])
        expect(observation).toStrictEqual({ _tag: "SequenceTaken", block: BigInt(100), usedBy: hashOf(9) })
        expect(names.slice(2)).toStrictEqual(["request:eth_getTransactionCount", "request:eth_getBlockByNumber"])
      }))

    it.effect("prefers an attempt in a block to a confirmed nonce above its own", () =>
      Effect.gen(function*() {
        const node = { confirmed: { nonce: BigInt(6), block: BigInt(100) } }
        const confirmed = yield* observe({
          ...node,
          statuses: { [hashOf(1)]: { _tag: "Confirmed", block: BigInt(100) } }
        }, [attempt(1), attempt(2)])
        expect(confirmed.observation).toStrictEqual({ _tag: "Confirmed", hash: hashOf(1), block: BigInt(100) })
        expect(confirmed.names).not.toContain("request:eth_getTransactionCount")
        const included = yield* observe({
          ...node,
          statuses: { [hashOf(2)]: { _tag: "Included", block: BigInt(101) } }
        }, [attempt(1), attempt(2)])
        expect(included.observation).toStrictEqual({ _tag: "Included", hash: hashOf(2), block: BigInt(101) })
      }))

    it.effect("names the attempt the block holds when the statuses came from a node behind its block", () =>
      Effect.gen(function*() {
        const attempts = [attempt(1), attempt(2)] as const
        const confirmed = yield* observe({
          ...usedAt98,
          blocks: { 98: [used(hashOf(1))] },
          receipts: { [hashOf(1)]: receipt(hashOf(1), 98) }
        }, attempts)
        expect(confirmed.observation).toStrictEqual({ _tag: "Confirmed", hash: hashOf(1), block: BigInt(98) })
        const failed = yield* observe({
          ...usedAt98,
          blocks: { 98: [used(hashOf(2))] },
          receipts: { [hashOf(2)]: receipt(hashOf(2), 98, "0x0") }
        }, attempts)
        expect(failed.observation).toStrictEqual({
          _tag: "Failed",
          hash: hashOf(2),
          block: BigInt(98),
          reason: undefined
        })
      }))

    it.effect("concludes nothing for an attempt the block holds while no node answers its receipt", () =>
      Effect.gen(function*() {
        const { names, observation } = yield* observe({ ...usedAt98, blocks: { 98: [used(hashOf(1))] } }, [attempt(1)])
        expect(observation).toStrictEqual({ _tag: "NotFound" })
        expect(names[names.length - 1]).toBe("getTransactionReceipt")
      }))

    it.effect("concludes nothing when the nodes lack the state of the block that used the nonce", () =>
      Effect.gen(function*() {
        // a node that keeps the state of the last blocks only: the nonce was used before them
        const { names, observation } = yield* observe({
          confirmed: { nonce: BigInt(6), block: BigInt(1_000) },
          nonceAt: (block) => block >= BigInt(990) ? BigInt(6) : undefined,
          statuses: { [hashOf(1)]: { _tag: "Pending" } },
          blocks: { 990: [used(hashOf(8), TO)] }
        }, [attempt(1)])
        expect(observation).toStrictEqual({ _tag: "Pending" })
        // 999, 997 and 993 answer, 985 and 989 do not, then 991 and 990: the block 990 holds nothing of the account
        expect(names.filter((name) => name === "request:eth_getTransactionCount")).toHaveLength(7)
        expect(names[names.length - 1]).toBe("request:eth_getBlockByNumber")
      }))

    it.effect("concludes nothing when no node answers the block that used the nonce", () =>
      Effect.gen(function*() {
        const { observation } = yield* observe(usedAt98, [attempt(1)])
        expect(observation).toStrictEqual({ _tag: "NotFound" })
      }))

    it.effect("concludes nothing when the block holds no transaction of the account at the nonce", () =>
      Effect.gen(function*() {
        // the nonce of an account with code also moves without a transaction of the account (EIP-7702, CREATE)
        const { observation } = yield* observe({
          ...usedAt98,
          blocks: { 98: [used(hashOf(8), TO), used(hashOf(9), ADDRESS, BigInt(4))] }
        }, [attempt(1)])
        expect(observation).toStrictEqual({ _tag: "NotFound" })
      }))

    it.effect("stops after 64 reads of the nonce, and concludes nothing", () =>
      Effect.gen(function*() {
        const { names, observation } = yield* observe({
          confirmed: { nonce: BigInt(6), block: BigInt(2) ** BigInt(80) },
          nonceAt: () => BigInt(6)
        }, [attempt(1)])
        expect(observation).toStrictEqual({ _tag: "NotFound" })
        expect(names.filter((name) => name === "request:eth_getTransactionCount")).toHaveLength(64)
        expect(names).not.toContain("request:eth_getBlockByNumber")
      }))

    it.effect("is not SequenceTaken while the confirmed nonce is the nonce of the attempts", () =>
      Effect.gen(function*() {
        const { names, observation } = yield* observe({ confirmed: { nonce: BigInt(5), block: BigInt(100) } }, [
          attempt(1)
        ])
        expect(observation).toStrictEqual({ _tag: "NotFound" })
        expect(names).toStrictEqual(["fetchConfirmedNonce", "fetchTransactionStatus"])
      }))

    describe("after Included", () => {
      const last: EvmSubmission.EvmObservation = { _tag: "Included", hash: hashOf(1), block: BigInt(101) }

      it.effect("is Included again while no node answers a block at that height without the attempt", () =>
        Effect.gen(function*() {
          // a node behind the block answers no block at that height
          const behind = yield* observe({}, [attempt(1)], last)
          expect(behind.observation).toStrictEqual(last)
          expect(behind.calls[behind.calls.length - 1]).toStrictEqual([
            "request:eth_getBlockByNumber",
            [BigInt(101), false]
          ])
          // a node whose status read lags its own blocks still holds the attempt in the block
          const lagging = yield* observe({ blocks: { 101: [used(hashOf(1))] } }, [attempt(1)], last)
          expect(lagging.observation).toStrictEqual(last)
          const pending = yield* observe(
            { statuses: { [hashOf(1)]: { _tag: "Pending" } } },
            [attempt(1)],
            last
          )
          expect(pending.observation).toStrictEqual(last)
        }))

      it.effect("is what the statuses give once the block at that height no longer holds the attempt", () =>
        Effect.gen(function*() {
          const notFound = yield* observe({ blocks: { 101: [used(hashOf(8), TO)] } }, [attempt(1)], last)
          expect(notFound.observation).toStrictEqual({ _tag: "NotFound" })
          const pending = yield* observe(
            {
              statuses: { [hashOf(1)]: { _tag: "Pending" } },
              blocks: { 101: [] }
            },
            [attempt(1)],
            last
          )
          expect(pending.observation).toStrictEqual({ _tag: "Pending" })
        }))

      it.effect("reads no block when an attempt is in a block, or when the nonce is proven taken", () =>
        Effect.gen(function*() {
          const moved = yield* observe(
            { statuses: { [hashOf(1)]: { _tag: "Included", block: BigInt(102) } } },
            [attempt(1)],
            last
          )
          expect(moved.observation).toStrictEqual({ _tag: "Included", hash: hashOf(1), block: BigInt(102) })
          expect(moved.names).toStrictEqual(["fetchConfirmedNonce", "fetchTransactionStatus"])
          const taken = yield* observe({ ...usedAt98, blocks: { 98: [used(hashOf(9))] } }, [attempt(1)], last)
          expect(taken.observation).toStrictEqual({ _tag: "SequenceTaken", block: BigInt(100), usedBy: hashOf(9) })
          expect(taken.calls[taken.calls.length - 1]).toStrictEqual(["request:eth_getBlockByNumber", [
            BigInt(98),
            true
          ]])
        }))
    })

    it.effect("fails with the error of a read", () =>
      Effect.gen(function*() {
        const unavailable = rpcError(new JsonRpc.Unavailable())
        const { run } = setup()
        const failing = submission.observe({ payload, attempts: [attempt(1)], sequence: BigInt(5) }).pipe(
          Effect.provideService(
            EvmRelayer.EvmRelayer,
            { fetchConfirmedNonce: () => Effect.fail(unavailable) } as unknown as Relayer
          )
        )
        expect(yield* Effect.flip(run(failing))).toBe(unavailable)
      }))
  })

  describe("replace", () => {
    it.effect("signs the same nonce and gas with both fees multiplied by the policy", () =>
      Effect.gen(function*() {
        const { calls, replaced } = yield* replace({}, [attempt(1, fees(gwei(8), gwei(1))), attempt(2)], {
          feeMultiplier: 1.5
        })
        // from the last attempt: 20 and 2 gwei
        expect(replaced.fees).toStrictEqual(fees(gwei(30), gwei(3)))
        expect(replaced).toMatchObject({ nonce: BigInt(5), gas: prepared.gas })
        expect(calls).toStrictEqual([
          ["estimateFees", { address: ADDRESS, ...payload }],
          ["sign", { signer, ...payload, nonce: BigInt(5), gas: prepared.gas, fees: replaced.fees }]
        ])
      }))

    it.effect("applies the 10% a node asks for when the policy multiplies by less", () =>
      Effect.gen(function*() {
        const { replaced } = yield* replace({}, [attempt(1)], { feeMultiplier: 1.01 })
        expect(replaced.fees).toStrictEqual(fees(gwei(22), BigInt(2_200_000_000)))
      }))

    it.effect("rounds up, and raises a fee by at least 1 wei", () =>
      Effect.gen(function*() {
        const low = { estimate: Effect.succeed({ gas: prepared.gas, fees: fees(BigInt(0), BigInt(0)) }) }
        // 125% of 101 is 126.25, and 125% of 1 is 1.25. A multiplier of 1 is the 110% a node asks for: 111.1 and 0
        expect((yield* replace(low, [attempt(1, fees(BigInt(101), BigInt(1)))])).replaced.fees).toStrictEqual(
          fees(BigInt(127), BigInt(2))
        )
        expect(
          (yield* replace(low, [attempt(1, fees(BigInt(101), BigInt(0)))], { feeMultiplier: 1 })).replaced.fees
        ).toStrictEqual(fees(BigInt(112), BigInt(1)))
      }))

    // go-ethereum, Bor, reth, Erigon and Nethermind take a replacement whose two fees are each at least 110% of
    // the fee they replace, rounded down, and above it (`txpool.pricebump`, `core/txpool/legacypool/list.go`)
    it.effect("offers fees every node takes as a replacement, whatever the fees, the policy and the market", () =>
      Effect.gen(function*() {
        const accepted = (old: EvmRelayer.EvmFees, next: EvmRelayer.EvmFees) =>
          next.maxFeePerGas > old.maxFeePerGas && next.maxPriorityFeePerGas > old.maxPriorityFeePerGas &&
          next.maxFeePerGas >= old.maxFeePerGas * BigInt(110) / BigInt(100) &&
          next.maxPriorityFeePerGas >= old.maxPriorityFeePerGas * BigInt(110) / BigInt(100)
        const olds = [
          fees(BigInt(1), BigInt(0)),
          fees(BigInt(1), BigInt(1)),
          fees(BigInt(7), BigInt(7)),
          fees(BigInt(9), BigInt(5)),
          fees(BigInt(10), BigInt(9)),
          fees(BigInt(11), BigInt(10)),
          fees(BigInt(101), BigInt(1)),
          fees(BigInt(1_000_000_007), BigInt(0)),
          fees(gwei(30) + BigInt(3), gwei(25) + BigInt(9)),
          fees(gwei(2), gwei(2))
        ]
        const markets = [fees(BigInt(0), BigInt(0)), fees(BigInt(12), BigInt(1)), fees(gwei(40), gwei(26))]
        const multipliers = [1, 1.01, 1.1, 1.105, 1.25, 3]
        let checked = 0
        for (const old of olds) {
          for (const market of markets) {
            for (const feeMultiplier of multipliers) {
              const node = { estimate: Effect.succeed({ gas: prepared.gas, fees: market }) }
              const { replaced } = yield* replace(node, [attempt(1, old)], { feeMultiplier })
              expect(accepted(old, replaced.fees), `${JSON.stringify({ old, market, feeMultiplier }, String)}`).toBe(
                true
              )
              expect(replaced.fees.maxPriorityFeePerGas).toBeLessThanOrEqual(replaced.fees.maxFeePerGas)
              // a cap the multiplied fee stays under lowers the market fee, and never the multiplied one
              const feeCap = replaced.fees.maxFeePerGas - BigInt(1)
              const capped = yield* Effect.exit(replace(node, [attempt(1, old)], { feeMultiplier, feeCap }))
              if (Exit.isSuccess(capped)) {
                expect(accepted(old, capped.value.replaced.fees)).toBe(true)
                expect(capped.value.replaced.fees.maxFeePerGas).toBeLessThanOrEqual(feeCap)
              }
              // the filler of a cancelled submission replaces the last attempt with the same fees
              const { calls, run } = setup(node)
              const policy = yield* Submission.makePolicy({ feeMultiplier })
              yield* run(fill({ payload, prepared, sequence: BigInt(5), attempts: [attempt(1, old)], policy }))
              const signed = calls.find(([name]) => name === "sign")?.[1] as { readonly fees: EvmRelayer.EvmFees }
              expect(accepted(old, signed.fees)).toBe(true)
              checked++
            }
          }
        }
        expect(checked).toBe(180)
      }))

    it.effect("takes each fee of a new estimate that is higher", () =>
      Effect.gen(function*() {
        const market = (maxFeePerGas: bigint, maxPriorityFeePerGas: bigint) => ({
          estimate: Effect.succeed({ gas: BigInt(1), fees: fees(maxFeePerGas, maxPriorityFeePerGas) })
        })
        // the multiplied fees are 25 and 2.5 gwei
        expect((yield* replace(market(gwei(40), gwei(1)), [attempt(1)])).replaced.fees).toStrictEqual(
          fees(gwei(40), BigInt(2_500_000_000))
        )
        const both = yield* replace(market(gwei(40), gwei(5)), [attempt(1)])
        expect(both.replaced.fees).toStrictEqual(fees(gwei(40), gwei(5)))
        // the gas of the attempts is kept, whatever the new estimate
        expect(both.replaced.gas).toBe(prepared.gas)
      }))

    it.effect("fails with FeeCapReached when the multiplied max fee is above the cap, before any request", () =>
      Effect.gen(function*() {
        const { calls, run } = setup()
        const policy = yield* Submission.makePolicy({ feeCap: gwei(25) - BigInt(1) })
        const error = yield* Effect.flip(run(submission.replace({ payload, prepared, attempts: [attempt(1)], policy })))
        expect(error).toBeInstanceOf(Submission.Unreplaceable)
        expect(error).toMatchObject({ reason: { _tag: "FeeCapReached" } })
        expect(calls).toStrictEqual([])
        // the cap itself is allowed
        expect((yield* replace({}, [attempt(1)], { feeCap: gwei(25) })).replaced.fees.maxFeePerGas).toBe(gwei(25))
      }))

    it.effect("applies the 10% rule to the cap too", () =>
      Effect.gen(function*() {
        // the policy asks for 1%, a node for 10%: 22 gwei is above the cap
        const error = yield* Effect.flip(replace({}, [attempt(1)], { feeMultiplier: 1.01, feeCap: gwei(21) }))
        expect(error).toMatchObject({ _tag: "Unreplaceable", reason: { _tag: "FeeCapReached" } })
      }))

    it.effect("lowers the fees of a new estimate to the cap", () =>
      Effect.gen(function*() {
        const { replaced } = yield* replace(
          { estimate: Effect.succeed({ gas: prepared.gas, fees: fees(gwei(90), gwei(80)) }) },
          [attempt(1)],
          { feeCap: gwei(30) }
        )
        // the priority fee cannot be above the max fee
        expect(replaced.fees).toStrictEqual(fees(gwei(30), gwei(30)))
      }))

    it.effect("keeps the multiplied fees when the node refuses to simulate the payload again", () =>
      Effect.gen(function*() {
        const { replaced } = yield* replace({ estimate: Effect.fail(simulationError) }, [attempt(1)])
        expect(replaced.fees).toStrictEqual(fees(gwei(25), BigInt(2_500_000_000)))
      }))

    it.effect("fails with the error of the new estimate when it is not a simulation error", () =>
      Effect.gen(function*() {
        const unavailable = rpcError(new JsonRpc.Unavailable())
        expect(yield* Effect.flip(replace({ estimate: Effect.fail(unavailable) }, [attempt(1)]))).toBe(unavailable)
      }))
  })

  it.effect("replaces a creation at the same nonce: every attempt deploys to the same address", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ estimate: Effect.succeed({ gas: BigInt(1), fees: fees(gwei(1), gwei(1)) }) })
      const policy = yield* Submission.makePolicy({})
      const first = { ...attempt(1), contractAddress: CREATED }
      const second = yield* run(submission.replace({ payload: creation, prepared, attempts: [first], policy }))
      const third = yield* run(submission.replace({ payload: creation, prepared, attempts: [first, second], policy }))
      expect([second.nonce, third.nonce]).toStrictEqual([first.nonce, first.nonce])
      expect([second.contractAddress, third.contractAddress]).toStrictEqual([CREATED, CREATED])
      expect(third.fees.maxFeePerGas).toBeGreaterThan(second.fees.maxFeePerGas)
      expect(calls.filter(([name]) => name === "sign").map(([, options]) => options)).toMatchObject([
        { ...creation, nonce: BigInt(5), gas: prepared.gas },
        { ...creation, nonce: BigInt(5), gas: prepared.gas }
      ])
      // the estimate of the market is asked for the creation, and no code is read
      expect(calls.map(([name]) => name)).toStrictEqual(["estimateFees", "sign", "estimateFees", "sign"])
    }))

  it.effect("fills the nonce of an abandoned creation with a transfer, which deploys nothing", () =>
    Effect.gen(function*() {
      const { calls, run } = setup()
      const policy = yield* Submission.makePolicy({})
      const first = { ...attempt(1), contractAddress: CREATED }
      const filler = yield* run(
        fill({ payload: creation, prepared, sequence: BigInt(5), attempts: [first], policy })
      )
      expect("contractAddress" in filler).toBe(false)
      expect(calls.find(([name]) => name === "sign")?.[1]).toMatchObject({
        to: NULL_ADDRESS,
        value: BigInt(0),
        nonce: BigInt(5)
      })
    }))

  // What each client answers for a block that holds a creation, its receipt and its transaction, captured on a node
  // of that version: `to` is `null` in the three of them, and the receipt holds the address
  describe.each(["anvil", "geth", "reth", "bor", "nitro", "etherlink"])("a creation as %s answers it", (client) => {
    const fixture = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({
        client: Schema.String,
        block: EvmBlockWithTransactions,
        receipt: EvmTransactionReceipt,
        transaction: EvmTransaction
      }))
    )(readFileSync(new URL(`fixtures/creation/${client}.json`, import.meta.url), "utf8"))
    const { block, receipt, transaction } = fixture
    const account = EvmSubmission.make({
      signer: { address: transaction.from, signTransaction: () => Effect.die("unused") },
      network: "Ethereum"
    })
    const nonce = transaction.nonce
    const number = Number(block.number)
    const signed = (hash: EvmTransactionHash): EvmSubmission.EvmAttempt => ({
      ...attempt(1),
      hash,
      nonce,
      contractAddress: createdAddress({ sender: transaction.from, nonce })
    })
    // the nonce passed the one of the attempts in the block of the fixture, and no status tells where they are
    const node: Node = {
      confirmed: { nonce: nonce + BigInt(1), block: block.number + BigInt(2) },
      nonceAt: (at) => at >= block.number ? nonce + BigInt(1) : nonce,
      blocks: { [number]: block.transactions },
      receipts: { [transaction.hash]: receipt }
    }
    const observed = (attempts: Arr.NonEmptyReadonlyArray<EvmSubmission.EvmAttempt>) =>
      setup(node).run(account.observe({ payload: creation, attempts, sequence: nonce }))

    it("decodes with a `to` of null, and its receipt names the address the sender and the nonce give", () => {
      expect(transaction.to).toBeNull()
      expect(block.transactions.find(({ hash }) => hash === transaction.hash)?.to).toBeNull()
      expect(receipt).toMatchObject({ to: null, status: 1 })
      expect(receipt.contractAddress).toBe(createdAddress({ sender: transaction.from, nonce }))
    })

    it.effect("is Confirmed when the creation in the block is an attempt", () =>
      Effect.gen(function*() {
        expect(yield* observed([signed(hashOf(9)), signed(transaction.hash)])).toStrictEqual({
          _tag: "Confirmed",
          hash: transaction.hash,
          block: block.number
        })
      }))

    it.effect("is SequenceTaken by the creation in the block when it is no attempt", () =>
      Effect.gen(function*() {
        expect(yield* observed([signed(hashOf(9))])).toStrictEqual({
          _tag: "SequenceTaken",
          block: block.number + BigInt(2),
          usedBy: transaction.hash
        })
      }))
  })

  describe("fill", () => {
    it.effect("signs a transfer of 0 to the zero address at the sequence, with estimated gas and fees", () =>
      Effect.gen(function*() {
        const { calls, run } = setup({
          estimate: Effect.succeed({ gas: BigInt(25_200), fees: fees(gwei(9), gwei(1)) })
        })
        const policy = yield* Submission.makePolicy()
        const filler = yield* run(fill({ payload, prepared, sequence: BigInt(5), attempts: [], policy }))
        // a transfer to the signer itself would run the code an EIP-7702 account delegates to
        const transfer = { to: NULL_ADDRESS, value: BigInt(0) }
        expect(calls).toStrictEqual([
          ["estimateFees", { address: ADDRESS, ...transfer }],
          ["sign", { signer, ...transfer, nonce: BigInt(5), gas: BigInt(25_200), fees: fees(gwei(9), gwei(1)) }]
        ])
        expect(filler).toMatchObject({ nonce: BigInt(5), gas: BigInt(25_200), fees: fees(gwei(9), gwei(1)) })
      }))

    it.effect("replaces the last attempt as replace does, or with the estimate when higher", () =>
      Effect.gen(function*() {
        const cheap = setup({ estimate: Effect.succeed({ gas: BigInt(25_200), fees: fees(gwei(9), gwei(1)) }) })
        const attempts = [attempt(1, fees(gwei(8), gwei(1))), attempt(2)]
        const filling = (policy: Submission.Policy) =>
          fill({ payload, prepared, sequence: BigInt(5), attempts, policy })
        const policy = yield* Submission.makePolicy()
        expect((yield* cheap.run(filling(policy))).fees).toStrictEqual(fees(gwei(25), BigInt(2_500_000_000)))
        // a multiplier under the 10% a node asks for still replaces the attempt
        const low = yield* Submission.makePolicy({ feeMultiplier: 1 })
        expect((yield* cheap.run(filling(low))).fees).toStrictEqual(fees(gwei(22), BigInt(2_200_000_000)))
        const dear = setup({ estimate: Effect.succeed({ gas: BigInt(25_200), fees: fees(gwei(50), gwei(1)) }) })
        expect((yield* dear.run(filling(policy))).fees).toStrictEqual(fees(gwei(50), BigInt(2_500_000_000)))
      }))

    it.effect("fails with FeeCapReached when the fees that replace the last attempt are above the cap", () =>
      Effect.gen(function*() {
        const { run } = setup({ estimate: Effect.succeed({ gas: BigInt(25_200), fees: fees(gwei(90), gwei(1)) }) })
        const filling = (feeCap: bigint) =>
          Effect.flatMap(
            Submission.makePolicy({ feeCap }),
            (policy) => run(fill({ payload, prepared, sequence: BigInt(5), attempts: [attempt(1)], policy }))
          )
        expect(yield* Effect.flip(filling(gwei(25) - BigInt(1)))).toMatchObject({
          _tag: "Unreplaceable",
          reason: { _tag: "FeeCapReached" }
        })
        // the estimate is lowered to the cap
        expect((yield* filling(gwei(30))).fees).toStrictEqual(fees(gwei(30), BigInt(2_500_000_000)))
      }))
  })

  it("isFinal accepts a simulation error at prepare, and bytes no node takes at broadcast", () => {
    const steps: ReadonlyArray<TransactionWorkflow.Step> = ["prepare", "sequence", "sign", "broadcast", "observe"]
    const errors: ReadonlyArray<EvmSubmission.EvmSubmissionError> = [
      simulationError,
      rpcError(new JsonRpc.Unavailable()),
      rpcError(new JsonRpc.Rejected()),
      new EvmSigner.EvmSignerError({ cause: new Error("custody is down") }),
      broadcastError(new EvmRelayer.InvalidNonce()),
      broadcastError(new EvmRelayer.ReplacementUnderpriced()),
      broadcastError(new EvmRelayer.FeeTooLow()),
      broadcastError(new EvmRelayer.InsufficientFunds()),
      broadcastError(new EvmRelayer.NonceTooHigh()),
      broadcastError(new EvmRelayer.PoolFull()),
      broadcastError(new EvmRelayer.FeeTooHigh()),
      broadcastError(new EvmRelayer.InvalidTransaction())
    ]
    const final = steps.flatMap((step) =>
      errors.filter((error) => EvmSubmission.isFinal(error, step)).map((error) => [
        step,
        error._tag === "EvmBroadcastError" ? error.reason._tag : error._tag
      ])
    )
    expect(final).toStrictEqual([["prepare", "EvmSimulationError"], ["broadcast", "InvalidTransaction"]])
    // the reasons the adapter gives a creation by itself are final at `prepare` alone
    for (const reason of [new EvmRelayer.MissingInitCode(), new EvmRelayer.NoCodeDeployed()]) {
      const error = new EvmRelayer.EvmSimulationError({ reason, cause: "a creation" })
      expect(steps.filter((step) => EvmSubmission.isFinal(error, step))).toStrictEqual(["prepare"])
    }
  })

  // What `@effect-blockchain/evm` 0.15.0 and `@effect-blockchain/workflow` 0.2.0 encode, read from the published
  // packages with `Schema.encodeSync(Schema.toCodecJson(schema))`: a journal written before the creations
  describe("a journal of evm 0.15.0 and workflow 0.2.0", () => {
    const { schemas } = submission
    const decode = <A>(schema: Schema.Codec<A, unknown>, stored: string): A =>
      Schema.decodeUnknownSync(Schema.toCodecJson(schema))(JSON.parse(stored))
    const encode = <A>(schema: Schema.Codec<A, unknown>, value: A): string =>
      JSON.stringify(Schema.encodeSync(Schema.toCodecJson(schema))(value))
    const HASH = `0x${"01".repeat(32)}`
    const STORED_FEES = "{\"maxFeePerGas\":\"20000000000\",\"maxPriorityFeePerGas\":\"2000000000\"}"
    const STORED = {
      payload: "{\"to\":\"0x2222222222222222222222222222222222222222\",\"data\":\"0xa9059cbb\",\"value\":\"7\"}",
      transfer: "{\"to\":\"0x2222222222222222222222222222222222222222\"}",
      prepared: `{"gas":"60000","fees":${STORED_FEES}}`,
      attempt: `{"hash":"${HASH}","signed":"0x0201","nonce":"5","gas":"60000","fees":${STORED_FEES}}`
    }
    const outcome = `{"_tag":"Confirmed","hash":"${HASH}","block":"12","attempts":[${STORED.attempt}]}`

    it("decodes to the values of a call, whose attempt has no contract address", () => {
      expect(decode(schemas.payload, STORED.payload)).toStrictEqual(payload)
      expect(decode(schemas.payload, STORED.transfer)).toStrictEqual({ to: TO })
      expect(decode(schemas.prepared, STORED.prepared)).toStrictEqual(prepared)
      expect(decode(schemas.attempt, STORED.attempt)).toStrictEqual(attempt(1))
      expect(decode(TransactionWorkflow.Outcome(schemas), outcome)).toStrictEqual({
        _tag: "Confirmed",
        hash: hashOf(1),
        block: BigInt(12),
        attempts: [attempt(1)]
      })
    })

    it("is what this version stores for the same call: a replay reads what the first run stored", () => {
      expect(encode(schemas.payload, payload)).toBe(STORED.payload)
      expect(encode(schemas.payload, { to: TO })).toBe(STORED.transfer)
      expect(encode(schemas.prepared, prepared)).toBe(STORED.prepared)
      expect(encode(schemas.attempt, attempt(1))).toBe(STORED.attempt)
      expect(
        encode(TransactionWorkflow.Outcome(schemas), {
          _tag: "Confirmed",
          hash: hashOf(1),
          block: BigInt(12),
          attempts: [attempt(1)]
        })
      ).toBe(outcome)
    })

    it("stores a creation as a payload without `to`, and its address as one more key of the attempt", () => {
      expect(encode(schemas.payload, creation)).toBe(`{"data":"${INIT_CODE}","value":"7"}`)
      expect(encode(schemas.attempt, { ...attempt(1), contractAddress: CREATED })).toBe(
        `${STORED.attempt.slice(0, -1)},"contractAddress":"${CREATED}"}`
      )
    })
  })

  it("its schemas encode what a workflow stores to JSON and back", () => {
    const { schemas } = submission
    expect(roundTrip(schemas.payload, payload)).toStrictEqual(payload)
    expect(roundTrip(schemas.payload, { to: TO })).toStrictEqual({ to: TO })
    expect(roundTrip(schemas.prepared, prepared)).toStrictEqual(prepared)
    expect(roundTrip(schemas.attempt, attempt(1))).toStrictEqual(attempt(1))
    expect(roundTrip(schemas.payload, creation)).toStrictEqual(creation)
    const deploying = { ...attempt(1), contractAddress: CREATED }
    expect(roundTrip(schemas.attempt, deploying)).toStrictEqual(deploying)
    expect(roundTrip(schemas.hash, hashOf(1))).toBe(hashOf(1))
    expect(roundTrip(schemas.reason, undefined)).toBeUndefined()
    const observations: ReadonlyArray<EvmSubmission.EvmObservation> = [
      { _tag: "Pending" },
      { _tag: "NotFound" },
      { _tag: "Included", hash: hashOf(1), block: BigInt(12) },
      { _tag: "Confirmed", hash: hashOf(1), block: BigInt(12) },
      { _tag: "Failed", hash: hashOf(1), block: BigInt(12), reason: undefined },
      { _tag: "SequenceTaken", block: BigInt(12) }
    ]
    for (const observation of observations) {
      expect(roundTrip(schemas.observation, observation)).toStrictEqual(observation)
    }

    const errors: ReadonlyArray<EvmSubmission.EvmSubmissionError> = [
      simulationError,
      rpcError(new JsonRpc.Lagging({ head: BigInt(1), toBlock: BigInt(2) })),
      new EvmSigner.EvmSignerError({ cause: new Error("custody is down") }),
      broadcastError(new EvmRelayer.InvalidNonce())
    ]
    const errorCodec = Schema.toCodecJson(schemas.error)
    for (const error of errors) {
      const decoded = roundTrip(schemas.error, error)
      expect(decoded).toBeInstanceOf(error.constructor)
      expect("reason" in decoded ? decoded.reason : undefined).toStrictEqual(
        "reason" in error ? error.reason : undefined
      )
      // what a second run of the execution stores is what the first one stored
      expect(Schema.encodeSync(errorCodec)(decoded)).toStrictEqual(Schema.encodeSync(errorCodec)(error))
    }
    expect(roundTrip(schemas.error, simulationError)).toMatchObject({ reason: { error: "execution reverted" } })

    // the outcomes and the step results of the workflow are built from the same schemas
    const outcomeSchema = TransactionWorkflow.Outcome(schemas)
    const attempts = [attempt(1), attempt(2)]
    const outcomes: ReadonlyArray<typeof outcomeSchema.Type> = [
      { _tag: "Confirmed", hash: hashOf(1), block: BigInt(12), attempts },
      { _tag: "Failed", hash: hashOf(2), block: BigInt(12), reason: undefined, attempts },
      { _tag: "SequenceTaken", block: BigInt(12), attempts },
      { _tag: "Cancelled", attempts, sequence: "Filled", filler: attempt(3) },
      { _tag: "Cancelled", attempts: [], sequence: "Released", filler: undefined }
    ]
    for (const outcome of outcomes) expect(roundTrip(outcomeSchema, outcome)).toStrictEqual(outcome)
    expect(roundTrip(outcomeSchema, { _tag: "Rejected", error: simulationError })).toMatchObject({
      _tag: "Rejected",
      error: { _tag: "EvmSimulationError", reason: { _tag: "SimulationFailed" } }
    })
    expect(
      roundTrip(outcomeSchema, {
        _tag: "Abandoned",
        cause: { _tag: "StepFailed", step: "sign", error: errors[2]! },
        attempts: [],
        sequence: "Released",
        filler: undefined
      })
    ).toMatchObject({ cause: { step: "sign", error: { _tag: "EvmSignerError" } } })
  })
})
