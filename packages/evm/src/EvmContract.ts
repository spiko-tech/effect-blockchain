/**
 * Calls the functions of a contract from its ABI: typed reads through `eth_call`, simulations through
 * `eth_simulateV1` that decode a revert, and calls for `EvmRelayer.sign`. Declare the ABI `as const` so that function
 * names, arguments and results are inferred. Values are encoded and decoded by viem with its types: an `address` decodes
 * checksummed, as a viem `Address`, and not as a lowercase `EvmAddress`.
 *
 * @example
 * ```ts
 * import type { EvmAddress } from "@effect-blockchain/evm/EvmAddress"
 * import * as EvmContract from "@effect-blockchain/evm/EvmContract"
 * import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
 * import type { EvmSigner } from "@effect-blockchain/evm/EvmSigner"
 * import * as Effect from "effect/Effect"
 *
 * declare const address: EvmAddress
 * declare const signer: EvmSigner
 * declare const to: EvmAddress
 *
 * const erc20 = [
 *   {
 *     type: "function",
 *     name: "balanceOf",
 *     stateMutability: "view",
 *     inputs: [{ name: "owner", type: "address" }],
 *     outputs: [{ name: "", type: "uint256" }]
 *   },
 *   {
 *     type: "function",
 *     name: "transfer",
 *     stateMutability: "nonpayable",
 *     inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }],
 *     outputs: [{ name: "", type: "bool" }]
 *   }
 * ] as const
 *
 * const token = EvmContract.make({ address, abi: erc20 })
 *
 * const program = Effect.gen(function*() {
 *   const relayer = yield* EvmRelayer.EvmRelayer
 *   const balance = yield* token.read({ functionName: "balanceOf", args: [signer.address], blockTag: "latest" })
 *   const call = yield* token.write({ functionName: "transfer", args: [to, balance] })
 *   return yield* relayer.sign({ signer, ...call })
 * })
 * ```
 *
 * @since 0.11.0
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type {
  Abi,
  AbiStateMutability,
  ContractErrorArgs,
  ContractErrorName,
  ContractFunctionArgs,
  ContractFunctionName,
  ContractFunctionReturnType,
  GetValue
} from "viem"
import { decodeErrorResult, decodeFunctionResult, encodeFunctionData } from "viem"
import { EvmAddress } from "./EvmAddress.ts"
import { EvmHexData } from "./EvmHexData.ts"
import * as EvmRpc from "./EvmRpc.ts"

/**
 * The arguments of `functionName` could not be encoded with the ABI: an unknown function, a missing argument or a
 * value out of the range of its type.
 *
 * @since 0.11.0
 * @category reasons
 */
export class EncodeFailed extends Schema.TaggedError<EncodeFailed>()("EncodeFailed", {
  functionName: Schema.String
}) {}

/**
 * `data` does not decode with the ABI: as the result of `functionName`, or as one of its errors when `functionName`
 * is `undefined`.
 *
 * @since 0.11.0
 * @category reasons
 */
export class DecodeFailed extends Schema.TaggedError<DecodeFailed>()("DecodeFailed", {
  functionName: Schema.optional(Schema.String),
  data: EvmHexData
}) {}

/**
 * The simulated call of `functionName` reverted with `data`. `errorName` and `args` are the decoded error, a custom
 * error of the ABI, `Error(string)` or `Panic(uint256)`, and are `undefined` when `data` is empty or its selector is
 * not in the ABI. `error` is the node's message.
 *
 * @since 0.11.0
 * @category reasons
 */
export class Reverted extends Schema.TaggedError<Reverted>()("Reverted", {
  functionName: Schema.String,
  data: EvmHexData,
  errorName: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.Unknown)),
  error: Schema.optional(Schema.String)
}) {}

/**
 * A contract call that failed, for a `reason` matched with `Effect.catchReason`. `cause` is the error of viem's
 * encoder or decoder, when there is one.
 *
 * @since 0.11.0
 * @category errors
 */
export class EvmContractError extends Schema.TaggedError<EvmContractError>()("EvmContractError", {
  reason: Schema.Union([EncodeFailed, DecodeFailed, Reverted]),
  address: EvmAddress,
  cause: Schema.optional(Schema.Defect())
}) {
  /**
   * @since 0.11.0
   */
  override get message(): string {
    const { reason } = this
    const name = reason._tag === "Reverted" && reason.errorName !== undefined ? ` with ${reason.errorName}` : ""
    return `${reason.functionName ?? "revert data"} of ${this.address}: ${reason._tag}${name}`
  }
}

