import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { SolanaAddress } from "../SolanaAddress.ts"
import { SolanaTransactionHash } from "../SolanaTransactionHash.ts"
import { SolanaWireTransaction } from "../SolanaWireTransaction.ts"

/**
 * JSON as `internal/bigIntJson.ts` reads it: every integer is a `bigint`, so u64 values stay exact.
 *
 * @internal
 */
export type RpcJson =
  | null
  | boolean
  | string
  | number
  | bigint
  | ReadonlyArray<RpcJson>
  | { readonly [key: string]: RpcJson }

const RpcJson: Schema.Codec<RpcJson> = Schema.Union([
  Schema.Null,
  Schema.Boolean,
  Schema.String,
  Schema.Number,
  Schema.BigInt,
  Schema.Array(Schema.suspend(() => RpcJson)),
  Schema.Record(Schema.String, Schema.suspend(() => RpcJson))
])

const toJson = (value: RpcJson): Schema.Json => {
  if (typeof value === "bigint") return value.toString()
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(toJson)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJson(item)]))
}

// raw RPC data kept as JSON, every integer as a decimal string: exact, and storable as is
const JsonFromRpc = RpcJson.pipe(
  Schema.decodeTo(
    Schema.Json,
    SchemaTransformation.transform<Schema.Json, RpcJson>({ decode: toJson, encode: (json) => json })
  )
)

const toStandardJson = (value: RpcJson): Schema.Json => {
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString()
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(toStandardJson)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toStandardJson(item)]))
}

/**
 * A body read back as standard JSON for a `JsonRpc.Method`: a safe integer is a `number`, a larger one its decimal
 * string, never rounded.
 *
 * @internal
 */
export const JsonFromRpcJson: Schema.Codec<Schema.Json, RpcJson> = RpcJson.pipe(
  Schema.decodeTo(
    Schema.Json,
    SchemaTransformation.transform<Schema.Json, RpcJson>({ decode: toStandardJson, encode: (json) => json })
  )
)

// a small JSON integer read as a `number`, e.g. an account index
const NumberFromBigInt = Schema.BigInt.pipe(
  Schema.decodeTo(Schema.Int, SchemaTransformation.transform({ decode: Number, encode: BigInt }))
)

const Indexes = Schema.Array(NumberFromBigInt)

// `StructWithRest` also runs the rest schema on the typed keys, whose decoded values are not all JSON (a `bigint` fee):
// `RpcJson` encodes those as they are, and the typed schema keeps their decoded value
const Rest = Schema.Record(Schema.String, Schema.Union([JsonFromRpc, RpcJson]))

// the `transaction` codec by encoding, checked against `SolanaEncodedTransaction` where `SolanaRpc.ts` uses it
const transactions = {
  base64: Schema.Tuple([Schema.String, Schema.Literal("base64")]).pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transform({ decode: ([data]) => data, encode: (data) => [data, "base64"] as const })
    )
  ),
  json: Schema.Struct({
    signatures: Schema.Array(SolanaTransactionHash),
    // the fields the library reads, typed, any other field (`transactionConfig` on version 1) kept raw
    message: Schema.StructWithRest(
      Schema.Struct({
        accountKeys: Schema.Array(SolanaAddress),
        header: Schema.Struct({
          numRequiredSignatures: NumberFromBigInt,
          numReadonlySignedAccounts: NumberFromBigInt,
          numReadonlyUnsignedAccounts: NumberFromBigInt
        }),
        recentBlockhash: Schema.String,
        instructions: Schema.Array(Schema.Struct({
          programIdIndex: NumberFromBigInt,
          accounts: Indexes,
          data: Schema.String
        })),
        // absent from legacy and version 1 transactions
        addressTableLookups: Schema.optionalKey(Schema.Array(Schema.Struct({
          accountKey: SolanaAddress,
          writableIndexes: Indexes,
          readonlyIndexes: Indexes
        })))
      }),
      [Rest]
    )
  })
}

