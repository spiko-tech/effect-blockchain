import * as Submission from "@effect-blockchain/core/Submission"
import type * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import type * as Option from "effect/Option"
import { describe, expect, it } from "tstyche"

interface RpcError {
  readonly _tag: "RpcError"
}
interface Rpc {
  readonly _: unique symbol
}
interface Intent {
  readonly to: string
}

// EVM: a nonce, and two fees per gas
type Hex = `0x${string}`
interface NonceAttempt extends Submission.Attempt<Hex, Hex> {
  readonly nonce: bigint
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
}
interface GasPrepared {
  readonly gas: bigint
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
}
type EvmLike = Submission.Submission<Intent, GasPrepared, NonceAttempt, Hex, undefined, RpcError, Rpc>

// Solana: no sequence, an expiry by block height
interface BlockhashAttempt extends Submission.Attempt<string, string> {
  readonly lastValidBlockHeight: bigint
  readonly computeUnitPrice: bigint
}
interface ComputePrepared {
  readonly computeUnitLimit: number
  readonly computeUnitPrice: bigint
}
type SolanaFailure = string | { readonly InstructionError: readonly [number, unknown] }
type SolanaLike = Submission.Submission<Intent, ComputePrepared, BlockhashAttempt, string, SolanaFailure, RpcError, Rpc>

// Stellar: a sequence number, an expiry by ledger
interface LedgerAttempt extends Submission.Attempt<Hex, string> {
  readonly sequence: bigint
  readonly maxLedger: bigint
  readonly fee: bigint
}
interface StellarFailure {
  readonly code: string | undefined
  readonly operations: ReadonlyArray<string | undefined>
}
type StellarLike = Submission.Submission<
  Intent,
  { readonly fee: bigint },
  LedgerAttempt,
  Hex,
  StellarFailure | undefined,
  RpcError,
  Rpc
>

// Starknet: a nonce, a structured payload and a tip
interface ResourceAttempt
  extends Submission.Attempt<Hex, { readonly type: "INVOKE"; readonly signature: ReadonlyArray<string> }>
{
  readonly nonce: bigint
  readonly tip: bigint
}
type StarknetLike = Submission.Submission<
  Intent,
  { readonly tip: bigint },
  ResourceAttempt,
  Hex,
  string | undefined,
  RpcError,
  Rpc
>

declare const evm: EvmLike
declare const solana: SolanaLike
declare const stellar: StellarLike
declare const starknet: StarknetLike
declare const intent: Intent
declare const policy: Submission.Policy

// what a caller generic in the chain runs: every step, with the types of the adapter it is given
const drive = <I, P, A extends Submission.Attempt<Hash, unknown>, Hash, Reason, E, R>(
  submission: Submission.Submission<I, P, A, Hash, Reason, E, R>,
  intent: I
) =>
  Effect.gen(function*() {
    const prepared = yield* submission.prepare(intent)
    const lane = submission.lane(intent)
    const sequence = lane._tag === "None" ? undefined : yield* lane.floor
    const first = yield* submission.sign({ intent, prepared, sequence, previous: [] })
    yield* submission.broadcast(first)
    const observation = yield* submission.observe({ intent, attempts: [first], sequence })
    const second = yield* submission.replace({ intent, prepared, attempts: [first], policy })
    return { observation, landed: Submission.landed(observation, [first, second]) }
  })

