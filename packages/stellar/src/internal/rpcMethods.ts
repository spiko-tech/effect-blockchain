import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import * as Schema from "effect/Schema"
import { StellarContractAddress } from "../StellarAddress.ts"
import { StellarContractEvent } from "../StellarContractEvent.ts"
import { StellarTransactionHash } from "../StellarTransactionHash.ts"
import { StellarTransactionEnvelopeXdr } from "../StellarXdr.ts"
import { LedgerFromNumber } from "./LedgerFromNumber.ts"

const NoParams = Schema.Undefined

/**
 * An RPC paging cursor or event id: a 19-digit TOID and a 10-digit event index.
 *
 * @internal
 */
export const Cursor = Schema.String.check(Schema.isPattern(/^\d{19}-\d{10}$/u))

/** @internal */
export const getNetwork = JsonRpc.method({
  name: "getNetwork",
  params: NoParams,
  result: Schema.Struct({ passphrase: Schema.String, protocolVersion: Schema.Int })
})

/** @internal */
export const getLatestLedger = JsonRpc.method({
  name: "getLatestLedger",
  params: NoParams,
  result: Schema.Struct({ id: Schema.String, protocolVersion: Schema.Int, sequence: LedgerFromNumber })
})

/** @internal */
export const getVersionInfo = JsonRpc.method({
  name: "getVersionInfo",
  params: NoParams,
  result: Schema.Struct({
    version: Schema.String,
    commitHash: Schema.String,
    buildTimestamp: Schema.String,
    captiveCoreVersion: Schema.String,
    protocolVersion: Schema.Int
  })
})

/** @internal */
export const getHealth = JsonRpc.method({
  name: "getHealth",
  params: NoParams,
  result: Schema.Struct({ latestLedger: LedgerFromNumber, oldestLedger: LedgerFromNumber })
})

/**
 * The filters per `getEvents` request and the topic patterns per filter (`MaxFiltersLimit` and `MaxTopicsLimit` in
 * https://github.com/stellar/go-stellar-sdk/blob/main/protocols/rpc/get_events.go).
 *
 * @internal
 */
export const MAX_FILTERS = 5

/** @internal */
export const MAX_TOPICS = 5

/** @internal */
export const getEvents = JsonRpc.method({
  name: "getEvents",
  params: Schema.Struct({
    // `endLedger` is exclusive, and both bounds must be left out when paging with a cursor
    startLedger: Schema.optionalKey(LedgerFromNumber),
    endLedger: Schema.optionalKey(LedgerFromNumber),
    filters: Schema.Array(Schema.Struct({
      type: Schema.Literal("contract"),
      contractIds: Schema.Array(StellarContractAddress),
      topics: Schema.optionalKey(Schema.Array(Schema.Array(Schema.String)))
    })),
    pagination: Schema.Struct({ cursor: Schema.optionalKey(Cursor), limit: Schema.Int })
  }),
  result: Schema.Struct({ events: Schema.Array(StellarContractEvent), cursor: Cursor, latestLedger: LedgerFromNumber })
})

/** @internal */
export const getLedgers = JsonRpc.method({
  name: "getLedgers",
  params: Schema.Struct({
    startLedger: Schema.optionalKey(LedgerFromNumber),
    pagination: Schema.Struct({ limit: Schema.optionalKey(Schema.Int), cursor: Schema.optionalKey(Schema.String) })
  }),
  result: Schema.Struct({
    ledgers: Schema.Array(
      Schema.Struct({ sequence: LedgerFromNumber, closeTime: Schema.FiniteFromString, metadataXdr: Schema.String })
        .pipe(
          Schema.encodeKeys({ closeTime: "ledgerCloseTime" })
        )
    ),
    // the sequence of the last ledger of the page, the next page starting one above (stellar-rpc `parseCursor`)
    cursor: Schema.String.check(Schema.isPattern(/^\d+$/u)),
    latestLedger: LedgerFromNumber,
    oldestLedger: LedgerFromNumber
  })
})

/** @internal */
export const getLedgerEntries = JsonRpc.method({
  name: "getLedgerEntries",
  params: Schema.Struct({ keys: Schema.Array(Schema.String) }),
  result: Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        xdr: Schema.String,
        lastModifiedLedger: LedgerFromNumber,
        extXdr: Schema.optionalKey(Schema.String)
      }).pipe(
        Schema.encodeKeys({ lastModifiedLedger: "lastModifiedLedgerSeq" })
      )
    ),
    latestLedger: LedgerFromNumber
  })
})

