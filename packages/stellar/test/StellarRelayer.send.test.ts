import * as Metrics from "@effect-blockchain/core/test/utils/metrics"
import { StellarAccountAddress } from "@effect-blockchain/stellar/StellarAddress"
import * as StellarNetwork from "@effect-blockchain/stellar/StellarNetwork"
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import * as StellarSigner from "@effect-blockchain/stellar/StellarSigner"
import { StellarTransactionHash } from "@effect-blockchain/stellar/StellarTransactionHash"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import { describe, expect, it, vi } from "@effect/vitest"
import {
  Account,
  Address,
  Asset,
  authorizeEntry,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr
} from "@stellar/stellar-sdk"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { account, accountKey } from "./utils/ledgerMeta.ts"

const keypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1))
const ADDRESS = StellarAccountAddress.make(keypair.publicKey())
const HASH = StellarTransactionHash.make("0x" + "cd".repeat(32))
const PAYMENT = StellarXdr.fromOperation(Operation.payment({
  destination: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey(),
  asset: Asset.native(),
  amount: "1"
}))

const signer = StellarSigner.fromHashSigner({
  address: ADDRESS,
  signHash: (hash) => Effect.succeed(new Uint8Array(keypair.sign(Buffer.from(hash.slice(2), "hex"))))
})

const accountEntry = (sequence: number) => {
  return { xdr: account(ADDRESS, 7, sequence).data.toXdr("base64"), lastModifiedLedger: BigInt(1) }
}

const fees = (fee: number, p90 = fee): StellarRelayer.StellarFeeEstimate => {
  const stroops = BigInt(fee)
  return {
    max: stroops,
    min: stroops,
    mode: stroops,
    p10: stroops,
    p20: stroops,
    p30: stroops,
    p40: stroops,
    p50: stroops,
    p60: stroops,
    p70: stroops,
    p80: stroops,
    p90: BigInt(p90),
    p95: stroops,
    p99: stroops,
    transactionCount: 1,
    ledgerCount: 1
  }
}

// TransactionResult: a fee of 100 stroops unless given, the result code and an empty extension
const resultXdr = (code: number, feeCharged = BigInt(100)) => {
  const bytes = Buffer.alloc(16)
  bytes.writeBigInt64BE(feeCharged, 0)
  bytes.writeInt32BE(code, 8)
  return bytes.toString("base64")
}
const TX_BAD_SEQ = -5
const TX_INSUFFICIENT_BALANCE = -7
const TX_INSUFFICIENT_FEE = -9
const TX_BAD_AUTH = -6
const TX_NO_ACCOUNT = -8
const TX_FEE_BUMP_INNER_FAILED = -13

interface Node {
  // the account's sequence number, `undefined` for an account that does not exist
  readonly sequence?: number
  readonly p90?: number
  readonly sent?: Pick<StellarRpc.StellarSentTransaction, "status" | "errorResultXdr">
  readonly inLedger?: boolean
  readonly simulation?: StellarRpc.StellarSimulation
  // the answer from the second simulation on, `simulation` by default
  readonly resimulation?: StellarRpc.StellarSimulation
}

const setup = <E = never>(
  node: Node,
  options?: Parameters<typeof StellarRelayer.layer>[0],
  relayer: Layer.Layer<StellarRelayer.StellarRelayer, E, StellarRpc.StellarRpc> = StellarRelayer.layer(options).pipe(
    Layer.orDie
  )
) => {
  const calls: Array<string> = []
  const read: Array<string> = []
  const simulated: Array<string> = []
  const range = { endpoint: "fake", latestLedger: BigInt(100), oldestLedger: BigInt(1) }
  const rpc = Layer.succeed(
    StellarRpc.StellarRpc,
    StellarRpc.StellarRpc.of({
      network: StellarNetwork.make("StellarTestnet"),
      getNetwork: Effect.die("unused"),
      request: () => Effect.die("unused"),
      requestAt: () => Effect.die("unused"),
      getLatestLedger: Effect.die("unused"),
      getEvents: () => Effect.die("unused"),
      getLedgers: () => Effect.die("unused"),
      getTransactions: () => Effect.die("unused"),
      getVersionInfo: Effect.die("unused"),
      getLedgerEntries: ({ keys }) =>
        Effect.sync(() => {
          calls.push("getLedgerEntries")
          read.push(...keys)
          return {
            entries: node.sequence === undefined ? [] : [accountEntry(node.sequence)],
            latestLedger: BigInt(100)
          }
        }),
      getFeeStats: Effect.sync(() => {
        calls.push("getFeeStats")
        return { inclusionFee: fees(0, node.p90 ?? 0), sorobanInclusionFee: fees(9999), latestLedger: BigInt(100) }
      }),
      simulateTransaction: ({ transaction }) =>
        Effect.sync(() => {
          const again = calls.includes("simulateTransaction")
          calls.push("simulateTransaction")
          simulated.push(transaction)
          return (again ? node.resimulation : undefined) ?? node.simulation ??
            { error: "unused", latestLedger: BigInt(100) }
        }),
      sendTransaction: () =>
        Effect.sync(() => {
          calls.push("sendTransaction")
          return { status: "PENDING", hash: HASH, latestLedger: BigInt(100), ...node.sent }
        }),
      getTransaction: () =>
        Effect.sync((): StellarRpc.StellarTransactionInfo => {
          calls.push("getTransaction")
          return node.inLedger !== true ? { status: "NOT_FOUND", ...range } : {
            status: "SUCCESS",
            ...range,
            ledger: BigInt(90),
            createdAt: 1794833332,
            applicationOrder: 1,
            feeBump: false,
            envelopeXdr: "",
            resultXdr: resultXdr(0),
            resultMetaXdr: ""
          }
        })
    })
  )
  const run = <A, E>(f: (relayer: StellarRelayer.StellarRelayer["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function*() {
      return yield* f(yield* StellarRelayer.StellarRelayer)
    }).pipe(Effect.provide(relayer.pipe(Layer.provide(rpc))))
  return { calls, read, run, simulated }
}

const decode = (signed: string) => {
  const transaction = TransactionBuilder.fromXdr(signed, Networks.TESTNET)
  if (transaction instanceof FeeBumpTransaction) throw new Error("not a transaction")
  return transaction
}

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 3))
const INVOCATION = Operation.invokeContractFunction({ contract: CONTRACT, function: "transfer", args: [] })
const INVOKE_CONTRACT = new xdr.InvokeContractArgs({
  contractAddress: new Address(CONTRACT).toScAddress(),
  functionName: "transfer",
  args: []
})
const HOST_FUNCTION = xdr.HostFunction.hostFunctionTypeInvokeContract(INVOKE_CONTRACT)
const withAuth = (auth: Array<xdr.SorobanAuthorizationEntry>) =>
  new xdr.Operation({
    sourceAccount: null,
    body: xdr.OperationBody.invokeHostFunction(new xdr.InvokeHostFunctionOp({ hostFunction: HOST_FUNCTION, auth }))
  })
