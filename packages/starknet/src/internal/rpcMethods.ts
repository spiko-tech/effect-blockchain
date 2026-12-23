import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { identity } from "effect/Function"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { StarknetAddress } from "../StarknetAddress.ts"
import { StarknetBlock } from "../StarknetBlock.ts"
import { StarknetEvent } from "../StarknetEvent.ts"
import { StarknetTransactionHash } from "../StarknetTransactionHash.ts"
import { PaddedFelt } from "./PaddedFelt.ts"

// by-name params: every method sends an object, `{}` when it takes none
const NoParams = Schema.Struct({})

const decodeShortString = (felt: string) => {
  const hex = BigInt(felt).toString(16)
  return hex.padStart(hex.length + hex.length % 2, "0").replace(
    /../g,
    (byte) => String.fromCharCode(parseInt(byte, 16))
  )
}

const encodeShortString = (text: string) =>
  `0x${Array.from(text, (char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("")}`

// a chain ID is a short string encoded as a felt: "0x534e5f4d41494e" is "SN_MAIN"
const ShortStringFromFelt = Schema.String.check(Schema.isPattern(/^0x[0-9a-fA-F]{1,64}$/)).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({ decode: decodeShortString, encode: encodeShortString })
  )
)

// params accept any felt (`0x1`), results are normalized to 64 digits
const Felt = Schema.toEncoded(PaddedFelt)

const BlockId = Schema.Struct({ block_number: JsonRpc.BigIntFromInt })

// the tags of BLOCK_TAG in the JSON-RPC spec v0.10
const BlockTag = Schema.Literals(["latest", "pre_confirmed", "l1_accepted"])

// BLOCK_ID: a number, a hash or a tag
const AnyBlockId = Schema.Union([BlockId, Schema.Struct({ block_hash: Felt }), BlockTag])

/** @internal */
export const chainId = JsonRpc.method({ name: "starknet_chainId", params: NoParams, result: ShortStringFromFelt })

/** @internal */
export const blockNumber = JsonRpc.method({
  name: "starknet_blockNumber",
  params: NoParams,
  result: JsonRpc.BigIntFromInt
})

/** @internal */
export const getBlockWithTxHashes = JsonRpc.method({
  name: "starknet_getBlockWithTxHashes",
  params: Schema.Struct({ block_id: BlockId }),
  // a pre-confirmed block has no block hash and does not decode
  result: StarknetBlock
})

/** @internal */
export const call = JsonRpc.method({
  name: "starknet_call",
  params: Schema.Struct({
    request: Schema.Struct({
      contract_address: StarknetAddress,
      entry_point_selector: Felt,
      calldata: Schema.Array(Felt)
    }),
    block_id: BlockId
  }),
  result: Schema.Array(PaddedFelt)
})

/** @internal */
export const getEvents = JsonRpc.method({
  name: "starknet_getEvents",
  params: Schema.Struct({
    filter: Schema.Struct({
      address: StarknetAddress,
      from_block: BlockId,
      to_block: BlockId,
      keys: Schema.optionalKey(Schema.Array(Schema.Array(Felt))),
      chunk_size: Schema.Int,
      continuation_token: Schema.optionalKey(Schema.String)
    })
  }),
  result: Schema.Struct({
    events: Schema.Array(StarknetEvent),
    continuation_token: Schema.optionalKey(Schema.String)
  })
})

// an optional field that some nodes answer as `null`
const absentWhenNull = <A extends string>(schema: Schema.Codec<A, A>) =>
  Schema.optionalKey(Schema.NullOr(schema)).pipe(
    Schema.decodeTo(
      Schema.optionalKey(schema),
      SchemaTransformation.transformOptional<A, A | null>({
        decode: Option.filter(Predicate.isNotNull),
        encode: identity
      })
    )
  )