const Lamports = Schema.Array(Schema.BigInt)

// a field absent or `null` as the node's `OptionSerializer` writes it, see `UiTransactionStatusMeta` in
// https://github.com/anza-xyz/agave/blob/master/transaction-status-client-types/src/lib.rs
const optionalNullable = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))

// `uiAmount` (a float) and `uiAmountString` stay raw: both derive from `amount` and `decimals`
const TokenAmount = Schema.StructWithRest(
  Schema.Struct({ amount: Schema.BigIntFromString, decimals: NumberFromBigInt }),
  [Rest]
)

const TokenBalances = Schema.Array(Schema.Struct({
  accountIndex: NumberFromBigInt,
  mint: SolanaAddress,
  owner: Schema.optionalKey(SolanaAddress),
  programId: Schema.optionalKey(SolanaAddress),
  uiTokenAmount: TokenAmount
}))

// the fields the library reads, typed, any other field of the status meta kept raw
const Meta = Schema.StructWithRest(
  Schema.Struct({
    err: JsonFromRpc,
    fee: Schema.BigInt,
    preBalances: Lamports,
    postBalances: Lamports,
    // absent from transactions older than versioned transactions
    loadedAddresses: Schema.optionalKey(Schema.Struct({
      writable: Schema.Array(SolanaAddress),
      readonly: Schema.Array(SolanaAddress)
    })),
    innerInstructions: optionalNullable(Schema.Array(Schema.Struct({
      index: NumberFromBigInt,
      instructions: Schema.Array(Schema.Struct({
        programIdIndex: NumberFromBigInt,
        accounts: Indexes,
        data: Schema.String,
        stackHeight: Schema.NullOr(NumberFromBigInt)
      }))
    }))),
    preTokenBalances: optionalNullable(TokenBalances),
    postTokenBalances: optionalNullable(TokenBalances)
  }),
  [Rest]
)

// the node's `InstructionError` and `TransactionError` as serde writes them: a variant without data is its name, one
// with data an object keyed by its name. Only the variants below are decoded, any other one is kept as raw JSON
const InstructionError = Schema.Union([
  Schema.String,
  Schema.Struct({ Custom: NumberFromBigInt }),
  Schema.Record(Schema.String, JsonFromRpc)
])

/** @internal */
export const TransactionError = Schema.Union([
  Schema.String,
  Schema.Struct({ InstructionError: Schema.Tuple([NumberFromBigInt, InstructionError]) }),
  Schema.Record(Schema.String, JsonFromRpc)
])

const NoParams = Schema.Tuple([])

const Commitment = Schema.Literals(["confirmed", "finalized"])

const withCommitment = Schema.Tuple([Schema.Struct({ commitment: Commitment })])

// a reply read at a context slot
const withContext = <S extends Schema.Top>(value: S) =>
  Schema.Struct({ context: Schema.Struct({ slot: Schema.BigInt }), value })

/** @internal */
export const getGenesisHash = JsonRpc.bodyMethod({ name: "getGenesisHash", params: NoParams, result: Schema.String })

/** @internal */
export const getSlot = JsonRpc.bodyMethod({
  name: "getSlot",
  params: withCommitment,
  result: Schema.BigInt
})

/** @internal */
export const getBlockHeight = JsonRpc.bodyMethod({
  name: "getBlockHeight",
  params: withCommitment,
  result: Schema.BigInt
})

/** @internal */
export const getEpochInfo = JsonRpc.bodyMethod({
  name: "getEpochInfo",
  params: withCommitment,
  result: Schema.Struct({
    epoch: Schema.BigInt,
    slotIndex: Schema.BigInt,
    slotsInEpoch: Schema.BigInt,
    absoluteSlot: Schema.BigInt,
    blockHeight: Schema.BigInt
  })
})