describe("Submission", () => {
  it("drives an adapter of every chain shape", () => {
    expect(drive(evm, intent)).type.toBe<
      Effect.Effect<
        {
          observation: Submission.Observation<Hex, undefined>
          landed: Option.Option<NonceAttempt>
        },
        RpcError | Submission.Unreplaceable,
        Rpc
      >
    >()
    expect(drive(solana, intent)).type.toBe<
      Effect.Effect<
        {
          observation: Submission.Observation<string, SolanaFailure>
          landed: Option.Option<BlockhashAttempt>
        },
        RpcError | Submission.Unreplaceable,
        Rpc
      >
    >()
    expect(drive(stellar, intent)).type.toBe<
      Effect.Effect<
        {
          observation: Submission.Observation<Hex, StellarFailure | undefined>
          landed: Option.Option<LedgerAttempt>
        },
        RpcError | Submission.Unreplaceable,
        Rpc
      >
    >()
    expect(drive(starknet, intent)).type.toBe<
      Effect.Effect<
        {
          observation: Submission.Observation<Hex, string | undefined>
          landed: Option.Option<ResourceAttempt>
        },
        RpcError | Submission.Unreplaceable,
        Rpc
      >
    >()
  })

  it("sign takes the allocated sequence and the earlier attempts", () => {
    expect(evm.sign).type.toBe<
      (options: {
        readonly intent: Intent
        readonly prepared: GasPrepared
        readonly sequence: bigint | undefined
        readonly previous: ReadonlyArray<NonceAttempt>
      }) => Effect.Effect<NonceAttempt, RpcError, Rpc>
    >()
    expect(solana.sign).type.not.toBeCallableWith({
      intent,
      prepared: { computeUnitLimit: 1, computeUnitPrice: BigInt(1) },
      sequence: undefined
    })
  })

  it("observe and replace take at least one attempt", () => {
    expect<Parameters<StellarLike["observe"]>[0]["attempts"]>().type.toBe<Arr.NonEmptyReadonlyArray<LedgerAttempt>>()
    expect(stellar.replace).type.not.toBeCallableWith({ intent, prepared: { fee: BigInt(1) }, attempts: [], policy })
    expect(stellar.replace).type.toBe<
      (options: {
        readonly intent: Intent
        readonly prepared: { readonly fee: bigint }
        readonly attempts: Arr.NonEmptyReadonlyArray<LedgerAttempt>
        readonly policy: Submission.Policy
      }) => Effect.Effect<LedgerAttempt, Submission.Unreplaceable | RpcError, Rpc>
    >()
  })

  it("lane carries the errors and requirements of the adapter", () => {
    expect(starknet.lane(intent)).type.toBe<Submission.Lane<RpcError, Rpc>>()
  })

  it("fill is optional, needs a sequence, and takes what replace takes", () => {
    expect(evm.fill).type.toBe<
      | ((options: {
        readonly intent: Intent
        readonly prepared: GasPrepared
        readonly sequence: bigint
        readonly attempts: ReadonlyArray<NonceAttempt>
        readonly policy: Submission.Policy
      }) => Effect.Effect<NonceAttempt, Submission.Unreplaceable | RpcError, Rpc>)
      | undefined
    >()
    const withoutFill = { ...solana, fill: undefined }
    expect(withoutFill).type.toBeAssignableTo<SolanaLike>()
  })

  it("an attempt needs a hash and a signed payload", () => {
    expect<{ readonly signed: string }>().type.not.toBeAssignableTo<Submission.Attempt<string, string>>()
    expect<NonceAttempt>().type.toBeAssignableTo<Submission.Attempt<Hex, unknown>>()
  })

  it("observationOf takes the statuses of a chain that never answers Expired or Pending", () => {
    type NonceStatus =
      | { readonly _tag: "Pending" }
      | { readonly _tag: "Included"; readonly block: bigint }
      | { readonly _tag: "Confirmed"; readonly block: bigint }
      | { readonly _tag: "Failed"; readonly block: bigint; readonly reason: undefined }
      | { readonly _tag: "NotFound" }
    const statuses: ReadonlyArray<{ readonly hash: Hex; readonly status: NonceStatus }> = []
    expect(Submission.observationOf(statuses)).type.toBe<Submission.Observation<Hex, undefined>>()
  })

  it("bumpFee fails with Unreplaceable", () => {
    expect(Submission.bumpFee(BigInt(1), policy)).type.toBe<Effect.Effect<bigint, Submission.Unreplaceable>>()
  })
})