/** @internal */
export const getTransactionStatus = JsonRpc.method({
  name: "starknet_getTransactionStatus",
  params: Schema.Struct({ transaction_hash: StarknetTransactionHash }),
  result: Schema.Struct({
    finalityStatus: Schema.Literals(["RECEIVED", "CANDIDATE", "PRE_CONFIRMED", "ACCEPTED_ON_L2", "ACCEPTED_ON_L1"]),
    // Madara 0.11.0-alpha.9 answers `"execution_status": null` for a transaction it has only received
    executionStatus: absentWhenNull(Schema.Literals(["SUCCEEDED", "REVERTED"])),
    // starknet-devnet 0.7.1 answers `"failure_reason": null` for a transaction that did not revert
    failureReason: absentWhenNull(Schema.String)
  }).pipe(
    Schema.encodeKeys({
      finalityStatus: "finality_status",
      executionStatus: "execution_status",
      failureReason: "failure_reason"
    })
  )
})

// a felt holding an integer: a nonce, an amount of gas, a price
const BigIntFromFelt = Schema.String.check(Schema.isPattern(/^0x[0-9a-fA-F]{1,64}$/)).pipe(
  Schema.decodeTo(
    Schema.BigInt,
    SchemaTransformation.transform({ decode: BigInt, encode: (value) => `0x${value.toString(16)}` })
  )
)

const ActualFee = Schema.Struct({ amount: BigIntFromFelt, unit: Schema.Literals(["WEI", "FRI"]) })

const ExecutionStatus = Schema.Literals(["SUCCEEDED", "REVERTED"])

const ReceiptEvents = Schema.Array(
  Schema.Struct({ fromAddress: StarknetAddress, keys: Schema.Array(PaddedFelt), data: Schema.Array(PaddedFelt) })
    .pipe(Schema.encodeKeys({ fromAddress: "from_address" }))
)

const Raw = Schema.Record(Schema.String, Schema.Json)

/** @internal */
export const getTransactionReceipt = JsonRpc.method({
  name: "starknet_getTransactionReceipt",
  params: Schema.Struct({ transaction_hash: StarknetTransactionHash }),
  // a pre-confirmed receipt has no block hash and does not decode. `StructWithRest` takes no key renaming: the typed
  // fields are split from the others first, then decoded
  result: Schema.StructWithRest(
    Schema.Struct({
      transaction_hash: Schema.toEncoded(StarknetTransactionHash),
      block_number: Schema.toEncoded(JsonRpc.BigIntFromInt),
      block_hash: Felt,
      actual_fee: Schema.toEncoded(ActualFee),
      execution_status: ExecutionStatus,
      events: Schema.toEncoded(ReceiptEvents)
    }),
    [Raw]
  ).pipe(
    Schema.decodeTo(
      Schema.Struct({
        transactionHash: StarknetTransactionHash,
        blockNumber: JsonRpc.BigIntFromInt,
        blockHash: PaddedFelt,
        actualFee: ActualFee,
        executionStatus: ExecutionStatus,
        events: ReceiptEvents,
        raw: Raw
      }),
      SchemaTransformation.transform({
        decode: ({ actual_fee, block_hash, block_number, events, execution_status, transaction_hash, ...raw }) => ({
          transactionHash: transaction_hash,
          blockNumber: block_number,
          blockHash: block_hash,
          actualFee: actual_fee,
          executionStatus: execution_status,
          events,
          raw
        }),
        encode: ({ actualFee, blockHash, blockNumber, events, executionStatus, raw, transactionHash }) => ({
          ...raw,
          transaction_hash: transactionHash,
          block_number: blockNumber,
          block_hash: blockHash,
          actual_fee: actualFee,
          execution_status: executionStatus,
          events
        })
      })
    )
  )
})

const ResourceBound = Schema.Struct({ max_amount: BigIntFromFelt, max_price_per_unit: BigIntFromFelt })

const v3 = {
  version: Schema.Literal("0x3"),
  signature: Schema.Array(Felt),
  nonce: BigIntFromFelt,
  resource_bounds: Schema.Struct({ l1_gas: ResourceBound, l2_gas: ResourceBound, l1_data_gas: ResourceBound }),
  tip: BigIntFromFelt,
  paymaster_data: Schema.Tuple([]),
  nonce_data_availability_mode: Schema.Literal("L1"),
  fee_data_availability_mode: Schema.Literal("L1")
}