/** @internal */
export const getSignatureStatuses = JsonRpc.bodyMethod({
  name: "getSignatureStatuses",
  params: Schema.Tuple([
    Schema.Array(SolanaTransactionHash),
    Schema.Struct({ searchTransactionHistory: Schema.Boolean })
  ]),
  result: Schema.Struct({
    context: Schema.Struct({ slot: Schema.BigInt }),
    // `null` for a signature the endpoint does not know
    value: Schema.Array(Schema.NullOr(Schema.Struct({
      slot: Schema.BigInt,
      confirmations: Schema.NullOr(NumberFromBigInt),
      err: Schema.NullOr(TransactionError),
      confirmationStatus: Schema.NullOr(Schema.Literals(["processed", "confirmed", "finalized"]))
    })))
  })
})

/** @internal */
export const getBalance = JsonRpc.bodyMethod({
  name: "getBalance",
  params: Schema.Tuple([SolanaAddress, Schema.Struct({ commitment: Commitment })]),
  result: Schema.Struct({ context: Schema.Struct({ slot: Schema.BigInt }), value: Schema.BigInt })
})

/** @internal */
export const getBlockTime = JsonRpc.bodyMethod({
  name: "getBlockTime",
  params: Schema.Tuple([JsonRpc.BigIntFromInt]),
  // `null` when the node has no time for the block
  result: Schema.NullOr(Schema.BigInt)
})

/**
 * The largest `limit` of `getBlocksWithLimit`: `MAX_GET_CONFIRMED_BLOCKS_RANGE` in
 * https://github.com/anza-xyz/agave/blob/master/rpc-client-types/src/request.rs, above which `get_blocks_with_limit`
 * in https://github.com/anza-xyz/agave/blob/master/rpc/src/rpc.rs fails `-32602`.
 *
 * @internal
 */
export const maxBlocksLimit = 500_000

/** @internal */
export const getBlocksWithLimit = JsonRpc.bodyMethod({
  name: "getBlocksWithLimit",
  params: Schema.Tuple([JsonRpc.BigIntFromInt, Schema.Int, Schema.Struct({ commitment: Commitment })]),
  result: Schema.Array(Schema.BigInt)
})

const tokenAccountsBy = <Name extends string>(name: Name) =>
  JsonRpc.bodyMethod({
    name,
    params: Schema.Tuple([
      SolanaAddress,
      Schema.Union([Schema.Struct({ mint: SolanaAddress }), Schema.Struct({ programId: SolanaAddress })]),
      Schema.Struct({
        commitment: Commitment,
        encoding: Schema.Literal("base64"),
        // no account data: the reply lists the accounts only
        dataSlice: Schema.Struct({ offset: Schema.Literal(0), length: Schema.Literal(0) }),
        minContextSlot: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt)
      })
    ]),
    result: Schema.Struct({
      context: Schema.Struct({ slot: Schema.BigInt }),
      value: Schema.Array(Schema.Struct({
        pubkey: SolanaAddress,
        // `data`, `executable`, `rentEpoch` (u64, often its maximum) and `space` kept raw
        account: Schema.StructWithRest(Schema.Struct({ owner: SolanaAddress, lamports: Schema.BigInt }), [Rest])
      }))
    })
  })

/** @internal */
export const getTokenAccountsByOwner = tokenAccountsBy("getTokenAccountsByOwner")

/** @internal */
export const getTokenAccountsByDelegate = tokenAccountsBy("getTokenAccountsByDelegate")

// the account `data` codec by encoding, checked against `SolanaAccountData` where `SolanaRpc.ts` uses it
const accountData = {
  base64: Schema.Tuple([Schema.String, Schema.Literal("base64")]),
  // the node answers the base64 tuple instead when it has no parser for the owner program
  jsonParsed: JsonFromRpc
}

// `rentEpoch` and `space` kept raw
const account = (encoding: keyof typeof accountData) =>
  Schema.StructWithRest(
    Schema.Struct({
      owner: SolanaAddress,
      lamports: Schema.BigInt,
      executable: Schema.Boolean,
      data: accountData[encoding]
    }),
    [Rest]
  )