const authEntry = (credentials: xdr.SorobanCredentials) =>
  new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        INVOKE_CONTRACT
      ),
      subInvocations: []
    })
  })
const SOURCE_AUTH = authEntry(xdr.SorobanCredentials.sorobanCredentialsSourceAccount())
const ADDRESS_CREDENTIALS = new xdr.SorobanAddressCredentials({
  address: xdr.ScAddress.scAddressTypeAccount(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).xdrAccountId()),
  nonce: xdr.Int64.fromString("1"),
  signatureExpirationLedger: 0,
  signature: xdr.ScVal.scvVoid()
})
const ADDRESS_AUTH = authEntry(xdr.SorobanCredentials.sorobanCredentialsAddress(ADDRESS_CREDENTIALS))
const simulation = (auth: xdr.SorobanAuthorizationEntry, resourceFee = 5000): StellarRpc.StellarSimulation => ({
  transactionData: new SorobanDataBuilder().setResourceFee(resourceFee).build().toXdr("base64"),
  minResourceFee: BigInt(resourceFee),
  results: [{ auth: [auth.toXdr("base64")], xdr: xdr.ScVal.scvVoid().toXdr("base64") }],
  latestLedger: BigInt(100)
})
const authOf = (signed: string) => {
  const operation = decode(signed).operations[0]
  return operation.type === "invokeHostFunction" ? (operation.auth ?? []).map((entry) => entry.toXdr("base64")) : []
}

// the stubbed `StellarRpc` does not read the envelope
const ENVELOPE = "AAAA" as StellarXdr.StellarTransactionEnvelopeXdr

const broadcast = (node: Node) => {
  const { calls, run } = setup(node)
  return Effect.map(Effect.result(run((relayer) => relayer.broadcast({ signed: ENVELOPE }))), (result) => ({
    calls,
    result
  }))
}

describe("StellarRelayer sign", () => {
  it.effect("defaults the sequence number, the fee and maxLedger", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ sequence: 41 })
      const signed = yield* run((relayer) => relayer.sign({ signer, operations: [PAYMENT, PAYMENT] }))
      const transaction = decode(signed.signed)
      expect(signed).toStrictEqual({
        hash: `0x${Buffer.from(transaction.hash()).toString("hex")}`,
        signed: signed.signed,
        sequence: BigInt(42),
        maxLedger: BigInt(160)
      })
      expect(transaction.source).toBe(ADDRESS)
      expect(transaction.sequence).toBe("42")
      // 100 stroops per operation: the recent fees are below the network's minimum
      expect(transaction.fee).toBe("200")
      expect(transaction.ledgerBounds).toStrictEqual({ minLedger: 0, maxLedger: 160 })
      expect(transaction.timeBounds).toStrictEqual({ minTime: "0", maxTime: "0" })
      expect(transaction.operations).toHaveLength(2)
      expect(keypair.verify(transaction.hash(), transaction.signatures[0].signature.toBytes())).toBe(true)
      expect(calls.slice().sort()).toStrictEqual(["getFeeStats", "getLedgerEntries"])
    }))

  it.effect("prices with the 90th percentile, or with the layer's strategy and validity", () =>
    Effect.gen(function*() {
      const options = { signer, operations: [PAYMENT] } as const
      const surge = yield* setup({ sequence: 41, p90: 5000 }).run((relayer) => relayer.sign(options))
      expect(decode(surge.signed).fee).toBe("5000")
      const custom = yield* setup({ sequence: 41, p90: 5000 }, {
        fees: (estimate) => ({ fee: estimate.p90 * BigInt(2) }),
        validity: 10
      }).run((relayer) => relayer.sign(options))
      expect(decode(custom.signed).fee).toBe("10000")
      expect(custom.maxLedger).toBe(BigInt(110))
      const configured = yield* setup(
        { sequence: 41 },
        undefined,
        StellarRelayer.layerConfig({ validity: Config.succeed(20) })
      ).run((relayer) => relayer.sign(options))
      expect(configured.maxLedger).toBe(BigInt(120))
    }))

  it.effect("keeps an explicit sequence number, fee and maxLedger", () =>
    Effect.gen(function*() {
      // an account that does not exist yet is not read for its sequence number
      const { calls, run } = setup({})
      const signed = yield* run((relayer) =>
        relayer.sign({
          signer,
          operations: [PAYMENT],
          sequence: BigInt(7),
          fees: { fee: BigInt(300) },
          maxLedger: BigInt(105)
        })
      )
      const transaction = decode(signed.signed)
      expect([signed.sequence, signed.maxLedger]).toStrictEqual([BigInt(7), BigInt(105)])
      expect([transaction.sequence, transaction.fee, transaction.ledgerBounds?.maxLedger]).toStrictEqual([
        "7",
        "300",
        105
      ])
      // nothing is read for a transaction that comes with all three
      expect(calls).toStrictEqual([])
      yield* run((relayer) =>
        relayer.sign({ signer, operations: [PAYMENT], sequence: BigInt(7), fees: { fee: BigInt(300) } })
      )
      expect(calls).toStrictEqual(["getLedgerEntries"])
    }))

  it.effect("fails with a StellarSignerError on a missing account, a broken operation and a broken signer", () =>
    Effect.gen(function*() {
      const missing = yield* Effect.flip(setup({}).run((relayer) => relayer.sign({ signer, operations: [PAYMENT] })))
      expect(String(missing.cause)).toContain("does not exist")
      const broken = yield* Effect.flip(
        setup({ sequence: 41 }).run((relayer) =>
          relayer.sign({ signer, operations: ["not XDR" as StellarXdr.StellarOperationXdr] })
        )
      )
      expect(broken._tag).toBe("StellarSignerError")
      const garbage = {
        address: ADDRESS,
        signTransaction: () => Effect.succeed("not XDR" as StellarXdr.StellarTransactionEnvelopeXdr)
      }
      const unsigned = yield* Effect.flip(
        setup({ sequence: 41 }).run((relayer) => relayer.sign({ signer: garbage, operations: [PAYMENT] }))
      )
      expect(unsigned._tag).toBe("StellarSignerError")
    }))
})