/**
 * The `args` of `functionName`, optional when it takes none.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmContractArgs<
  abi extends Abi,
  mutability extends AbiStateMutability,
  functionName extends ContractFunctionName<abi, mutability>
> = ContractFunctionArgs<abi, mutability, functionName> extends infer args
  ? readonly [] extends args ? { readonly args?: args | undefined } : { readonly args: args }
  : never

/**
 * The function names of the ABI that read state: `view` and `pure`.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmContractReadName<abi extends Abi> = ContractFunctionName<abi, "view" | "pure">

/**
 * The function names of the ABI that change state: `nonpayable` and `payable`.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmContractWriteName<abi extends Abi> = ContractFunctionName<abi, "nonpayable" | "payable">

/**
 * The block a read is made at, passed to `EvmRpc.call`.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmContractReadBlock = { readonly blockTag: EvmRpc.EvmBlockTag }

/**
 * A read of `functionName` from `from` (no sender by default) at an {@link EvmContractReadBlock}.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmContractReadOptions<abi extends Abi, functionName extends EvmContractReadName<abi>> =
  & { readonly functionName: functionName; readonly from?: EvmAddress | undefined }
  & EvmContractArgs<abi, "view" | "pure", functionName>
  & EvmContractReadBlock

/**
 * A simulation of any function of the ABI from `from` (the zero address by default) on top of a block. `value`, in
 * wei, is only accepted by a `payable` function.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmContractSimulateOptions<abi extends Abi, functionName extends ContractFunctionName<abi>> =
  & { readonly functionName: functionName; readonly from?: EvmAddress | undefined }
  & EvmContractArgs<abi, AbiStateMutability, functionName>
  & GetValue<abi, functionName, bigint>
  & EvmRpc.EvmBlockId

/**
 * A call of a state-changing `functionName`. `value`, in wei, is only accepted by a `payable` function.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmContractWriteOptions<abi extends Abi, functionName extends EvmContractWriteName<abi>> =
  & { readonly functionName: functionName }
  & EvmContractArgs<abi, "nonpayable" | "payable", functionName>
  & GetValue<abi, functionName, bigint>

/**
 * The fields of a transaction that call the contract, spread into `EvmRelayer.sign`.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmContractCall {
  readonly to: EvmAddress
  readonly data: EvmHexData
  readonly value?: bigint | undefined
}

/**
 * A decoded revert: a custom error of the ABI, the `Error(string)` of `require` and `revert("...")`, or the
 * `Panic(uint256)` of a failed assertion, an overflow or a division by zero.
 *
 * @since 0.11.0
 * @category models
 */
export type EvmContractRevert<abi extends Abi> =
  | {
    [errorName in ContractErrorName<abi>]: {
      readonly errorName: errorName
      readonly args: ContractErrorArgs<abi, errorName>
    }
  }[ContractErrorName<abi>]
  | { readonly errorName: "Error"; readonly args: readonly [message: string] }
  | { readonly errorName: "Panic"; readonly args: readonly [code: bigint] }

/**
 * The functions of the contract at `address`, typed by `abi`.
 *
 * @since 0.11.0
 * @category models
 */
export interface EvmContract<abi extends Abi> {
  readonly address: EvmAddress
  readonly abi: abi
  /**
   * Reads a `view` or `pure` function with `eth_call` and decodes its result. A call that reverts fails with the
   * `Rejected` {@link EvmRpc.EvmRpcError} of `eth_call`, which does not keep the revert data: use `simulate` to
   * decode it.
   */
  readonly read: <functionName extends EvmContractReadName<abi>>(
    options: EvmContractReadOptions<abi, functionName>
  ) => Effect.Effect<
    ContractFunctionReturnType<abi, "view" | "pure", functionName>,
    EvmContractError | EvmRpc.EvmRpcError,
    EvmRpc.EvmRpc
  >
  /**
   * Runs any function with `eth_simulateV1` without sending a transaction, and decodes its result. A call that
   * reverts fails with a {@link Reverted} reason holding the decoded error, so a write can be checked from the signer's
   * address before `EvmRelayer.sign`. A node without `eth_simulateV1` fails with `Rejected`.
   */
  readonly simulate: <functionName extends ContractFunctionName<abi>>(
    options: EvmContractSimulateOptions<abi, functionName>
  ) => Effect.Effect<
    ContractFunctionReturnType<abi, AbiStateMutability, functionName>,
    EvmContractError | EvmRpc.EvmRpcError,
    EvmRpc.EvmRpc
  >
  /**
   * Encodes a call of a state-changing function as the `to`, `data` and `value` of `EvmRelayer.sign`.
   */
  readonly write: <functionName extends EvmContractWriteName<abi>>(
    options: EvmContractWriteOptions<abi, functionName>
  ) => Effect.Effect<EvmContractCall, EvmContractError>
  /**
   * Decodes revert `data` as an error of the ABI, `Error(string)` or `Panic(uint256)`, as found in the `output` of a
   * reverted trace frame. Empty data or an unknown selector fails with {@link DecodeFailed}.
   */
  readonly decodeRevert: (options: { readonly data: EvmHexData }) => Effect.Effect<
    EvmContractRevert<abi>,
    EvmContractError
  >
}