const accountConfig = (encoding: keyof typeof accountData) =>
  Schema.Struct({
    commitment: Commitment,
    encoding: Schema.Literal(encoding),
    minContextSlot: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt)
  })

/** @internal */
export const getAccountInfo = (encoding: keyof typeof accountData) =>
  JsonRpc.bodyMethod({
    name: "getAccountInfo",
    params: Schema.Tuple([SolanaAddress, accountConfig(encoding)]),
    // `null` for an address that holds no account
    result: withContext(Schema.NullOr(account(encoding)))
  })

/** @internal */
export const getSignaturesForAddress = JsonRpc.bodyMethod({
  name: "getSignaturesForAddress",
  params: Schema.Tuple([
    SolanaAddress,
    Schema.Struct({
      before: JsonRpc.optionalOmitted(SolanaTransactionHash),
      until: JsonRpc.optionalOmitted(SolanaTransactionHash),
      limit: JsonRpc.optionalOmitted(Schema.Int),
      commitment: Commitment,
      minContextSlot: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt)
    })
  ]),
  result: Schema.Array(Schema.Struct({
    signature: SolanaTransactionHash,
    slot: Schema.BigInt,
    blockTime: Schema.NullOr(Schema.BigInt),
    err: JsonFromRpc,
    memo: Schema.NullOr(Schema.String)
  }))
})

/**
 * The `maxSupportedTransactionVersion` of every `getTransaction`: a ceiling, the node answers legacy, version 0 and
 * version 1 transactions and fails `-32015` on a newer one.
 *
 * @internal
 */
export const maxSupportedTransactionVersion = 1

/** @internal */
export const getTransaction = (encoding: keyof typeof transactions) =>
  JsonRpc.bodyMethod({
    name: "getTransaction",
    params: Schema.Tuple([
      SolanaTransactionHash,
      Schema.Struct({
        commitment: Commitment,
        encoding: Schema.Literal(encoding),
        maxSupportedTransactionVersion: Schema.Literal(maxSupportedTransactionVersion)
      })
    ]),
    // `null` when the endpoint does not have the transaction
    result: Schema.NullOr(Schema.Struct({
      slot: Schema.BigInt,
      blockTime: Schema.NullOr(Schema.BigInt),
      transaction: transactions[encoding],
      meta: Schema.NullOr(Meta)
    }))
  })

/** @internal */
export const getLatestBlockhash = JsonRpc.bodyMethod({
  name: "getLatestBlockhash",
  params: withCommitment,
  result: Schema.Struct({
    context: Schema.Struct({ slot: Schema.BigInt }),
    value: Schema.Struct({ blockhash: Schema.String, lastValidBlockHeight: Schema.BigInt })
  })
})

/** @internal */
export const simulateTransaction = JsonRpc.bodyMethod({
  name: "simulateTransaction",
  params: Schema.Tuple([
    SolanaWireTransaction,
    Schema.Struct({
      encoding: Schema.Literal("base64"),
      commitment: Commitment,
      sigVerify: JsonRpc.optionalOmitted(Schema.Boolean),
      replaceRecentBlockhash: JsonRpc.optionalOmitted(Schema.Boolean)
    })
  ]),
  result: Schema.Struct({
    context: Schema.Struct({ slot: Schema.BigInt }),
    value: Schema.Struct({
      err: Schema.NullOr(TransactionError),
      logs: Schema.NullOr(Schema.Array(Schema.String)),
      unitsConsumed: Schema.NullOr(Schema.BigInt)
    })
  })
})

/** @internal */
export const getRecentPrioritizationFees = JsonRpc.bodyMethod({
  name: "getRecentPrioritizationFees",
  params: Schema.Tuple([Schema.Array(SolanaAddress)]),
  result: Schema.Array(Schema.Struct({ slot: Schema.BigInt, prioritizationFee: Schema.BigInt }))
})