describe("StellarRelayer broadcast", () => {
  it.effect("counts broadcasts by network and outcome", () =>
    Effect.gen(function*() {
      const lines = yield* Metrics.recorded(Effect.gen(function*() {
        yield* broadcast({ sent: { status: "PENDING" } })
        yield* broadcast({ sent: { status: "DUPLICATE" } })
        yield* broadcast({ sent: { status: "TRY_AGAIN_LATER" } })
      }))
      expect(lines).toStrictEqual([
        "relayer_broadcasts_total network=StellarTestnet outcome=TryAgainLater 1",
        "relayer_broadcasts_total network=StellarTestnet outcome=success 2"
      ])
    }))

  it.effect("returns the hash of a transaction the node took or already holds", () =>
    Effect.gen(function*() {
      for (const status of ["PENDING", "DUPLICATE"] as const) {
        const { calls, result } = yield* broadcast({ sent: { status } })
        expect(result).toMatchObject({ _tag: "Success", success: HASH })
        expect(calls).toStrictEqual(["sendTransaction"])
      }
    }))

  it.effect("is a success when the node refuses a transaction it has in a ledger", () =>
    Effect.gen(function*() {
      for (
        const sent of [
          { status: "TRY_AGAIN_LATER" },
          { status: "ERROR", errorResultXdr: resultXdr(TX_BAD_SEQ) }
        ] as const
      ) {
        const { calls, result } = yield* broadcast({ sent, inLedger: true })
        expect(result).toMatchObject({ _tag: "Success", success: HASH })
        expect(calls).toStrictEqual(["sendTransaction", "getTransaction"])
      }
    }))

  it.effect("maps TRY_AGAIN_LATER and a refusal to a reason", () =>
    Effect.gen(function*() {
      const later = yield* broadcast({ sent: { status: "TRY_AGAIN_LATER" } })
      expect(later.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StellarBroadcastError", reason: { _tag: "TryAgainLater" } }
      })
      const badSeq = yield* broadcast({ sent: { status: "ERROR", errorResultXdr: resultXdr(TX_BAD_SEQ) } })
      expect(badSeq.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StellarBroadcastError", reason: { _tag: "InvalidNonce" } }
      })
      const balance = yield* broadcast({
        sent: { status: "ERROR", errorResultXdr: resultXdr(TX_INSUFFICIENT_BALANCE) }
      })
      expect(balance.result).toMatchObject({
        _tag: "Failure",
        failure: { reason: { _tag: "InsufficientFunds" }, cause: { message: expect.stringContaining("ERROR") } }
      })
      expect(balance.calls).toStrictEqual(["sendTransaction"])
      const fee = yield* broadcast({ sent: { status: "ERROR", errorResultXdr: resultXdr(TX_INSUFFICIENT_FEE) } })
      expect(fee.result).toMatchObject({ _tag: "Failure", failure: { reason: { code: "txInsufficientFee" } } })
      // only a used sequence number can mean the transaction is in a ledger
      expect(fee.calls).toStrictEqual(["sendTransaction"])
      const unknown = yield* broadcast({ sent: { status: "ERROR" } })
      expect(unknown.result).toMatchObject({
        _tag: "Failure",
        failure: { reason: { _tag: "Refused", code: undefined, operations: [] } }
      })
    }))

  it.effect("gives the fee a node asks for with txInsufficientFee, and the operation codes of txFailed", () =>
    Effect.gen(function*() {
      const refusal = (errorResultXdr: string) =>
        Effect.map(
          broadcast({ sent: { status: "ERROR", errorResultXdr } }),
          ({ result }) =>
            result._tag === "Failure" && result.failure._tag === "StellarBroadcastError"
              ? { ...result.failure.reason }
              : undefined
        )
      // the lowest fee that replaces the transaction a validator queues
      expect(yield* refusal(resultXdr(TX_INSUFFICIENT_FEE, BigInt(120_000)))).toStrictEqual({
        _tag: "Refused",
        code: "txInsufficientFee",
        operations: [],
        feeCharged: BigInt(120_000)
      })
      // no fee: a node that computed none, and the `INT64_MAX` of a fee that overflowed
      for (const none of [BigInt(0), (BigInt(1) << BigInt(63)) - BigInt(1)]) {
        expect(yield* refusal(resultXdr(TX_INSUFFICIENT_FEE, none))).toStrictEqual({
          _tag: "Refused",
          code: "txInsufficientFee",
          operations: []
        })
      }
      // Answered by stellar-core v30.0.0 to a transaction whose only operation creates its own source account, and to
      // one whose only operation is a payment from an account that did not sign: `feeCharged` is not a fee to offer
      expect(yield* refusal("AAAAAAAAAGT/////AAAAAQAAAAAAAAAA/////wAAAAA=")).toStrictEqual({
        _tag: "Refused",
        code: "txFailed",
        operations: ["createAccountMalformed"]
      })
      expect(yield* refusal("AAAAAAAAAGT/////AAAAAf////8AAAAA")).toStrictEqual({
        _tag: "Refused",
        code: "txFailed",
        operations: ["opBadAuth"]
      })
    }))

  it.effect("tells the refusal of a fee bump from the refusal of the transaction it wraps", () =>
    Effect.gen(function*() {
      const reasonOf = (errorResultXdr: string) =>
        Effect.map(
          broadcast({ sent: { status: "ERROR", errorResultXdr } }),
          ({ result }) =>
            result._tag === "Failure" && result.failure._tag === "StellarBroadcastError"
              ? { ...result.failure.reason }
              : undefined
        )
      // `txFEE_BUMP_INNER_FAILED`: the hash of the wrapped transaction, then its own result, with its fee, its code
      // and an empty extension
      const innerResultXdr = (code: number) => {
        const bytes = Buffer.alloc(64)
        bytes.writeBigInt64BE(BigInt(200), 0)
        bytes.writeInt32BE(TX_FEE_BUMP_INNER_FAILED, 8)
        bytes.writeBigInt64BE(BigInt(0), 44)
        bytes.writeInt32BE(code, 52)
        return bytes.toString("base64")
      }
      // answered by stellar-core v30.0.0 for a fee source that does not exist, and for one without the balance
      expect(yield* reasonOf(resultXdr(TX_NO_ACCOUNT, BigInt(200)))).toStrictEqual({
        _tag: "Refused",
        code: "txNoAccount",
        operations: []
      })
      expect(yield* reasonOf(resultXdr(TX_INSUFFICIENT_BALANCE, BigInt(200)))).toStrictEqual({
        _tag: "InsufficientFunds"
      })
      // and for a wrapped transaction whose source account does not exist
      expect(yield* reasonOf(innerResultXdr(TX_NO_ACCOUNT))).toStrictEqual({
        _tag: "Refused",
        code: "txNoAccount",
        operations: [],
        inner: true
      })
      expect(yield* reasonOf(innerResultXdr(TX_BAD_AUTH))).toStrictEqual({
        _tag: "Refused",
        code: "txBadAuth",
        operations: [],
        inner: true
      })
    }))

  it.effect("drops a result code the schemas do not list instead of failing", () =>
    Effect.gen(function*() {
      const decoded = (code: string, operations: ReadonlyArray<string>) => ({
        result: { type: code, results: operations.map((type) => ({ type })) }
      })
      const fromXdr = vi.spyOn(xdr.TransactionResult, "fromXdr")
      fromXdr.mockReturnValueOnce(decoded("txFromTheFuture", []) as never)
      const transaction = yield* broadcast({ sent: { status: "ERROR", errorResultXdr: "AAAA" } })
      expect(transaction.result).toMatchObject({
        _tag: "Failure",
        failure: { reason: { _tag: "Refused", code: undefined, operations: [] } }
      })
      fromXdr.mockReturnValueOnce(decoded("txFailed", ["opFromTheFuture", "opBadAuth"]) as never)
      const operation = yield* broadcast({ sent: { status: "ERROR", errorResultXdr: "AAAA" } })
      expect(operation.result).toMatchObject({
        _tag: "Failure",
        failure: { reason: { _tag: "Refused", code: "txFailed", operations: [undefined, "opBadAuth"] } }
      })
      fromXdr.mockRestore()
    }))
})

