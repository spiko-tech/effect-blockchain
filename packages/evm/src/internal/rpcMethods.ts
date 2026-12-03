import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Schema from "effect/Schema"
import { EvmAddress } from "../EvmAddress.ts"
import { EvmBlock, EvmBlockWithTransactions } from "../EvmBlock.ts"
import { EvmFeeHistory } from "../EvmFeeHistory.ts"
import { EvmHexData } from "../EvmHexData.ts"
import { EvmLog } from "../EvmLog.ts"
import { EvmCallFrame, EvmTransactionTrace } from "../EvmTrace.ts"
import { EvmTransaction, EvmTransactionReceipt } from "../EvmTransaction.ts"
import { EvmTransactionHash } from "../EvmTransactionHash.ts"
import { IntFromHex, QuantityFromHex } from "./QuantityFromHex.ts"

const NoParams = Schema.Tuple([])

const Topics = Schema.Array(Schema.NullOr(Schema.Union([EvmHexData, Schema.Array(EvmHexData)])))

const BlockTag = Schema.Literals(["latest", "pending"])

/** @internal */
export const chainId = JsonRpc.method({ name: "eth_chainId", params: NoParams, result: IntFromHex })

/** @internal */
export const blockNumber = JsonRpc.method({ name: "eth_blockNumber", params: NoParams, result: QuantityFromHex })

/** @internal */
export const getBlockByNumber = JsonRpc.method({
  name: "eth_getBlockByNumber",
  // `false`: transaction hashes only
  params: Schema.Tuple([QuantityFromHex, Schema.Literal(false)]),
  // `null` when the node does not know the block
  result: Schema.NullOr(EvmBlock)
})

/** @internal */
export const getBlockByNumberFull = JsonRpc.method({
  name: "eth_getBlockByNumber",
  params: Schema.Tuple([QuantityFromHex, Schema.Literal(true)]),
  result: Schema.NullOr(EvmBlockWithTransactions)
})

/** @internal */
export const getBlockReceipts = JsonRpc.method({
  name: "eth_getBlockReceipts",
  params: Schema.Tuple([QuantityFromHex]),
  // `null` when the node does not know the block
  result: Schema.NullOr(Schema.Array(EvmTransactionReceipt))
})

/** @internal */
export const getBalance = JsonRpc.method({
  name: "eth_getBalance",
  params: Schema.Tuple([EvmAddress, QuantityFromHex]),
  result: QuantityFromHex
})

/** @internal */
export const getCode = JsonRpc.method({
  name: "eth_getCode",
  params: Schema.Tuple([EvmAddress, QuantityFromHex]),
  result: EvmHexData
})

/** @internal */
export const getLogs = JsonRpc.method({
  name: "eth_getLogs",
  params: Schema.Tuple([
    Schema.Struct({
      address: Schema.Array(EvmAddress),
      fromBlock: QuantityFromHex,
      toBlock: QuantityFromHex,
      topics: JsonRpc.optionalOmitted(Topics)
    })
  ]),
  // a log dropped by a reorg comes back with `removed: true` and must not be returned
  result: Schema.Array(Schema.Struct({ ...EvmLog.fields, removed: Schema.optionalKey(Schema.Literal(false)) }))
})

/** @internal */
export const getTransactionByHash = JsonRpc.method({
  name: "eth_getTransactionByHash",
  params: Schema.Tuple([EvmTransactionHash]),
  // `null` when the node does not know the transaction
  result: Schema.NullOr(EvmTransaction)
})

/** @internal */
export const getTransactionReceipt = JsonRpc.method({
  name: "eth_getTransactionReceipt",
  params: Schema.Tuple([EvmTransactionHash]),
  // `null` until the transaction is in a block
  result: Schema.NullOr(EvmTransactionReceipt)
})

/** @internal */
export const sendRawTransaction = JsonRpc.method({
  name: "eth_sendRawTransaction",
  params: Schema.Tuple([EvmHexData]),
  result: EvmTransactionHash
})

/** @internal */
export const getTransactionCount = JsonRpc.method({
  name: "eth_getTransactionCount",
  params: Schema.Tuple([EvmAddress, Schema.Union([BlockTag, QuantityFromHex])]),
  result: QuantityFromHex
})

/** @internal */
export const estimateGas = JsonRpc.method({
  name: "eth_estimateGas",
  params: Schema.Tuple([
    Schema.Struct({
      from: EvmAddress,
      to: EvmAddress,
      value: JsonRpc.optionalOmitted(QuantityFromHex),
      data: JsonRpc.optionalOmitted(EvmHexData)
    })
  ]),
  result: QuantityFromHex
})

/** @internal */
export const call = JsonRpc.method({
  name: "eth_call",
  params: Schema.Tuple([
    Schema.Struct({ from: JsonRpc.optionalOmitted(EvmAddress), to: EvmAddress, data: EvmHexData }),
    BlockTag
  ]),
  result: EvmHexData
})

/** @internal */
export const feeHistory = JsonRpc.method({
  name: "eth_feeHistory",
  params: Schema.Tuple([IntFromHex, BlockTag, Schema.Array(Schema.Number)]),
  result: EvmFeeHistory
})

// the tracer of https://geth.ethereum.org/docs/developers/evm-tracing/built-in-tracers#calltracer
const CallTracer = Schema.Struct({ tracer: Schema.Literal("callTracer") })

/** @internal */
export const traceTransaction = JsonRpc.method({
  name: "debug_traceTransaction",
  params: Schema.Tuple([EvmTransactionHash, CallTracer]),
  result: EvmCallFrame
})

/** @internal */
export const traceBlockByNumber = JsonRpc.method({
  name: "debug_traceBlockByNumber",
  params: Schema.Tuple([QuantityFromHex, CallTracer]),
  result: Schema.Array(EvmTransactionTrace)
})