/** @internal */
export const sendTransaction = JsonRpc.bodyMethod({
  name: "sendTransaction",
  params: Schema.Tuple([
    SolanaWireTransaction,
    Schema.Struct({
      encoding: Schema.Literal("base64"),
      skipPreflight: JsonRpc.optionalOmitted(Schema.Boolean),
      preflightCommitment: JsonRpc.optionalOmitted(Commitment),
      maxRetries: JsonRpc.optionalOmitted(Schema.Int)
    })
  ]),
  result: SolanaTransactionHash
})

// the standard methods of https://solana.com/docs/rpc/http, by section: blocks and slots, accounts, tokens,
// transactions, cluster, inflation

// a float as `f64` writes it ("0.0"), or an integer from a server that drops the fraction
const Float = Schema.Union([Schema.Number, NumberFromBigInt])

const Slots = Schema.Array(Schema.BigInt)

const Reward = Schema.Struct({
  pubkey: SolanaAddress,
  lamports: Schema.BigInt,
  postBalance: Schema.BigInt,
  rewardType: Schema.NullOr(Schema.String),
  commission: optionalNullable(NumberFromBigInt)
})

/** @internal */
export const getBlock = JsonRpc.bodyMethod({
  name: "getBlock",
  params: Schema.Tuple([
    JsonRpc.BigIntFromInt,
    Schema.Struct({
      commitment: Commitment,
      encoding: Schema.Literal("base64"),
      transactionDetails: Schema.Literals(["full", "signatures", "none"]),
      rewards: Schema.Boolean,
      maxSupportedTransactionVersion: Schema.Literal(maxSupportedTransactionVersion)
    })
  ]),
  // `null` when the node has no block for the slot
  result: Schema.NullOr(Schema.Struct({
    blockhash: Schema.String,
    previousBlockhash: Schema.String,
    parentSlot: Schema.BigInt,
    blockTime: Schema.NullOr(Schema.BigInt),
    blockHeight: Schema.NullOr(Schema.BigInt),
    // with `transactionDetails: "full"`
    transactions: Schema.optionalKey(Schema.Array(Schema.Struct({
      transaction: transactions.base64,
      meta: Schema.NullOr(Meta),
      version: Schema.optionalKey(Schema.Union([Schema.Literal("legacy"), NumberFromBigInt]))
    }))),
    // with `transactionDetails: "signatures"`
    signatures: Schema.optionalKey(Schema.Array(SolanaTransactionHash)),
    rewards: Schema.optionalKey(Schema.Array(Reward))
  }))
})

/** @internal */
export const getBlockCommitment = JsonRpc.bodyMethod({
  name: "getBlockCommitment",
  params: Schema.Tuple([JsonRpc.BigIntFromInt]),
  result: Schema.Struct({ commitment: Schema.NullOr(Slots), totalStake: Schema.BigInt })
})

/** @internal */
export const getBlockProduction = JsonRpc.bodyMethod({
  name: "getBlockProduction",
  params: Schema.Tuple([Schema.Struct({
    commitment: Commitment,
    identity: JsonRpc.optionalOmitted(SolanaAddress),
    range: JsonRpc.optionalOmitted(Schema.Struct({
      firstSlot: JsonRpc.BigIntFromInt,
      lastSlot: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt)
    }))
  })]),
  result: withContext(Schema.Struct({
    byIdentity: Schema.Record(SolanaAddress, Schema.Tuple([Schema.BigInt, Schema.BigInt])),
    range: Schema.Struct({ firstSlot: Schema.BigInt, lastSlot: Schema.BigInt })
  }))
})

/** @internal */
export const getBlocks = JsonRpc.bodyMethod({
  name: "getBlocks",
  // the node reads a second parameter as the end slot or as the config
  params: Schema.Union([
    Schema.Tuple([JsonRpc.BigIntFromInt, JsonRpc.BigIntFromInt, Schema.Struct({ commitment: Commitment })]),
    Schema.Tuple([JsonRpc.BigIntFromInt, Schema.Struct({ commitment: Commitment })])
  ]),
  result: Slots
})