describe("StellarRelayer sign of a Soroban invocation", () => {
  const operations = [StellarXdr.fromOperation(INVOCATION)] as const

  it.effect("takes the footprint, the resource fee and the authorization entries of the simulation", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ sequence: 41, simulation: simulation(SOURCE_AUTH) })
      const signed = yield* run((relayer) => relayer.sign({ signer, operations }))
      const transaction = decode(signed.signed)
      // the Soroban inclusion fee of the fake, plus the resource fee
      expect(transaction.fee).toBe("14999")
      expect(transaction.toEnvelope().value.tx.ext.value?.resourceFee).toBe(BigInt(5000))
      expect(authOf(signed.signed)).toStrictEqual([SOURCE_AUTH.toXdr("base64")])
      expect(signed.hash).toBe(`0x${Buffer.from(transaction.hash()).toString("hex")}`)
      expect(keypair.verify(transaction.hash(), transaction.signatures[0].signature.toBytes())).toBe(true)
      expect(calls.slice().sort()).toStrictEqual(["getFeeStats", "getLedgerEntries", "simulateTransaction"])
      const explicit = yield* run((relayer) => relayer.sign({ signer, operations, fees: { fee: BigInt(100) } }))
      expect(decode(explicit.signed).fee).toBe("5100")
    }))

  it.effect("multiplies the resource fee by the layer's resourceFeeMultiplier, or the call's, rounded up", () =>
    Effect.gen(function*() {
      const fees = (signed: string) => {
        const transaction = decode(signed)
        return [transaction.fee, transaction.toEnvelope().value.tx.ext.value?.resourceFee]
      }
      const layered = setup({ sequence: 41, simulation: simulation(SOURCE_AUTH, 5001) }, { resourceFeeMultiplier: 1.5 })
      const margin = yield* layered.run((relayer) => relayer.sign({ signer, operations }))
      // 5001 * 1.5 = 7501.5, on top of the inclusion fee of 9999
      expect(fees(margin.signed)).toStrictEqual(["17501", BigInt(7502)])
      const call = yield* layered.run((relayer) => relayer.sign({ signer, operations, resourceFeeMultiplier: 2 }))
      expect(fees(call.signed)).toStrictEqual(["20001", BigInt(10002)])
      const configured = yield* setup(
        { sequence: 41, simulation: simulation(SOURCE_AUTH) },
        undefined,
        StellarRelayer.layerConfig({ resourceFeeMultiplier: Config.succeed(1.2) })
      ).run((relayer) => relayer.sign({ signer, operations }))
      expect(fees(configured.signed)).toStrictEqual(["15999", BigInt(6000)])
    }))

  it.effect("fails with a StellarSignerError on a resourceFeeMultiplier below 1", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ sequence: 41, simulation: simulation(SOURCE_AUTH) })
      for (const resourceFeeMultiplier of [0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const error = yield* Effect.flip(run((relayer) => relayer.sign({ signer, operations, resourceFeeMultiplier })))
        expect(error._tag).toBe("StellarSignerError")
        expect(String(error.cause)).toContain("resourceFeeMultiplier")
      }
      expect(calls).toStrictEqual([])
    }))

  it.effect("keeps the authorization entries the operation comes with", () =>
    Effect.gen(function*() {
      const authorized = withAuth([ADDRESS_AUTH])
      const signed = yield* setup({ sequence: 41, simulation: simulation(SOURCE_AUTH) }).run((relayer) =>
        relayer.sign({ signer, operations: [StellarXdr.fromOperation(authorized)] })
      )
      expect(authOf(signed.signed)).toStrictEqual([ADDRESS_AUTH.toXdr("base64")])
    }))

  it.effect("fails on a failed simulation and on an entry another address must sign", () =>
    Effect.gen(function*() {
      const failed = yield* Effect.flip(
        setup({ sequence: 41, simulation: { error: "HostError", latestLedger: BigInt(100) } }).run((relayer) =>
          relayer.sign({ signer, operations })
        )
      )
      expect(failed).toMatchObject({
        _tag: "StellarSimulationError",
        reason: { _tag: "SimulationFailed", error: "HostError" }
      })
      expect(failed.cause).toStrictEqual(new Error("simulateTransaction answered HostError"))
      const foreign = yield* Effect.flip(
        setup({ sequence: 41, simulation: simulation(ADDRESS_AUTH) }).run((relayer) =>
          relayer.sign({ signer, operations })
        )
      )
      expect(foreign).toMatchObject({ _tag: "StellarSimulationError", reason: { _tag: "UnsupportedAuth" } })
      expect(foreign.cause).toStrictEqual(
        new Error(
          `no signer covers the authorization entry of ${Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey()}`
        )
      )
    }))

  it.effect("signs the address entries of the signers like authorizeEntry and simulates again", () =>
    Effect.gen(function*() {
      const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2))
      const cosigner = StellarSigner.fromHashSigner({
        address: StellarAccountAddress.make(owner.publicKey()),
        signHash: (hash) => Effect.succeed(new Uint8Array(owner.sign(Buffer.from(hash.slice(2), "hex"))))
      })
      const { calls, run } = setup({
        sequence: 41,
        simulation: {
          ...simulation(SOURCE_AUTH),
          results: [{
            auth: [SOURCE_AUTH.toXdr("base64"), ADDRESS_AUTH.toXdr("base64")],
            xdr: xdr.ScVal.scvVoid().toXdr("base64")
          }]
        }
      })
      const signed = yield* run((relayer) =>
        relayer.sign({ signer, cosigners: [cosigner], operations, maxLedger: BigInt(160) })
      )
      const expected = yield* Effect.promise(() => authorizeEntry(ADDRESS_AUTH, owner, 160, Networks.TESTNET))
      expect(authOf(signed.signed)).toStrictEqual([SOURCE_AUTH.toXdr("base64"), expected.toXdr("base64")])
      expect(expected.credentials.type === "sorobanCredentialsAddress" && expected.credentials.address)
        .toMatchObject({ signatureExpirationLedger: 160 })
      expect(calls.filter((call) => call === "simulateTransaction")).toHaveLength(2)
      // the cosigner is the source of no operation: its signature of the transaction would be extra
      expect(decode(signed.signed).signatures.map((signature) => signature.hint.toBytes())).toStrictEqual([
        keypair.signatureHint()
      ])
    }))

  it.effect("calls signAuthEntry on its signer, so that a method reading `this` signs", () =>
    Effect.gen(function*() {
      const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2))
      const inner = StellarSigner.fromHashSigner({
        address: StellarAccountAddress.make(owner.publicKey()),
        signHash: (hash) => Effect.succeed(new Uint8Array(owner.sign(Buffer.from(hash.slice(2), "hex"))))
      })
      const cosigner: StellarSigner.StellarSigner & { readonly inner: StellarSigner.StellarSigner } = {
        inner,
        address: inner.address,
        signTransaction: inner.signTransaction,
        signAuthEntry(options) {
          return this.inner.signAuthEntry?.(options) ?? Effect.die("no signAuthEntry")
        }
      }
      const { run } = setup({ sequence: 41, simulation: simulation(ADDRESS_AUTH) })
      const signed = yield* run((relayer) =>
        relayer.sign({ signer, cosigners: [cosigner], operations, maxLedger: BigInt(160) })
      )
      const expected = yield* Effect.promise(() => authorizeEntry(ADDRESS_AUTH, owner, 160, Networks.TESTNET))
      expect(authOf(signed.signed)).toStrictEqual([expected.toXdr("base64")])
    }))

  it.effect("applies resourceFeeMultiplier to the resource fee of the simulation after signing address entries", () =>
    Effect.gen(function*() {
      const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2))
      const cosigner = StellarSigner.fromHashSigner({
        address: StellarAccountAddress.make(owner.publicKey()),
        signHash: (hash) => Effect.succeed(new Uint8Array(owner.sign(Buffer.from(hash.slice(2), "hex"))))
      })
      const signed = yield* setup({
        sequence: 41,
        simulation: simulation(ADDRESS_AUTH),
        resimulation: simulation(ADDRESS_AUTH, 6001)
      }).run((relayer) => relayer.sign({ signer, cosigners: [cosigner], operations, resourceFeeMultiplier: 1.5 }))
      const transaction = decode(signed.signed)
      // 6001 * 1.5 = 9001.5, on top of the inclusion fee of 9999
      expect(transaction.toEnvelope().value.tx.ext.value?.resourceFee).toBe(BigInt(9002))
      expect(transaction.fee).toBe("19001")
    }))

  it.effect("fails on an address entry of a signer without signAuthEntry or of no signer", () =>
    Effect.gen(function*() {
      const owner = StellarAccountAddress.make(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey())
      const sign = (cosigners: ReadonlyArray<StellarSigner.StellarSigner>, entry = ADDRESS_AUTH) =>
        Effect.flip(
          setup({ sequence: 41, simulation: simulation(entry) }).run((relayer) =>
            relayer.sign({ signer, cosigners, operations })
          )
        )
      const unsupported = { _tag: "StellarSimulationError", reason: { _tag: "UnsupportedAuth" } }
      expect(yield* sign([{ address: owner, signTransaction: () => Effect.die("signed") }])).toMatchObject(unsupported)
      const wrong = StellarSigner.fromHashSigner({
        address: owner,
        signHash: (hash) => Effect.succeed(new Uint8Array(keypair.sign(Buffer.from(hash.slice(2), "hex"))))
      })
      expect(yield* sign([wrong])).toMatchObject({ _tag: "StellarSignerError" })
      // address-bound credentials (CAP-71) are not signed
      const bound = authEntry(xdr.SorobanCredentials.sorobanCredentialsAddressV2(ADDRESS_CREDENTIALS))
      const unbound = yield* sign([signer], bound)
      expect(unbound).toMatchObject(unsupported)
      expect(unbound.cause).toStrictEqual(
        new Error("no signer covers the authorization entry of sorobanCredentialsAddressV2")
      )
    }))

  it.effect("fails before signing when the simulation asks to restore archived entries", () =>
    Effect.gen(function*() {
      const restorePreamble = { transactionData: "AAAA", minResourceFee: BigInt(700) }
      const archived = yield* Effect.flip(
        setup({ sequence: 41, simulation: { ...simulation(SOURCE_AUTH), restorePreamble } }).run((relayer) =>
          relayer.sign({ signer: { address: ADDRESS, signTransaction: () => Effect.die("signed") }, operations })
        )
      )
      expect(archived).toMatchObject({
        _tag: "StellarSimulationError",
        reason: { _tag: "RestoreRequired", ...restorePreamble }
      })
      expect(archived.cause).toStrictEqual(new Error("simulateTransaction answered a restorePreamble of 700 stroops"))
    }))
})

