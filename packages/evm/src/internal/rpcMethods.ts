import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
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

// the block tags of the execution-apis spec: https://github.com/ethereum/execution-apis/blob/main/src/schemas/block.yaml
const BlockTag = Schema.Literals(["latest", "pending", "safe", "finalized", "earliest"])

// a block by number, tag or hash: the hash as the object of EIP-1898
const BlockParam = Schema.Union([BlockTag, QuantityFromHex, Schema.Struct({ blockHash: EvmHexData })])

// the debug namespace's `BlockNumberOrTagOrHash`: the hash as a plain 32-byte string
const RawBlockParam = Schema.Union([BlockTag, QuantityFromHex, EvmHexData])

const NumberOrTag = Schema.Union([BlockTag, QuantityFromHex])

// a storage slot as 32 bytes: anvil 1.x refuses a shorter `eth_getProof` key ("odd number of digits")
const Slot = Schema.String.check(Schema.isPattern(/^0x[0-9a-fA-F]{1,64}$/)).pipe(
  Schema.decodeTo(
    Schema.BigInt,
    SchemaTransformation.transform({ decode: BigInt, encode: (slot) => `0x${slot.toString(16).padStart(64, "0")}` })
  )
)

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
export const getBlockHashesByNumber = JsonRpc.method({
  name: "eth_getBlockByNumber",
  params: Schema.Tuple([QuantityFromHex, Schema.Literal(false)]),
  // the transaction hashes alone: `null` when the node does not know the block
  result: Schema.NullOr(Schema.Struct({ number: QuantityFromHex, transactions: Schema.Array(EvmTransactionHash) }))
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

/** @internal */
export const getBlockByHash = JsonRpc.method({
  name: "eth_getBlockByHash",
  params: Schema.Tuple([EvmHexData, Schema.Literal(false)]),
  // `null` when the node does not know the block
  result: Schema.NullOr(EvmBlock)
})

/** @internal */
export const getBlockByHashFull = JsonRpc.method({
  name: "eth_getBlockByHash",
  params: Schema.Tuple([EvmHexData, Schema.Literal(true)]),
  result: Schema.NullOr(EvmBlockWithTransactions)
})

/** @internal */
export const getBlockTransactionCountByHash = JsonRpc.method({
  name: "eth_getBlockTransactionCountByHash",
  params: Schema.Tuple([EvmHexData]),
  result: Schema.NullOr(IntFromHex)
})

/** @internal */
export const getBlockTransactionCountByNumber = JsonRpc.method({
  name: "eth_getBlockTransactionCountByNumber",
  params: Schema.Tuple([NumberOrTag]),
  result: Schema.NullOr(IntFromHex)
})

/** @internal */
export const getTransactionByBlockHashAndIndex = JsonRpc.method({
  name: "eth_getTransactionByBlockHashAndIndex",
  params: Schema.Tuple([EvmHexData, IntFromHex]),
  // `null` when the node does not know the block or it has no transaction at the index
  result: Schema.NullOr(EvmTransaction)
})

/** @internal */
export const getTransactionByBlockNumberAndIndex = JsonRpc.method({
  name: "eth_getTransactionByBlockNumberAndIndex",
  params: Schema.Tuple([NumberOrTag, IntFromHex]),
  result: Schema.NullOr(EvmTransaction)
})

/** @internal */
export const getStorageAt = JsonRpc.method({
  name: "eth_getStorageAt",
  params: Schema.Tuple([EvmAddress, Slot, BlockParam]),
  result: EvmHexData
})

/** @internal */
export const getProof = JsonRpc.method({
  name: "eth_getProof",
  params: Schema.Tuple([EvmAddress, Schema.Array(Slot), BlockParam]),
  result: Schema.Struct({
    address: EvmAddress,
    accountProof: Schema.Array(EvmHexData),
    balance: QuantityFromHex,
    codeHash: EvmHexData,
    nonce: QuantityFromHex,
    storageHash: EvmHexData,
    storageProof: Schema.Array(
      // the key as it was sent, or as a quantity on some nodes
      Schema.Struct({ key: Slot, value: QuantityFromHex, proof: Schema.Array(EvmHexData) })
    )
  })
})

/** @internal */
export const gasPrice = JsonRpc.method({ name: "eth_gasPrice", params: NoParams, result: QuantityFromHex })

/** @internal */
export const maxPriorityFeePerGas = JsonRpc.method({
  name: "eth_maxPriorityFeePerGas",
  params: NoParams,
  result: QuantityFromHex
})

/** @internal */
export const blobBaseFee = JsonRpc.method({ name: "eth_blobBaseFee", params: NoParams, result: QuantityFromHex })

const AccessList = Schema.Array(Schema.Struct({ address: EvmAddress, storageKeys: Schema.Array(EvmHexData) }))

// the `GenericTransaction` of the execution-apis spec, without blobs and authorizations
const CallRequest = Schema.Struct({
  from: JsonRpc.optionalOmitted(EvmAddress),
  to: JsonRpc.optionalOmitted(EvmAddress),
  gas: JsonRpc.optionalOmitted(QuantityFromHex),
  gasPrice: JsonRpc.optionalOmitted(QuantityFromHex),
  maxFeePerGas: JsonRpc.optionalOmitted(QuantityFromHex),
  maxPriorityFeePerGas: JsonRpc.optionalOmitted(QuantityFromHex),
  value: JsonRpc.optionalOmitted(QuantityFromHex),
  nonce: JsonRpc.optionalOmitted(QuantityFromHex),
  data: JsonRpc.optionalOmitted(EvmHexData),
  accessList: JsonRpc.optionalOmitted(AccessList)
})

/** @internal */
export const call = JsonRpc.method({
  name: "eth_call",
  params: Schema.Tuple([CallRequest, BlockParam]),
  result: EvmHexData
})

/** @internal */
export const estimateGas = JsonRpc.method({
  name: "eth_estimateGas",
  params: Schema.Tuple([CallRequest]),
  result: QuantityFromHex
})

/** @internal */
export const estimateGasAt = JsonRpc.method({
  name: "eth_estimateGas",
  params: Schema.Tuple([CallRequest, BlockParam]),
  result: QuantityFromHex
})

/** @internal */
export const createAccessList = JsonRpc.method({
  name: "eth_createAccessList",
  params: Schema.Tuple([CallRequest, BlockParam]),
  result: Schema.Struct({ accessList: AccessList, gasUsed: QuantityFromHex, error: Schema.optionalKey(Schema.String) })
})

const Overrides = Schema.Record(Schema.String, Schema.Json)

/** @internal */
export const simulateV1 = JsonRpc.method({
  name: "eth_simulateV1",
  params: Schema.Tuple([
    Schema.Struct({
      blockStateCalls: Schema.Array(Schema.Struct({
        blockOverrides: JsonRpc.optionalOmitted(Overrides),
        stateOverrides: JsonRpc.optionalOmitted(Overrides),
        calls: Schema.Array(CallRequest)
      })),
      validation: JsonRpc.optionalOmitted(Schema.Boolean),
      traceTransfers: JsonRpc.optionalOmitted(Schema.Boolean)
    }),
    BlockParam
  ]),
  result: Schema.Array(
    Schema.Struct({
      number: QuantityFromHex,
      hash: EvmHexData,
      parentHash: EvmHexData,
      timestamp: QuantityFromHex,
      calls: Schema.Array(Schema.Struct({
        status: IntFromHex.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
        returnData: EvmHexData,
        gasUsed: QuantityFromHex,
        logs: Schema.Array(EvmLog),
        error: Schema.optionalKey(
          Schema.Struct({ code: Schema.Number, message: Schema.String, data: Schema.optionalKey(Schema.String) })
        )
      }))
    })
  )
})

/** @internal */
export const syncing = JsonRpc.method({
  name: "eth_syncing",
  params: NoParams,
  // `false` once synced, other fields depend on the client
  result: Schema.Union([
    Schema.Literal(false),
    Schema.Struct({ startingBlock: QuantityFromHex, currentBlock: QuantityFromHex, highestBlock: QuantityFromHex })
  ])
})

/** @internal */
export const netVersion = JsonRpc.method({ name: "net_version", params: NoParams, result: Schema.String })

/** @internal */
export const netListening = JsonRpc.method({ name: "net_listening", params: NoParams, result: Schema.Boolean })

/** @internal */
export const netPeerCount = JsonRpc.method({ name: "net_peerCount", params: NoParams, result: IntFromHex })

/** @internal */
export const clientVersion = JsonRpc.method({ name: "web3_clientVersion", params: NoParams, result: Schema.String })

/** @internal */
export const sha3 = JsonRpc.method({ name: "web3_sha3", params: Schema.Tuple([EvmHexData]), result: EvmHexData })

/** @internal */
export const getRawBlock = JsonRpc.method({
  name: "debug_getRawBlock",
  params: Schema.Tuple([RawBlockParam]),
  result: EvmHexData
})

/** @internal */
export const getRawHeader = JsonRpc.method({
  name: "debug_getRawHeader",
  params: Schema.Tuple([RawBlockParam]),
  result: EvmHexData
})

/** @internal */
export const getRawReceipts = JsonRpc.method({
  name: "debug_getRawReceipts",
  params: Schema.Tuple([RawBlockParam]),
  result: Schema.Array(EvmHexData)
})

/** @internal */
export const getRawTransaction = JsonRpc.method({
  name: "debug_getRawTransaction",
  params: Schema.Tuple([EvmTransactionHash]),
  result: EvmHexData
})

/** @internal */
export const getBadBlocks = JsonRpc.method({
  name: "debug_getBadBlocks",
  params: NoParams,
  result: Schema.Array(Schema.Struct({ hash: EvmHexData, rlp: EvmHexData, block: Overrides }))
})