/** @internal */
export const getFirstAvailableBlock = JsonRpc.bodyMethod({
  name: "getFirstAvailableBlock",
  params: NoParams,
  result: Schema.BigInt
})

/** @internal */
export const minimumLedgerSlot = JsonRpc.bodyMethod({
  name: "minimumLedgerSlot",
  params: NoParams,
  result: Schema.BigInt
})

/** @internal */
export const getHighestSnapshotSlot = JsonRpc.bodyMethod({
  name: "getHighestSnapshotSlot",
  params: NoParams,
  result: Schema.Struct({ full: Schema.BigInt, incremental: optionalNullable(Schema.BigInt) })
})

/** @internal */
export const getMaxRetransmitSlot = JsonRpc.bodyMethod({
  name: "getMaxRetransmitSlot",
  params: NoParams,
  result: Schema.BigInt
})

/** @internal */
export const getMaxShredInsertSlot = JsonRpc.bodyMethod({
  name: "getMaxShredInsertSlot",
  params: NoParams,
  result: Schema.BigInt
})

/** @internal */
export const getSlotLeader = JsonRpc.bodyMethod({
  name: "getSlotLeader",
  params: Schema.Tuple([Schema.Struct({
    commitment: Commitment,
    minContextSlot: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt)
  })]),
  result: SolanaAddress
})

/**
 * The largest `limit` of `getSlotLeaders`: `MAX_GET_SLOT_LEADERS` in
 * https://github.com/anza-xyz/agave/blob/master/rpc-client-types/src/request.rs.
 *
 * @internal
 */
export const maxSlotLeadersLimit = 5000

/** @internal */
export const getSlotLeaders = JsonRpc.bodyMethod({
  name: "getSlotLeaders",
  params: Schema.Tuple([JsonRpc.BigIntFromInt, Schema.Int]),
  result: Schema.Array(SolanaAddress)
})

/** @internal */
export const getLeaderSchedule = JsonRpc.bodyMethod({
  name: "getLeaderSchedule",
  params: Schema.Tuple([
    // `null` for the current epoch
    Schema.NullOr(JsonRpc.BigIntFromInt),
    Schema.Struct({ commitment: Commitment, identity: JsonRpc.optionalOmitted(SolanaAddress) })
  ]),
  // `null` for an epoch the node has no schedule for; the slots are indexes in the epoch
  result: Schema.NullOr(Schema.Record(SolanaAddress, Indexes))
})

/** @internal */
export const getRecentPerformanceSamples = JsonRpc.bodyMethod({
  name: "getRecentPerformanceSamples",
  params: Schema.Union([NoParams, Schema.Tuple([Schema.Int])]),
  result: Schema.Array(Schema.Struct({
    slot: Schema.BigInt,
    numTransactions: Schema.BigInt,
    numNonVoteTransactions: Schema.BigInt,
    numSlots: Schema.BigInt,
    samplePeriodSecs: NumberFromBigInt
  }))
})

/** @internal */
export const getMultipleAccounts = (encoding: keyof typeof accountData) =>
  JsonRpc.bodyMethod({
    name: "getMultipleAccounts",
    params: Schema.Tuple([Schema.Array(SolanaAddress), accountConfig(encoding)]),
    result: withContext(Schema.Array(Schema.NullOr(account(encoding))))
  })

const AccountFilter = Schema.Union([
  Schema.Struct({ dataSize: Schema.Int }),
  Schema.Struct({
    memcmp: Schema.Struct({
      offset: Schema.Int,
      bytes: Schema.String,
      encoding: JsonRpc.optionalOmitted(Schema.Literals(["base58", "base64"]))
    })
  }),
  Schema.Literal("tokenAccountState")
])