describe("StellarRelayer feeBump", () => {
  const payer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4))
  const sponsor = StellarSigner.fromHashSigner({
    address: StellarAccountAddress.make(payer.publicKey()),
    signHash: (hash) => Effect.succeed(new Uint8Array(payer.sign(Buffer.from(hash.slice(2), "hex"))))
  })
  const bump = (
    node: Node,
    inner: {
      readonly operations: readonly [StellarXdr.StellarOperationXdr, ...Array<StellarXdr.StellarOperationXdr>]
      readonly fee: number
    }
  ) =>
    Effect.gen(function*() {
      const { calls, run } = setup({ sequence: 41, ...node })
      const signed = yield* run((relayer) =>
        relayer.sign({ signer, operations: inner.operations, fees: { fee: BigInt(inner.fee) } })
      )
      calls.length = 0
      return { calls, run, signed }
    })

  it.effect("wraps a signed transaction and prices the bump from the fee statistics", () =>
    Effect.gen(function*() {
      const { calls, run, signed } = yield* bump({ p90: 5000 }, { operations: [PAYMENT, PAYMENT], fee: 100 })
      const bumped = yield* run((relayer) => relayer.feeBump({ signer: sponsor, signed: signed.signed }))
      const transaction = TransactionBuilder.fromXdr(bumped.signed, Networks.TESTNET)
      if (!(transaction instanceof FeeBumpTransaction)) throw new Error("not a fee bump")
      expect(bumped.hash).toBe(`0x${Buffer.from(transaction.hash()).toString("hex")}`)
      expect(bumped.hash).not.toBe(signed.hash)
      expect([bumped.sequence, bumped.maxLedger]).toStrictEqual([signed.sequence, signed.maxLedger])
      expect(transaction.feeSource).toBe(payer.publicKey())
      // 5000 stroops for each of the two operations and for the fee bump
      expect(transaction.fee).toBe("15000")
      expect(`0x${Buffer.from(transaction.innerTransaction.hash()).toString("hex")}`).toBe(signed.hash)
      expect(payer.verify(transaction.hash(), transaction.signatures[0].signature.toBytes())).toBe(true)
      expect(calls).toStrictEqual(["getFeeStats"])
    }))

  it.effect("offers at least the fee of the inner transaction, and keeps an explicit fee", () =>
    Effect.gen(function*() {
      const { calls, run, signed } = yield* bump({}, { operations: [PAYMENT], fee: 700 })
      const bumped = yield* run((relayer) => relayer.feeBump({ signer: sponsor, signed: signed.signed }))
      expect(TransactionBuilder.fromXdr(bumped.signed, Networks.TESTNET).fee).toBe("1400")
      calls.length = 0
      const explicit = yield* run((relayer) =>
        relayer.feeBump({ signer: sponsor, signed: signed.signed, fees: { fee: BigInt(900) } })
      )
      expect(TransactionBuilder.fromXdr(explicit.signed, Networks.TESTNET).fee).toBe("1800")
      expect(calls).toStrictEqual([])
    }))

  it.effect("reports a maxLedger of 0 for an inner transaction without ledger bounds", () =>
    Effect.gen(function*() {
      const unbounded = new TransactionBuilder(new Account(ADDRESS, "41"), {
        fee: "100",
        networkPassphrase: Networks.TESTNET
      }).addOperation(xdr.Operation.fromXdr(PAYMENT, "base64")).setTimeout(0).build()
      unbounded.sign(keypair)
      const bumped = yield* setup({}).run((relayer) =>
        relayer.feeBump({
          signer: sponsor,
          signed: StellarXdr.StellarTransactionEnvelopeXdr.make(unbounded.toEnvelope().toXdr("base64"))
        })
      )
      expect([bumped.sequence, bumped.maxLedger]).toStrictEqual([BigInt(42), BigInt(0)])
    }))

  it.effect("adds the resource fee of a Soroban invocation once", () =>
    Effect.gen(function*() {
      const { run, signed } = yield* bump({ simulation: simulation(SOURCE_AUTH) }, {
        operations: [StellarXdr.fromOperation(INVOCATION)],
        fee: 100
      })
      const bumped = yield* run((relayer) => relayer.feeBump({ signer: sponsor, signed: signed.signed }))
      // the Soroban inclusion fee of the fake for the invocation and for the fee bump, plus the resource fee
      expect(TransactionBuilder.fromXdr(bumped.signed, Networks.TESTNET).fee).toBe("24998")
    }))

  it.effect("fails with a StellarSignerError on a fee below the inner one, a fee bump and a broken envelope", () =>
    Effect.gen(function*() {
      const { run, signed } = yield* bump({}, { operations: [PAYMENT], fee: 700 })
      const low = yield* Effect.flip(
        run((relayer) => relayer.feeBump({ signer: sponsor, signed: signed.signed, fees: { fee: BigInt(100) } }))
      )
      expect(low._tag).toBe("StellarSignerError")
      const bumped = yield* run((relayer) => relayer.feeBump({ signer: sponsor, signed: signed.signed }))
      const twice = yield* Effect.flip(run((relayer) => relayer.feeBump({ signer: sponsor, signed: bumped.signed })))
      expect(String(twice.cause)).toContain("already a fee bump")
      const broken = yield* Effect.flip(
        run((relayer) =>
          relayer.feeBump({ signer: sponsor, signed: "not XDR" as StellarXdr.StellarTransactionEnvelopeXdr })
        )
      )
      expect(broken._tag).toBe("StellarSignerError")
    }))
})

