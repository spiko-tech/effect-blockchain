/**
 * EVM call traces, as returned by `debug_traceTransaction` and `debug_traceBlockByNumber` with the `callTracer`.
 *
 * @since 0.8.0
 */
import * as Schema from "effect/Schema"
import { EvmAddress } from "./EvmAddress.ts"
import { EvmTransactionHash } from "./EvmTransactionHash.ts"
import { QuantityFromHex } from "./internal/QuantityFromHex.ts"
import { type Raw, Rest } from "./internal/rest.ts"

/**
 * A call frame of the geth
 * [`callTracer`](https://geth.ethereum.org/docs/developers/evm-tracing/built-in-tracers#calltracer): the top frame
 * is the transaction and `calls` are the calls it made, in execution order. `value` is in wei and absent from a
 * frame that cannot carry one (`STATICCALL`), and the value of a frame with an `error`, or under one, did not move.
 * Every other field (`gas`, `input`, `output`...) is kept as the node returned it.
 *
 * @since 0.8.0
 * @category models
 */
export type EvmCallFrame = {
  readonly type: string
  readonly from: EvmAddress
  readonly to?: EvmAddress
  readonly value?: bigint
  readonly error?: string
  readonly calls?: ReadonlyArray<EvmCallFrame>
} & { readonly [key: string]: Raw }

/**
 * @since 0.8.0
 * @category schemas
 */
export const EvmCallFrame: Schema.Codec<EvmCallFrame, Schema.Json> = Schema.StructWithRest(
  Schema.Struct({
    type: Schema.String,
    from: EvmAddress,
    // absent from a contract creation that failed
    to: Schema.optionalKey(EvmAddress),
    value: Schema.optionalKey(QuantityFromHex),
    error: Schema.optionalKey(Schema.String),
    calls: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<EvmCallFrame, Schema.Json> => EvmCallFrame)))
  }),
  [Rest]
).annotate({ identifier: "EvmCallFrame", title: "EVM call frame" })

/**
 * The trace of one transaction of a block traced by `debug_traceBlockByNumber`.
 *
 * @since 0.8.0
 * @category schemas
 */
export const EvmTransactionTrace = Schema.StructWithRest(
  Schema.Struct({ txHash: EvmTransactionHash, result: EvmCallFrame }),
  [Rest]
).annotate({ identifier: "EvmTransactionTrace", title: "EVM transaction trace" })

/**
 * @since 0.8.0
 * @category models
 */
export type EvmTransactionTrace = typeof EvmTransactionTrace.Type