const InvokeTransaction = Schema.Struct({
  type: Schema.Literal("INVOKE"),
  sender_address: StarknetAddress,
  calldata: Schema.Array(Felt),
  account_deployment_data: Schema.Tuple([]),
  ...v3
})

const DeployAccountTransaction = Schema.Struct({
  type: Schema.Literal("DEPLOY_ACCOUNT"),
  class_hash: Felt,
  contract_address_salt: Felt,
  constructor_calldata: Schema.Array(Felt),
  ...v3
})

/** @internal */
export const getNonce = JsonRpc.method({
  name: "starknet_getNonce",
  params: Schema.Struct({ block_id: AnyBlockId, contract_address: StarknetAddress }),
  result: BigIntFromFelt
})

/** @internal */
export const getClassHashAt = JsonRpc.method({
  name: "starknet_getClassHashAt",
  params: Schema.Struct({ block_id: BlockTag, contract_address: StarknetAddress }),
  result: PaddedFelt
})

const FeeEstimate = Schema.Struct({
  l1GasConsumed: BigIntFromFelt,
  l1GasPrice: BigIntFromFelt,
  l1DataGasConsumed: BigIntFromFelt,
  l1DataGasPrice: BigIntFromFelt,
  l2GasConsumed: BigIntFromFelt,
  l2GasPrice: BigIntFromFelt,
  overallFee: BigIntFromFelt
}).pipe(Schema.encodeKeys({
  l1GasConsumed: "l1_gas_consumed",
  l1GasPrice: "l1_gas_price",
  l1DataGasConsumed: "l1_data_gas_consumed",
  l1DataGasPrice: "l1_data_gas_price",
  l2GasConsumed: "l2_gas_consumed",
  l2GasPrice: "l2_gas_price",
  overallFee: "overall_fee"
}))

/** @internal */
export const estimateFee = JsonRpc.method({
  name: "starknet_estimateFee",
  params: Schema.Struct({
    request: Schema.NonEmptyArray(Schema.Union([InvokeTransaction, DeployAccountTransaction])),
    simulation_flags: Schema.Array(Schema.Literal("SKIP_VALIDATE")),
    block_id: BlockTag
  }),
  result: Schema.NonEmptyArray(FeeEstimate)
})

/** @internal */
export const addInvokeTransaction = JsonRpc.method({
  name: "starknet_addInvokeTransaction",
  params: Schema.Struct({ invoke_transaction: InvokeTransaction }),
  result: Schema.Struct({ transactionHash: StarknetTransactionHash }).pipe(
    Schema.encodeKeys({ transactionHash: "transaction_hash" })
  )
})

/** @internal */
export const addDeployAccountTransaction = JsonRpc.method({
  name: "starknet_addDeployAccountTransaction",
  params: Schema.Struct({ deploy_account_transaction: DeployAccountTransaction }),
  result: Schema.Struct({ transactionHash: StarknetTransactionHash, contractAddress: StarknetAddress }).pipe(
    Schema.encodeKeys({ transactionHash: "transaction_hash", contractAddress: "contract_address" })
  )
})

/** @internal */
export const specVersion = JsonRpc.method({ name: "starknet_specVersion", params: NoParams, result: Schema.String })

/** @internal */
export const blockHashAndNumber = JsonRpc.method({
  name: "starknet_blockHashAndNumber",
  params: NoParams,
  result: Schema.Struct({ blockHash: PaddedFelt, blockNumber: JsonRpc.BigIntFromInt }).pipe(
    Schema.encodeKeys({ blockHash: "block_hash", blockNumber: "block_number" })
  )
})