describe("StellarRelayer sign through a channel", () => {
  const other = (seed: number) => {
    const pair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, seed))
    const address = StellarAccountAddress.make(pair.publicKey())
    return {
      address,
      hint: Buffer.from(pair.signatureHint()).toString("hex"),
      signer: StellarSigner.fromHashSigner({
        address,
        signHash: (hash) => Effect.succeed(new Uint8Array(pair.sign(Buffer.from(hash.slice(2), "hex"))))
      })
    }
  }
  const channel = other(5)
  const third = other(6)
  const hints = (signed: string) =>
    decode(signed).signatures.map((signature) => Buffer.from(signature.hint.toBytes()).toString("hex"))

  it.effect("uses the channel as the source and the signer as the source of the operations", () =>
    Effect.gen(function*() {
      const { read, run } = setup({ sequence: 41 })
      const sourced = StellarXdr.fromOperation(Operation.payment({
        destination: ADDRESS,
        asset: Asset.native(),
        amount: "1",
        source: third.address
      }))
      const signed = yield* run((relayer) =>
        relayer.sign({ signer, channel: channel.signer, operations: [PAYMENT, sourced] })
      )
      const transaction = decode(signed.signed)
      expect(transaction.source).toBe(channel.address)
      // the sequence number of the channel, the only account read
      expect([transaction.sequence, signed.sequence]).toStrictEqual(["42", BigInt(42)])
      expect(read).toStrictEqual([accountKey(channel.address).toXdr("base64")])
      expect(transaction.operations.map((operation) => operation.source)).toStrictEqual([ADDRESS, third.address])
      expect(hints(signed.signed)).toStrictEqual([channel.hint, Buffer.from(keypair.signatureHint()).toString("hex")])
    }))

  it.effect("leaves the operations without a source and adds the cosigners without a channel", () =>
    Effect.gen(function*() {
      const signed = yield* setup({ sequence: 41 }).run((relayer) =>
        relayer.sign({ signer, operations: [PAYMENT], cosigners: [third.signer, channel.signer] })
      )
      expect(decode(signed.signed).operations[0].source).toBeUndefined()
      expect(hints(signed.signed)).toStrictEqual([
        Buffer.from(keypair.signatureHint()).toString("hex"),
        third.hint,
        channel.hint
      ])
    }))

  it("createSponsoredAccount opens the sponsorship, creates the account and closes it", () => {
    const operations = StellarRelayer.createSponsoredAccount({ sponsor: ADDRESS, account: third.address }).map((
      operation
    ) => Operation.fromXdrObject(xdr.Operation.fromXdr(operation, "base64")))
    expect(operations).toMatchObject([
      { type: "beginSponsoringFutureReserves", source: ADDRESS, sponsoredId: third.address },
      { type: "createAccount", source: ADDRESS, destination: third.address, startingBalance: "0.0000000" },
      { type: "endSponsoringFutureReserves", source: third.address }
    ])
  })
})