/** @internal */
export const getProgramAccounts = (encoding: keyof typeof accountData) =>
  JsonRpc.bodyMethod({
    name: "getProgramAccounts",
    params: Schema.Tuple([
      SolanaAddress,
      Schema.Struct({
        commitment: Commitment,
        encoding: Schema.Literal(encoding),
        filters: JsonRpc.optionalOmitted(Schema.Array(AccountFilter)),
        // the reply carries its context slot only with `withContext`
        withContext: Schema.Literal(true),
        minContextSlot: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt)
      })
    ]),
    result: withContext(Schema.Array(Schema.Struct({ pubkey: SolanaAddress, account: account(encoding) })))
  })

/** @internal */
export const getLargestAccounts = JsonRpc.bodyMethod({
  name: "getLargestAccounts",
  params: Schema.Tuple([Schema.Struct({
    commitment: Commitment,
    filter: JsonRpc.optionalOmitted(Schema.Literals(["circulating", "nonCirculating"]))
  })]),
  result: withContext(Schema.Array(Schema.Struct({ address: SolanaAddress, lamports: Schema.BigInt })))
})

/** @internal */
export const getMinimumBalanceForRentExemption = JsonRpc.bodyMethod({
  name: "getMinimumBalanceForRentExemption",
  params: Schema.Tuple([Schema.Int, Schema.Struct({ commitment: Commitment })]),
  result: Schema.BigInt
})

/** @internal */
export const getTokenAccountBalance = JsonRpc.bodyMethod({
  name: "getTokenAccountBalance",
  params: Schema.Tuple([SolanaAddress, Schema.Struct({ commitment: Commitment })]),
  result: withContext(TokenAmount)
})

/** @internal */
export const getTokenLargestAccounts = JsonRpc.bodyMethod({
  name: "getTokenLargestAccounts",
  params: Schema.Tuple([SolanaAddress, Schema.Struct({ commitment: Commitment })]),
  result: withContext(Schema.Array(Schema.StructWithRest(
    Schema.Struct({ address: SolanaAddress, amount: Schema.BigIntFromString, decimals: NumberFromBigInt }),
    [Rest]
  )))
})

/** @internal */
export const getTokenSupply = JsonRpc.bodyMethod({
  name: "getTokenSupply",
  params: Schema.Tuple([SolanaAddress, Schema.Struct({ commitment: Commitment })]),
  result: withContext(TokenAmount)
})

const contextConfig = Schema.Struct({
  commitment: Commitment,
  minContextSlot: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt)
})

/** @internal */
export const getFeeForMessage = JsonRpc.bodyMethod({
  name: "getFeeForMessage",
  params: Schema.Tuple([Schema.String, contextConfig]),
  // `null` when the message's blockhash has expired
  result: withContext(Schema.NullOr(Schema.BigInt))
})

/** @internal */
export const getTransactionCount = JsonRpc.bodyMethod({
  name: "getTransactionCount",
  params: Schema.Tuple([contextConfig]),
  result: Schema.BigInt
})

/** @internal */
export const isBlockhashValid = JsonRpc.bodyMethod({
  name: "isBlockhashValid",
  params: Schema.Tuple([Schema.String, contextConfig]),
  result: withContext(Schema.Boolean)
})

/** @internal */
export const requestAirdrop = JsonRpc.bodyMethod({
  name: "requestAirdrop",
  params: Schema.Tuple([SolanaAddress, JsonRpc.BigIntFromInt, Schema.Struct({ commitment: Commitment })]),
  result: SolanaTransactionHash
})

/** @internal */
export const getHealth = JsonRpc.bodyMethod({ name: "getHealth", params: NoParams, result: Schema.Literal("ok") })

/** @internal */
export const getVersion = JsonRpc.bodyMethod({
  name: "getVersion",
  params: NoParams,
  result: Schema.Struct({ "solana-core": Schema.String, "feature-set": optionalNullable(NumberFromBigInt) })
})

/** @internal */
export const getIdentity = JsonRpc.bodyMethod({
  name: "getIdentity",
  params: NoParams,
  result: Schema.Struct({ identity: SolanaAddress })
})