/** @internal */
export const syncing = JsonRpc.method({
  name: "starknet_syncing",
  params: NoParams,
  result: Schema.Union([
    Schema.Literal(false),
    Schema.Struct({
      startingBlockHash: PaddedFelt,
      startingBlockNumber: JsonRpc.BigIntFromInt,
      currentBlockHash: PaddedFelt,
      currentBlockNumber: JsonRpc.BigIntFromInt,
      highestBlockHash: PaddedFelt,
      highestBlockNumber: JsonRpc.BigIntFromInt
    }).pipe(Schema.encodeKeys({
      startingBlockHash: "starting_block_hash",
      startingBlockNumber: "starting_block_num",
      currentBlockHash: "current_block_hash",
      currentBlockNumber: "current_block_num",
      highestBlockHash: "highest_block_hash",
      highestBlockNumber: "highest_block_num"
    }))
  ])
})

/** @internal */
export const getStorageAt = JsonRpc.method({
  name: "starknet_getStorageAt",
  params: Schema.Struct({ contract_address: StarknetAddress, key: Felt, block_id: AnyBlockId }),
  result: PaddedFelt
})

/** @internal */
export const getBlockTransactionCount = JsonRpc.method({
  name: "starknet_getBlockTransactionCount",
  params: Schema.Struct({ block_id: AnyBlockId }),
  result: Schema.Int
})

const TransactionType = Schema.Literals(["INVOKE", "L1_HANDLER", "DECLARE", "DEPLOY", "DEPLOY_ACCOUNT"])

// TXN_WITH_HASH: the hash and type typed, the fields of its variant left under their JSON-RPC names
const TransactionWithHash = Schema.StructWithRest(
  Schema.Struct({ transaction_hash: Schema.toEncoded(StarknetTransactionHash), type: TransactionType }),
  [Raw]
).pipe(
  Schema.decodeTo(
    Schema.Struct({ transactionHash: StarknetTransactionHash, type: TransactionType, raw: Raw }),
    SchemaTransformation.transform({
      decode: ({ transaction_hash, type, ...raw }) => ({ transactionHash: transaction_hash, type, raw }),
      encode: ({ raw, transactionHash, type }) => ({ ...raw, transaction_hash: transactionHash, type })
    })
  )
)

/** @internal */
export const getTransactionByHash = JsonRpc.method({
  name: "starknet_getTransactionByHash",
  params: Schema.Struct({ transaction_hash: StarknetTransactionHash }),
  result: TransactionWithHash
})

/** @internal */
export const getTransactionByBlockIdAndIndex = JsonRpc.method({
  name: "starknet_getTransactionByBlockIdAndIndex",
  params: Schema.Struct({ block_id: AnyBlockId, index: Schema.Int }),
  result: TransactionWithHash
})

// the BLOCK_HEADER fields of `StarknetBlock`: a pre-confirmed block has no block hash and does not decode
const blockHeader = {
  blockNumber: JsonRpc.BigIntFromInt,
  blockHash: PaddedFelt,
  parentHash: PaddedFelt,
  timestamp: JsonRpc.BigIntFromInt,
  status: Schema.Literals(["ACCEPTED_ON_L2", "ACCEPTED_ON_L1"])
}

const blockHeaderKeys = { blockNumber: "block_number", blockHash: "block_hash", parentHash: "parent_hash" } as const

/** @internal */
export const getBlockWithTxs = JsonRpc.method({
  name: "starknet_getBlockWithTxs",
  params: Schema.Struct({ block_id: AnyBlockId }),
  result: Schema.Struct({ ...blockHeader, transactions: Schema.Array(TransactionWithHash) }).pipe(
    Schema.encodeKeys(blockHeaderKeys)
  )
})

/** @internal */
export const getBlockWithReceipts = JsonRpc.method({
  name: "starknet_getBlockWithReceipts",
  params: Schema.Struct({ block_id: AnyBlockId }),
  result: Schema.Struct({
    ...blockHeader,
    transactions: Schema.Array(Schema.Struct({ transaction: Raw, receipt: Raw }))
  }).pipe(Schema.encodeKeys(blockHeaderKeys))
})