describe("StellarRelayer estimateFees", () => {
  const operations = [StellarXdr.fromOperation(INVOCATION)] as const
  const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2))
  const cosigner = StellarSigner.fromHashSigner({
    address: StellarAccountAddress.make(owner.publicKey()),
    signHash: (hash) => Effect.succeed(new Uint8Array(owner.sign(Buffer.from(hash.slice(2), "hex"))))
  })
  const position = { sequence: BigInt(42), maxLedger: BigInt(160) }

  it.effect("returns the inclusion fee of classic operations without a simulation or the account", () =>
    Effect.gen(function*() {
      // the account does not exist
      const { calls, run } = setup({ p90: 5000 })
      expect(yield* run((relayer) => relayer.estimateFees({ address: ADDRESS, operations: [PAYMENT, PAYMENT] })))
        .toStrictEqual({ fee: BigInt(5000) })
      expect(calls).toStrictEqual(["getFeeStats"])
      const custom = setup({ p90: 5000 }, { fees: (estimate) => ({ fee: estimate.p90 * BigInt(2) }) })
      expect(yield* custom.run((relayer) => relayer.estimateFees({ signer, operations: [PAYMENT] })))
        .toStrictEqual({ fee: BigInt(10000) })
    }))

  it.effect("returns the Soroban inclusion fee and the simulated resources, entries unsigned", () =>
    Effect.gen(function*() {
      const node = { simulation: simulation(ADDRESS_AUTH, 5001) }
      const { calls, run, simulated } = setup(node, { resourceFeeMultiplier: 1.5 })
      const fees = yield* run((relayer) => relayer.estimateFees({ address: ADDRESS, operations }))
      const data = xdr.SorobanTransactionData.fromXdr(fees.soroban?.transactionData ?? "", "base64")
      // 5001 * 1.5 = 7501.5, rounded up
      expect(data.resourceFee).toBe(BigInt(7502))
      expect(fees).toStrictEqual({
        fee: BigInt(9999),
        soroban: {
          transactionData: data.toXdr("base64"),
          resourceFee: BigInt(7502),
          auth: [ADDRESS_AUTH.toXdr("base64")]
        }
      })
      // neither the account nor its sequence number is read
      expect(calls.slice().sort()).toStrictEqual(["getFeeStats", "simulateTransaction"])
      expect(decode(simulated[0] ?? "")).toMatchObject({ source: ADDRESS, signatures: [] })
      const call = yield* run((relayer) =>
        relayer.estimateFees({ address: ADDRESS, operations, resourceFeeMultiplier: 2 })
      )
      expect(call.soroban?.resourceFee).toBe(BigInt(10002))
    }))

  it.effect("simulates from the channel, with the address as the source of the operations", () =>
    Effect.gen(function*() {
      const channel = StellarAccountAddress.make(Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey())
      const { run, simulated } = setup({ simulation: simulation(SOURCE_AUTH) })
      yield* run((relayer) => relayer.estimateFees({ address: ADDRESS, channel: { address: channel }, operations }))
      const transaction = decode(simulated[0] ?? "")
      expect([transaction.source, transaction.operations[0]?.source]).toStrictEqual([channel, ADDRESS])
    }))

  it.effect("fails like sign on a failed simulation, archived entries and a wrong option", () =>
    Effect.gen(function*() {
      const estimate = (node: Node, options: { readonly resourceFeeMultiplier?: number } = {}) =>
        Effect.flip(setup(node).run((relayer) => relayer.estimateFees({ address: ADDRESS, operations, ...options })))
      expect(yield* estimate({ simulation: { error: "HostError", latestLedger: BigInt(100) } })).toMatchObject({
        _tag: "StellarSimulationError",
        reason: { _tag: "SimulationFailed", error: "HostError" }
      })
      const restorePreamble = { transactionData: "AAAA", minResourceFee: BigInt(700) }
      expect(yield* estimate({ simulation: { ...simulation(SOURCE_AUTH), restorePreamble } })).toMatchObject({
        _tag: "StellarSimulationError",
        reason: { _tag: "RestoreRequired", ...restorePreamble }
      })
      expect(yield* estimate({ simulation: simulation(SOURCE_AUTH) }, { resourceFeeMultiplier: 0.5 }))
        .toMatchObject({ _tag: "StellarSignerError" })
      const broken = yield* Effect.flip(
        setup({}).run((relayer) =>
          relayer.estimateFees({ address: ADDRESS, operations: ["not XDR" as StellarXdr.StellarOperationXdr] })
        )
      )
      expect(broken._tag).toBe("StellarSignerError")
    }))

  it.effect("fails with UnsupportedAuth on an entry no given signer covers, and not from an address", () =>
    Effect.gen(function*() {
      const { run } = setup({ simulation: simulation(ADDRESS_AUTH) })
      expect(yield* Effect.flip(run((relayer) => relayer.estimateFees({ signer, operations })))).toMatchObject({
        _tag: "StellarSimulationError",
        reason: { _tag: "UnsupportedAuth" }
      })
      const covered = yield* run((relayer) => relayer.estimateFees({ signer, cosigners: [cosigner], operations }))
      expect(covered.soroban?.auth).toStrictEqual([ADDRESS_AUTH.toXdr("base64")])
    }))

  it.effect("returns no entry for an operation that comes with its own", () =>
    Effect.gen(function*() {
      const fees = yield* setup({ simulation: simulation(SOURCE_AUTH) }).run((relayer) =>
        relayer.estimateFees({ signer, operations: [StellarXdr.fromOperation(withAuth([ADDRESS_AUTH]))] })
      )
      expect(fees.soroban?.auth).toStrictEqual([])
    }))

  it.effect("sign with the estimated fees, a sequence and maxLedger sends no request and signs the same bytes", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ sequence: 41, simulation: simulation(SOURCE_AUTH, 5001) }, {
        resourceFeeMultiplier: 1.5
      })
      const direct = yield* run((relayer) => relayer.sign({ signer, operations, ...position }))
      const fees = yield* run((relayer) => relayer.estimateFees({ address: ADDRESS, operations }))
      calls.length = 0
      const signed = yield* run((relayer) => relayer.sign({ signer, operations, ...position, fees }))
      expect(calls).toStrictEqual([])
      expect(signed).toStrictEqual(direct)
      const transaction = decode(signed.signed)
      // the margin of the estimate is not applied a second time
      expect([transaction.fee, transaction.toEnvelope().value.tx.ext.value?.resourceFee]).toStrictEqual([
        "17501",
        BigInt(7502)
      ])
      // without `maxLedger`, the latest ledger is the only read
      const dated = yield* run((relayer) => relayer.sign({ signer, operations, sequence: BigInt(42), fees }))
      expect(calls).toStrictEqual(["getLedgerEntries"])
      expect(dated).toStrictEqual(direct)
    }))

  it.effect("sign signs the estimated address entries up to maxLedger without simulating", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ simulation: simulation(ADDRESS_AUTH) })
      const fees = yield* run((relayer) => relayer.estimateFees({ signer, cosigners: [cosigner], operations }))
      calls.length = 0
      const sign = (maxLedger: number) =>
        run((relayer) =>
          relayer.sign({
            signer,
            cosigners: [cosigner],
            operations,
            sequence: BigInt(42),
            maxLedger: BigInt(maxLedger),
            fees
          })
        )
      const signed = yield* sign(160)
      const expected = yield* Effect.promise(() => authorizeEntry(ADDRESS_AUTH, owner, 160, Networks.TESTNET))
      expect(authOf(signed.signed)).toStrictEqual([expected.toXdr("base64")])
      expect(decode(signed.signed).signatures.map((signature) => signature.hint.toBytes())).toStrictEqual([
        keypair.signatureHint()
      ])
      // after an expiry, the same estimate is signed again with a later validity
      const again = yield* sign(220)
      const later = yield* Effect.promise(() => authorizeEntry(ADDRESS_AUTH, owner, 220, Networks.TESTNET))
      expect(authOf(again.signed)).toStrictEqual([later.toXdr("base64")])
      expect(calls).toStrictEqual([])
    }))

  it.effect("sign keeps the entries of the operation and fails on entries it cannot use", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({ simulation: simulation(SOURCE_AUTH) })
      const own = [StellarXdr.fromOperation(withAuth([ADDRESS_AUTH]))] as const
      const fees = yield* run((relayer) => relayer.estimateFees({ signer, operations: own }))
      calls.length = 0
      const kept = yield* run((relayer) => relayer.sign({ signer, operations: own, ...position, fees }))
      expect(authOf(kept.signed)).toStrictEqual([ADDRESS_AUTH.toXdr("base64")])
      expect(calls).toStrictEqual([])
      const foreign = { ...fees, soroban: { ...fees.soroban!, auth: [ADDRESS_AUTH.toXdr("base64")] } }
      expect(yield* Effect.flip(run((relayer) => relayer.sign({ signer, operations, ...position, fees: foreign }))))
        .toMatchObject({ _tag: "StellarSimulationError", reason: { _tag: "UnsupportedAuth" } })
      const broken = { ...fees, soroban: { ...fees.soroban!, auth: ["not XDR"] } }
      expect(yield* Effect.flip(run((relayer) => relayer.sign({ signer, operations, ...position, fees: broken }))))
        .toMatchObject({ _tag: "StellarSignerError" })
      const classic = yield* Effect.flip(
        run((relayer) => relayer.sign({ signer, operations: [PAYMENT], ...position, fees }))
      )
      expect(String(classic.cause)).toContain("fees.soroban")
    }))
})