/** @internal */
export const getClusterNodes = JsonRpc.bodyMethod({
  name: "getClusterNodes",
  params: NoParams,
  // the socket addresses, `version`, `featureSet` and `shredVersion` kept raw
  result: Schema.Array(Schema.StructWithRest(Schema.Struct({ pubkey: SolanaAddress }), [Rest]))
})

/** @internal */
export const getEpochSchedule = JsonRpc.bodyMethod({
  name: "getEpochSchedule",
  params: NoParams,
  result: Schema.Struct({
    slotsPerEpoch: Schema.BigInt,
    leaderScheduleSlotOffset: Schema.BigInt,
    warmup: Schema.Boolean,
    firstNormalEpoch: Schema.BigInt,
    firstNormalSlot: Schema.BigInt
  })
})

/** @internal */
export const getSupply = JsonRpc.bodyMethod({
  name: "getSupply",
  params: Schema.Tuple([Schema.Struct({
    commitment: Commitment,
    excludeNonCirculatingAccountsList: JsonRpc.optionalOmitted(Schema.Boolean)
  })]),
  result: withContext(Schema.Struct({
    total: Schema.BigInt,
    circulating: Schema.BigInt,
    nonCirculating: Schema.BigInt,
    nonCirculatingAccounts: Schema.Array(SolanaAddress)
  }))
})

const VoteAccount = Schema.Struct({
  votePubkey: SolanaAddress,
  nodePubkey: SolanaAddress,
  activatedStake: Schema.BigInt,
  epochVoteAccount: Schema.Boolean,
  commission: NumberFromBigInt,
  lastVote: Schema.BigInt,
  // `[epoch, credits, previousCredits]`
  epochCredits: Schema.Array(Schema.Tuple([Schema.BigInt, Schema.BigInt, Schema.BigInt])),
  rootSlot: Schema.BigInt
})

/** @internal */
export const getVoteAccounts = JsonRpc.bodyMethod({
  name: "getVoteAccounts",
  params: Schema.Tuple([Schema.Struct({
    commitment: Commitment,
    votePubkey: JsonRpc.optionalOmitted(SolanaAddress),
    keepUnstakedDelinquents: JsonRpc.optionalOmitted(Schema.Boolean),
    delinquentSlotDistance: JsonRpc.optionalOmitted(Schema.Int)
  })]),
  result: Schema.Struct({ current: Schema.Array(VoteAccount), delinquent: Schema.Array(VoteAccount) })
})

/** @internal */
export const getStakeMinimumDelegation = JsonRpc.bodyMethod({
  name: "getStakeMinimumDelegation",
  params: withCommitment,
  result: withContext(Schema.BigInt)
})

/** @internal */
export const getInflationGovernor = JsonRpc.bodyMethod({
  name: "getInflationGovernor",
  params: withCommitment,
  result: Schema.Struct({ initial: Float, terminal: Float, taper: Float, foundation: Float, foundationTerm: Float })
})

/** @internal */
export const getInflationRate = JsonRpc.bodyMethod({
  name: "getInflationRate",
  params: NoParams,
  result: Schema.Struct({ total: Float, validator: Float, foundation: Float, epoch: Schema.BigInt })
})

/** @internal */
export const getInflationReward = JsonRpc.bodyMethod({
  name: "getInflationReward",
  params: Schema.Tuple([
    Schema.Array(SolanaAddress),
    Schema.Struct({
      commitment: Commitment,
      epoch: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt),
      minContextSlot: JsonRpc.optionalOmitted(JsonRpc.BigIntFromInt)
    })
  ]),
  // `null` for an address without a reward in the epoch
  result: Schema.Array(Schema.NullOr(Schema.Struct({
    epoch: Schema.BigInt,
    effectiveSlot: Schema.BigInt,
    amount: Schema.BigInt,
    postBalance: Schema.BigInt,
    commission: optionalNullable(NumberFromBigInt)
  })))
})