/** @internal */
export const getBlockSequenceUses = JsonRpc.method({
  name: "starknet_getBlockWithReceipts",
  params: Schema.Struct({ block_id: BlockId }),
  // Of each transaction of a closed block, the account and the nonce it used, and how it ended. `sender_address` is
  // absent from `L1_HANDLER`, `DEPLOY` and `DEPLOY_ACCOUNT`. A `DEPLOY_ACCOUNT` uses the nonce 0 of the account it
  // deploys, which its receipt names as `contract_address`
  result: Schema.Struct({
    block_number: JsonRpc.BigIntFromInt,
    transactions: Schema.Array(Schema.Struct({
      transaction: Schema.Struct({
        type: Schema.optionalKey(Schema.String),
        sender_address: Schema.optionalKey(StarknetAddress),
        nonce: Schema.optionalKey(BigIntFromFelt)
      }),
      receipt: Schema.Struct({
        transaction_hash: StarknetTransactionHash,
        contract_address: Schema.optionalKey(StarknetAddress),
        execution_status: ExecutionStatus,
        revert_reason: absentWhenNull(Schema.String)
      })
    }))
  })
})

const ClassHashes = Schema.Struct({ classHash: PaddedFelt, compiledClassHash: PaddedFelt }).pipe(
  Schema.encodeKeys({ classHash: "class_hash", compiledClassHash: "compiled_class_hash" })
)

const StateDiff = Schema.Struct({
  storageDiffs: Schema.Array(
    Schema.Struct({
      address: StarknetAddress,
      storageEntries: Schema.Array(Schema.Struct({ key: PaddedFelt, value: PaddedFelt }))
    }).pipe(Schema.encodeKeys({ storageEntries: "storage_entries" }))
  ),
  deprecatedDeclaredClasses: Schema.Array(PaddedFelt),
  declaredClasses: Schema.Array(ClassHashes),
  // the classes whose compiled class hash moved to Blake2s (spec v0.10)
  migratedCompiledClasses: Schema.optionalKey(Schema.Array(ClassHashes)),
  replacedClasses: Schema.Array(
    Schema.Struct({ contractAddress: StarknetAddress, classHash: PaddedFelt }).pipe(
      Schema.encodeKeys({ contractAddress: "contract_address", classHash: "class_hash" })
    )
  ),
  deployedContracts: Schema.Array(
    Schema.Struct({ address: StarknetAddress, classHash: PaddedFelt }).pipe(
      Schema.encodeKeys({ classHash: "class_hash" })
    )
  ),
  nonces: Schema.Array(
    Schema.Struct({ contractAddress: StarknetAddress, nonce: BigIntFromFelt }).pipe(
      Schema.encodeKeys({ contractAddress: "contract_address" })
    )
  )
}).pipe(Schema.encodeKeys({
  storageDiffs: "storage_diffs",
  deprecatedDeclaredClasses: "deprecated_declared_classes",
  declaredClasses: "declared_classes",
  migratedCompiledClasses: "migrated_compiled_classes",
  replacedClasses: "replaced_classes",
  deployedContracts: "deployed_contracts"
}))

/** @internal */
export const getStateUpdate = JsonRpc.method({
  name: "starknet_getStateUpdate",
  params: Schema.Struct({
    block_id: AnyBlockId,
    contract_addresses: JsonRpc.optionalOmitted(Schema.Array(StarknetAddress))
  }),
  // a pre-confirmed state update has no block hash and does not decode
  result: Schema.Struct({ blockHash: PaddedFelt, oldRoot: PaddedFelt, newRoot: PaddedFelt, stateDiff: StateDiff }).pipe(
    Schema.encodeKeys({ blockHash: "block_hash", oldRoot: "old_root", newRoot: "new_root", stateDiff: "state_diff" })
  )
})

/** @internal */
export const getClass = JsonRpc.method({
  name: "starknet_getClass",
  params: Schema.Struct({ block_id: AnyBlockId, class_hash: Felt }),
  result: Raw
})

/** @internal */
export const getClassAt = JsonRpc.method({
  name: "starknet_getClassAt",
  params: Schema.Struct({ block_id: AnyBlockId, contract_address: StarknetAddress }),
  result: Raw
})