describe("StellarRelayer feeBump of a queued transaction", () => {
  const payer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4))
  const sponsor = StellarSigner.fromHashSigner({
    address: StellarAccountAddress.make(payer.publicKey()),
    signHash: (hash) => Effect.succeed(new Uint8Array(payer.sign(Buffer.from(hash.slice(2), "hex"))))
  })
  const feeOf = (signed: string) => TransactionBuilder.fromXdr(signed, Networks.TESTNET).fee
  const position = { sequence: BigInt(42), maxLedger: BigInt(160) }

  it.effect("offers 10 times the inclusion fee per operation of the envelope it replaces", () =>
    Effect.gen(function*() {
      const { run } = setup({})
      const { signed } = yield* run((relayer) =>
        relayer.sign({ signer, operations: [PAYMENT, PAYMENT], ...position, fees: { fee: BigInt(150) } })
      )
      // without `replaces`: the fee of the inner transaction
      const plain = yield* run((relayer) => relayer.feeBump({ signer: sponsor, signed }))
      expect(feeOf(plain.signed)).toBe("450")
      // 1500 stroops for each of the two operations and for the fee bump
      const first = yield* run((relayer) => relayer.feeBump({ signer: sponsor, signed, replaces: signed }))
      expect(feeOf(first.signed)).toBe("4500")
      // the queued fee bump pays 1500 stroops for each of its three operations
      const second = yield* run((relayer) => relayer.feeBump({ signer: sponsor, signed, replaces: first.signed }))
      expect(feeOf(second.signed)).toBe("45000")
      expect([second.sequence, second.maxLedger]).toStrictEqual([BigInt(42), BigInt(160)])
    }))

  it.effect("keeps a higher fee of the strategy, and leaves the resource fee out of the comparison", () =>
    Effect.gen(function*() {
      const surge = setup({ p90: 5000 })
      const payment = yield* surge.run((relayer) =>
        relayer.sign({ signer, operations: [PAYMENT], ...position, fees: { fee: BigInt(100) } })
      )
      const priced = yield* surge.run((relayer) =>
        relayer.feeBump({ signer: sponsor, signed: payment.signed, replaces: payment.signed })
      )
      expect(feeOf(priced.signed)).toBe("10000")
      const { run } = setup({ simulation: simulation(SOURCE_AUTH) })
      const invocation = yield* run((relayer) =>
        relayer.sign({
          signer,
          operations: [StellarXdr.fromOperation(INVOCATION)],
          ...position,
          fees: { fee: BigInt(2000) }
        })
      )
      const bumped = yield* run((relayer) =>
        relayer.feeBump({ signer: sponsor, signed: invocation.signed, replaces: invocation.signed })
      )
      // 20000 stroops for the invocation and for the fee bump, plus the resource fee once
      expect(feeOf(bumped.signed)).toBe("45000")
    }))

  it.effect("fails with a StellarSignerError on fees too low to replace and on another transaction", () =>
    Effect.gen(function*() {
      const { calls, run } = setup({})
      const sign = (sequence: number) =>
        run((relayer) =>
          relayer.sign({
            signer,
            operations: [PAYMENT],
            sequence: BigInt(sequence),
            maxLedger: BigInt(160),
            fees: { fee: BigInt(100) }
          })
        )
      const { signed } = yield* sign(42)
      const bump = (fee: number, replaces = signed) =>
        run((relayer) => relayer.feeBump({ signer: sponsor, signed, replaces, fees: { fee: BigInt(fee) } }))
      expect(String((yield* Effect.flip(bump(999))).cause)).toContain("below the 1000")
      expect(feeOf((yield* bump(1000)).signed)).toBe("2000")
      const other = yield* Effect.flip(bump(1000, (yield* sign(43)).signed))
      expect(String(other.cause)).toContain("does not hold the transaction")
      expect(calls).toStrictEqual([])
    }))
})

describe("StellarRelayer fetchSequence", () => {
  it.effect("reads the sequence number of the account and the ledger it was read at", () =>
    Effect.gen(function*() {
      const { read, run } = setup({ sequence: 41 })
      expect(yield* run((relayer) => relayer.fetchSequence({ address: ADDRESS }))).toStrictEqual({
        sequence: BigInt(41),
        ledger: BigInt(100)
      })
      expect(read).toStrictEqual([accountKey(ADDRESS).toXdr("base64")])
      expect(yield* setup({}).run((relayer) => relayer.fetchSequence({ address: ADDRESS }))).toStrictEqual({
        sequence: undefined,
        ledger: BigInt(100)
      })
    }))
})