// the type parameters of `EvmContract` only narrow its signatures: the implementation works on any ABI
interface Untyped {
  readonly functionName: string
  readonly args?: ReadonlyArray<unknown> | undefined
}

/**
 * Builds the contract at `address` from its `abi`. A contract is a plain value that holds no connection: its reads
 * and simulations require {@link EvmRpc.EvmRpc}, so one value serves every network the contract is deployed on.
 *
 * @since 0.11.0
 * @category constructors
 */
export const make = <const abi extends Abi>(options: {
  readonly address: EvmAddress
  readonly abi: abi
}): EvmContract<abi> => {
  const { address } = options
  const abi: Abi = options.abi

  const fail = (reason: EvmContractError["reason"], cause?: unknown) => new EvmContractError({ reason, address, cause })

  const encode = ({ args, functionName }: Untyped) =>
    Effect.try({
      try: () => EvmHexData.make(encodeFunctionData({ abi, functionName, args })),
      catch: (cause) => fail(new EncodeFailed({ functionName }), cause)
    })

  const decode = ({ args, functionName }: Untyped, data: EvmHexData) =>
    Effect.try({
      try: (): unknown => decodeFunctionResult({ abi, functionName, args, data }),
      catch: (cause) => fail(new DecodeFailed({ functionName, data }), cause)
    })

  const decodeRevert = (data: EvmHexData) =>
    Effect.try({
      try: () => {
        // viem adds `Error(string)` and `Panic(uint256)` to the ABI
        const { args, errorName } = decodeErrorResult({ abi, data })
        return { errorName, args: args ?? [] }
      },
      catch: (cause) => fail(new DecodeFailed({ data }), cause)
    })

  const read = Effect.fn("EvmContract.read")(
    function*(
      { args, from, functionName, ...block }:
        & Untyped
        & { readonly from?: EvmAddress | undefined }
        & EvmContractReadBlock
    ) {
      const rpc = yield* EvmRpc.EvmRpc
      const data = yield* encode({ functionName, args })
      return yield* decode({ functionName, args }, yield* rpc.call({ ...block, to: address, data, from }))
    }
  )

  const simulate = Effect.fn("EvmContract.simulate")(
    function*(
      { args, from, functionName, value, ...block }: Untyped & {
        readonly from?: EvmAddress | undefined
        readonly value?: bigint | undefined
      } & EvmRpc.EvmBlockId
    ) {
      const rpc = yield* EvmRpc.EvmRpc
      const data = yield* encode({ functionName, args })
      const [simulated] = yield* rpc.simulateV1({
        ...block,
        blockStateCalls: [{ calls: [{ from, to: address, data, value }] }]
      })
      const result = simulated?.calls[0]
      if (result === undefined) {
        return yield* fail(new DecodeFailed({ functionName, data: EvmHexData.make("0x") }))
      }
      if (result.status === 1) return yield* decode({ functionName, args }, result.returnData)
      // geth returns the revert data in `error.data` and an empty `returnData` (`internal/ethapi/simulate.go`), Anvil
      // returns it in `returnData`
      const reverted = Option.getOrElse(
        Schema.decodeUnknownOption(EvmHexData)(result.error?.data),
        () => result.returnData
      )
      const decoded = Option.getOrElse(yield* Effect.option(decodeRevert(reverted)), () => ({}))
      const error = result.error?.message
      return yield* fail(
        new Reverted({ functionName, data: reverted, ...decoded, ...(error === undefined ? {} : { error }) })
      )
    }
  )

  const write = ({ args, functionName, value }: Untyped & { readonly value?: bigint | undefined }) =>
    Effect.map(
      encode({ functionName, args }),
      (data): EvmContractCall => value === undefined ? { to: address, data } : { to: address, data, value }
    )

  return {
    address,
    abi: options.abi,
    read: read as EvmContract<abi>["read"],
    simulate: simulate as EvmContract<abi>["simulate"],
    write: write as EvmContract<abi>["write"],
    decodeRevert: ({ data }) => decodeRevert(data) as Effect.Effect<EvmContractRevert<abi>, EvmContractError>
  }
}