/** @internal */
export const getStorageProof = JsonRpc.method({
  name: "starknet_getStorageProof",
  params: Schema.Struct({
    block_id: AnyBlockId,
    class_hashes: JsonRpc.optionalOmitted(Schema.Array(Felt)),
    contract_addresses: JsonRpc.optionalOmitted(Schema.Array(StarknetAddress)),
    contracts_storage_keys: JsonRpc.optionalOmitted(
      Schema.Array(Schema.Struct({ contract_address: StarknetAddress, storage_keys: Schema.Array(Felt) }))
    )
  }),
  result: Raw
})

const ExecutionAndFinality = Schema.Struct({
  transactionHash: StarknetTransactionHash,
  finalityStatus: Schema.Literals(["RECEIVED", "CANDIDATE", "PRE_CONFIRMED", "ACCEPTED_ON_L2", "ACCEPTED_ON_L1"]),
  executionStatus: ExecutionStatus,
  failureReason: Schema.optionalKey(Schema.String)
}).pipe(Schema.encodeKeys({
  transactionHash: "transaction_hash",
  finalityStatus: "finality_status",
  executionStatus: "execution_status",
  failureReason: "failure_reason"
}))

/** @internal */
export const getMessagesStatus = JsonRpc.method({
  name: "starknet_getMessagesStatus",
  // the hash of the L1 transaction that sent the messages
  params: Schema.Struct({ transaction_hash: Schema.String.check(Schema.isPattern(/^0x[0-9a-fA-F]{64}$/)) }),
  result: Schema.Array(ExecutionAndFinality)
})

/** @internal */
export const estimateMessageFee = JsonRpc.method({
  name: "starknet_estimateMessageFee",
  params: Schema.Struct({
    message: Schema.Struct({
      // an L1 address: 20 bytes
      from_address: Schema.String.check(Schema.isPattern(/^0x[0-9a-fA-F]{40}$/)),
      to_address: StarknetAddress,
      entry_point_selector: Felt,
      payload: Schema.Array(Felt)
    }),
    block_id: AnyBlockId
  }),
  result: FeeEstimate
})

/** @internal */
export const traceTransaction = JsonRpc.method({
  name: "starknet_traceTransaction",
  params: Schema.Struct({ transaction_hash: StarknetTransactionHash }),
  result: Raw
})

/** @internal */
export const traceBlockTransactions = JsonRpc.method({
  name: "starknet_traceBlockTransactions",
  params: Schema.Struct({ block_id: AnyBlockId }),
  result: Schema.Array(
    Schema.Struct({ transactionHash: StarknetTransactionHash, trace: Raw }).pipe(
      Schema.encodeKeys({ transactionHash: "transaction_hash", trace: "trace_root" })
    )
  )
})

/** @internal */
export const simulateTransactions = JsonRpc.method({
  name: "starknet_simulateTransactions",
  params: Schema.Struct({
    block_id: AnyBlockId,
    transactions: Schema.Array(Schema.Union([InvokeTransaction, DeployAccountTransaction])),
    simulation_flags: Schema.Array(Schema.Literals(["SKIP_VALIDATE", "SKIP_FEE_CHARGE"]))
  }),
  result: Schema.Array(
    Schema.Struct({ trace: Raw, feeEstimate: FeeEstimate }).pipe(
      Schema.encodeKeys({ trace: "transaction_trace", feeEstimate: "fee_estimation" })
    )
  )
})

const DeclareTransaction = Schema.Struct({
  type: Schema.Literal("DECLARE"),
  sender_address: StarknetAddress,
  compiled_class_hash: Felt,
  contract_class: Raw,
  account_deployment_data: Schema.Tuple([]),
  ...v3
})

/** @internal */
export const addDeclareTransaction = JsonRpc.method({
  name: "starknet_addDeclareTransaction",
  params: Schema.Struct({ declare_transaction: DeclareTransaction }),
  result: Schema.Struct({ transactionHash: StarknetTransactionHash, classHash: PaddedFelt }).pipe(
    Schema.encodeKeys({ transactionHash: "transaction_hash", classHash: "class_hash" })
  )
})