const stroops = Schema.BigIntFromString

const feeDistribution = Schema.Struct({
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
  p90: stroops,
  p95: stroops,
  p99: stroops,
  transactionCount: Schema.FiniteFromString,
  ledgerCount: Schema.Int
})

/** @internal */
export const getFeeStats = JsonRpc.method({
  name: "getFeeStats",
  params: NoParams,
  result: Schema.Struct({
    inclusionFee: feeDistribution,
    sorobanInclusionFee: feeDistribution,
    latestLedger: LedgerFromNumber
  })
})

/** @internal */
export const sendTransaction = JsonRpc.method({
  name: "sendTransaction",
  params: Schema.Struct({ transaction: StellarTransactionEnvelopeXdr }),
  result: Schema.Struct({
    status: Schema.Literals(["PENDING", "DUPLICATE", "TRY_AGAIN_LATER", "ERROR"]),
    hash: StellarTransactionHash,
    latestLedger: LedgerFromNumber,
    errorResultXdr: Schema.optionalKey(Schema.String)
  })
})

/** @internal */
export const simulateTransaction = JsonRpc.method({
  name: "simulateTransaction",
  params: Schema.Struct({ transaction: StellarTransactionEnvelopeXdr }),
  result: Schema.Union([
    Schema.Struct({ error: Schema.String, latestLedger: LedgerFromNumber }),
    Schema.Struct({
      transactionData: Schema.String,
      minResourceFee: Schema.BigIntFromString,
      // absent for the operations that return nothing: `extendFootprintTtl` and `restoreFootprint`
      results: Schema.optionalKey(
        Schema.Array(Schema.Struct({ auth: Schema.Array(Schema.String), xdr: Schema.String }))
      ),
      // the `restoreFootprint` transaction to send first when the invocation touches archived entries
      restorePreamble: Schema.optionalKey(
        Schema.Struct({ transactionData: Schema.String, minResourceFee: Schema.BigIntFromString })
      ),
      latestLedger: LedgerFromNumber
    })
  ])
})

const ledgerRange = { latestLedger: LedgerFromNumber, oldestLedger: LedgerFromNumber }

/** @internal */
export const getTransactions = JsonRpc.method({
  name: "getTransactions",
  params: Schema.Struct({
    // must be left out when paging with a cursor
    startLedger: Schema.optionalKey(LedgerFromNumber),
    pagination: Schema.Struct({ limit: Schema.optionalKey(Schema.Int), cursor: Schema.optionalKey(Schema.String) })
  }),
  result: Schema.Struct({
    transactions: Schema.Array(
      Schema.Struct({
        status: Schema.Literals(["SUCCESS", "FAILED"]),
        hash: StellarTransactionHash,
        ledger: LedgerFromNumber,
        // a number here, a string in `getTransaction`
        createdAt: Schema.Int,
        applicationOrder: Schema.Int,
        feeBump: Schema.Boolean,
        envelopeXdr: Schema.String,
        resultXdr: Schema.String,
        resultMetaXdr: Schema.String,
        // only on nodes with `ENABLE_SOROBAN_DIAGNOSTIC_EVENTS`
        diagnosticEventsXdr: Schema.optionalKey(Schema.Array(Schema.String)),
        // stellar-rpc 23 and later
        events: Schema.optionalKey(Schema.Struct({
          transactionEventsXdr: Schema.Array(Schema.String),
          contractEventsXdr: Schema.Array(Schema.Array(Schema.String))
        }))
      }).pipe(Schema.encodeKeys({ hash: "txHash" }))
    ),
    // the TOID of the last transaction of the page
    cursor: Schema.String.check(Schema.isPattern(/^\d+$/u)),
    ...ledgerRange
  })
})

/** @internal */
export const getTransaction = JsonRpc.method({
  name: "getTransaction",
  // 64 hexadecimal characters: the RPC refuses a `0x` prefix
  params: Schema.Struct({ hash: Schema.String }),
  result: Schema.Union([
    // stellar-rpc fills the other fields with zero values
    Schema.Struct({ status: Schema.Literal("NOT_FOUND"), ...ledgerRange }),
    Schema.Struct({
      status: Schema.Literals(["SUCCESS", "FAILED"]),
      ...ledgerRange,
      ledger: LedgerFromNumber,
      createdAt: Schema.FiniteFromString,
      applicationOrder: Schema.Int,
      feeBump: Schema.Boolean,
      envelopeXdr: Schema.String,
      resultXdr: Schema.String,
      resultMetaXdr: Schema.String
    })
  ])
})
