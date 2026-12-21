import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { SolanaAddress } from "@effect-blockchain/solana/SolanaAddress"
import * as SolanaNetwork from "@effect-blockchain/solana/SolanaNetwork"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import { SolanaTransactionHash } from "@effect-blockchain/solana/SolanaTransactionHash"
import { SolanaWireTransaction } from "@effect-blockchain/solana/SolanaWireTransaction"
import { describe, expect, it } from "@effect/vitest"
import * as Arr from "effect/Array"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"

const WIRE = SolanaWireTransaction.make("AQ==")

type Reply = { readonly result: Schema.Json } | { readonly error: { code: number; message: string } } | Response
type Node = Record<
  string,
  (params: ReadonlyArray<Schema.Json>, signal: AbortSignal | null | undefined) => Reply | Promise<Reply>
>

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
const ADDRESS = SolanaAddress.make("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
const OWNER = SolanaAddress.make("5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9")
const SIGNATURE = SolanaTransactionHash.make(
  "5UfDuX7WXYZdgnWkLhKnga5PsaFdMNQdi5SBPYB4RY5UBbQDN3kQz3VEABDaGbNkYPhGMaFKaLwUMcnMnEHG77v"
)
const OLDER = SolanaTransactionHash.make(
  "4UfDuX7WXYZdgnWkLhKnga5PsaFdMNQdi5SBPYB4RY5UBbQDN3kQz3VEABDaGbNkYPhGMaFKaLwUMcnMnEHG77v"
)

const defaults: Node = { getGenesisHash: () => ({ result: MAINNET_GENESIS }) }

// one fake fetch serving every endpoint, routed by host: `https://<name>.rpc.test/secret-key`
const setup = (nodes: Record<string, Node>, network: SolanaNetwork.SolanaNetworkInput = "Solana") => {
  const calls: Array<string> = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const name = new URL(String(input)).hostname.split(".")[0]
    const body: { id: number; method: string; params: ReadonlyArray<Schema.Json> } = JSON.parse(
      await new Response(init?.body).text()
    )
    calls.push(`${name}:${body.method}`)
    const handler = nodes[name]?.[body.method] ?? defaults[body.method]
    const reply = handler === undefined
      ? { error: { code: -32601, message: "method not found" } }
      : await handler(body.params, init?.signal)
    return reply instanceof Response ? reply : Response.json({ jsonrpc: "2.0", id: body.id, ...reply })
  }
  const names = Object.keys(nodes)
  if (!Arr.isReadonlyArrayNonEmpty(names)) throw new Error("setup needs at least one endpoint")
  const endpoints = Arr.map(names, (name) => ({ name, url: Redacted.make(`https://${name}.rpc.test/secret-key`) }))
  const layer = SolanaRpc.layer({ network, endpoints, retries: 0 }).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
  )
  const run = <A, E>(f: (rpc: SolanaRpc.SolanaRpc["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function*() {
      return yield* f(yield* SolanaRpc.SolanaRpc)
    }).pipe(Effect.provide(layer))
  return { calls, fetch, run }
}

const slot = (value: number) => () => ({ result: value })
const confirmed = { commitment: "confirmed" } as const
const raw = (body: string) => () =>
  new Response(`{"jsonrpc":"2.0","id":1,${body}}`, { headers: { "content-type": "application/json" } })

describe("SolanaRpc", () => {
  it.effect("decodes getGenesisHash, getSlot and getSignaturesForAddress", () => {
    const { run } = setup({
      a: {
        getSlot: slot(300),
        getSignaturesForAddress: () => ({
          result: [
            { signature: SIGNATURE, slot: 12, blockTime: 1700000000, err: null, memo: null, confirmationStatus: "x" },
            { signature: OLDER, slot: 11, blockTime: null, err: { InstructionError: [0, { Custom: 1 }] }, memo: "m" }
          ]
        })
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getGenesisHash).toBe(MAINNET_GENESIS)
        expect(yield* rpc.getSlot(confirmed)).toBe(BigInt(300))
        expect(yield* rpc.getSignaturesForAddress({ address: ADDRESS, ...confirmed })).toStrictEqual([
          { signature: SIGNATURE, slot: BigInt(12), blockTime: BigInt(1700000000), err: null, memo: null },
          {
            signature: OLDER,
            slot: BigInt(11),
            blockTime: null,
            err: { InstructionError: ["0", { Custom: "1" }] },
            memo: "m"
          }
        ])
      })
    )
  })

  it.effect("encodes getSignaturesForAddress params and leaves undefined keys out", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { run } = setup({
      a: {
        getSignaturesForAddress: (p) => {
          params = p
          return { result: [] }
        }
      }
    })
    return run((rpc) =>
      rpc.getSignaturesForAddress({
        address: ADDRESS,
        before: SIGNATURE,
        until: OLDER,
        limit: 1000,
        commitment: "finalized",
        minContextSlot: BigInt(42)
      }).pipe(
        Effect.map(() =>
          expect(params).toStrictEqual([ADDRESS, {
            before: SIGNATURE,
            until: OLDER,
            limit: 1000,
            commitment: "finalized",
            minContextSlot: 42
          }])
        ),
        Effect.andThen(rpc.getSignaturesForAddress({ address: ADDRESS, before: undefined, ...confirmed })),
        Effect.map(() => expect(params).toStrictEqual([ADDRESS, { commitment: "confirmed" }]))
      )
    )
  })

  it.effect("returns getTransaction with u64 values exact", () => {
    let params: ReadonlyArray<Schema.Json> = []
    const { run } = setup({
      a: {
        getTransaction: (p) => {
          params = p
          return raw(
            `"result":{"slot":12,"blockTime":1700000000,"transaction":["AQID","base64"],"version":0,` +
              `"meta":{"err":{"InstructionError":[0,{"Custom":1}]},"fee":5000,"preBalances":[18446744073709551615],` +
              `"postBalances":[18446744073709546615],"logMessages":["ok"]}}`
          )()
        }
      }
    })
    return run((rpc) => rpc.getTransaction({ signature: SIGNATURE, ...confirmed })).pipe(Effect.map((tx) => {
      expect(params).toStrictEqual([SIGNATURE, {
        commitment: "confirmed",
        encoding: "base64",
        maxSupportedTransactionVersion: 1
      }])
      expect(tx).toStrictEqual({
        slot: BigInt(12),
        blockTime: BigInt(1700000000),
        transaction: "AQID",
        // the error and the fields the library does not type kept as JSON
        meta: {
          err: { InstructionError: ["0", { Custom: "1" }] },
          fee: BigInt(5000),
          preBalances: [BigInt("18446744073709551615")],
          postBalances: [BigInt("18446744073709546615")],
          logMessages: ["ok"]
        }
      })
    }))
  })

  it.effect("returns getTransaction in json, with or without address table lookups", () => {
    const params: Array<ReadonlyArray<Schema.Json>> = []
    const message = {
      accountKeys: [ADDRESS],
      header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [{ programIdIndex: 1, accounts: [0, 2], data: "3Bxs", stackHeight: null }]
    }
    const lookups = [{ accountKey: ADDRESS, writableIndexes: [3], readonlyIndexes: [] }]
    const replies = [message, { ...message, addressTableLookups: lookups }]
    const { run } = setup({
      a: {
        getTransaction: (p) => {
          params.push(p)
          const reply = replies[params.length - 1]
          return {
            result: { slot: 12, blockTime: null, transaction: { signatures: [SIGNATURE], message: reply }, meta: null }
          }
        }
      }
    })
    const instructions = [{ programIdIndex: 1, accounts: [0, 2], data: "3Bxs" }]
    return run((rpc) =>
      Effect.all([1, 2].map(() => rpc.getTransaction({ signature: SIGNATURE, ...confirmed, encoding: "json" })))
    ).pipe(Effect.map(([legacy, v0]) => {
      expect(params[0]).toStrictEqual([SIGNATURE, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 1
      }])
      expect(legacy?.transaction.message).toStrictEqual({ ...message, instructions })
      expect(v0?.transaction.message).toStrictEqual({ ...message, instructions, addressTableLookups: lookups })
    }))
  })

  it.effect("keeps a u64 slot above 2^53 exact", () =>
    setup({ a: { getSlot: raw(`"result":9007199254740993`) } }).run((rpc) => rpc.getSlot(confirmed)).pipe(
      Effect.map((value) => expect(value).toBe(BigInt("9007199254740993")))
    ))

  it.effect("falls back when getTransaction returns null", () => {
    const tx = { slot: 1, blockTime: null, transaction: ["AQID", "base64"], meta: null }
    const { calls, run } = setup({
      a: { getTransaction: () => ({ result: null }) },
      b: { getTransaction: () => ({ result: tx }) }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect((yield* rpc.getTransaction({ signature: SIGNATURE, ...confirmed })).meta).toBeNull()
        expect(calls).toStrictEqual(["a:getGenesisHash", "a:getTransaction", "b:getGenesisHash", "b:getTransaction"])
        const pruned = setup({ a: { getTransaction: () => ({ result: null }) } })
        const error = yield* pruned.run((rpc) =>
          Effect.flip(rpc.getTransaction({ signature: SIGNATURE, ...confirmed }))
        )
        expect(error).toMatchObject({ reason: { _tag: "Pruned" }, method: "getTransaction" })
        expect(error.message).toBe("getTransaction failed on a: Pruned")
      })
    )
  })

  it.effect("reads an unknown signature and the lowest slot of the ledger on one endpoint", () => {
    const unknown = () => ({ result: { context: { slot: 500 }, value: [null] } })
    const { calls, run } = setup({
      // `a` cannot say where its ledger starts: none of its answers is used
      a: { getSlot: slot(470), getSignatureStatuses: unknown, getFirstAvailableBlock: slot(0) },
      // the first available block is the one of a long-term storage, below the node's own ledger
      b: {
        getSlot: slot(468),
        getSignatureStatuses: unknown,
        getFirstAvailableBlock: slot(0),
        minimumLedgerSlot: slot(320)
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getRetainedSignatureStatus({ signature: SIGNATURE })).toStrictEqual({
          slot: BigInt(500),
          // the finalized slot of the endpoint that answered, behind its processed slot
          finalizedSlot: BigInt(468),
          value: null,
          lowestSlot: BigInt(320)
        })
        expect(calls.filter((call) => !call.endsWith("getGenesisHash")).sort()).toStrictEqual([
          "a:getFirstAvailableBlock",
          "a:getSignatureStatuses",
          "a:getSlot",
          "a:minimumLedgerSlot",
          "b:getFirstAvailableBlock",
          "b:getSignatureStatuses",
          "b:getSlot",
          "b:minimumLedgerSlot"
        ])
      })
    )
  })

  it.effect("takes the highest of the first available block and the minimum ledger slot", () => {
    const { run } = setup({
      a: {
        getSlot: slot(470),
        getSignatureStatuses: () => ({ result: { context: { slot: 500 }, value: [null] } }),
        getFirstAvailableBlock: slot(410),
        minimumLedgerSlot: slot(400)
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect((yield* rpc.getRetainedSignatureStatus({ signature: SIGNATURE })).lowestSlot).toBe(BigInt(410))
      })
    )
  })

  it.effect("reads a known signature over the history without the lowest slot of the ledger", () => {
    const status = { slot: 90, confirmations: null, err: null, confirmationStatus: "finalized" }
    const { calls, run } = setup({
      a: {
        getSlot: (params) => {
          expect(params).toStrictEqual([{ commitment: "finalized" }])
          return { result: 470 }
        },
        getSignatureStatuses: (params) => {
          expect(params).toStrictEqual([[SIGNATURE], { searchTransactionHistory: true }])
          return { result: { context: { slot: 500 }, value: [status] } }
        }
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getRetainedSignatureStatus({ signature: SIGNATURE })).toStrictEqual({
          slot: BigInt(500),
          finalizedSlot: BigInt(470),
          value: { ...status, slot: BigInt(90) },
          lowestSlot: undefined
        })
        // the finalized slot is read before the status
        expect(calls).toStrictEqual(["a:getGenesisHash", "a:getSlot", "a:getSignatureStatuses"])
      })
    )
  })

  it.effect("maps minContextSlot not reached to Lagging and falls back", () => {
    const { calls, run } = setup({
      a: {
        getSignaturesForAddress: () => ({
          error: { code: -32016, message: "Minimum context slot has not been reached" }
        })
      },
      b: { getSignaturesForAddress: () => ({ result: [] }) }
    })
    return run((rpc) => rpc.getSignaturesForAddress({ address: ADDRESS, minContextSlot: BigInt(50), ...confirmed }))
      .pipe(Effect.map((page) => {
        expect(page).toStrictEqual([])
        expect(calls).toStrictEqual([
          "a:getGenesisHash",
          "a:getSignaturesForAddress",
          "b:getGenesisHash",
          "b:getSignaturesForAddress"
        ])
      }))
  })

  it.effect("encodes and decodes the methods sending needs, leaving undefined keys out", () => {
    const seen = new Map<string, ReadonlyArray<Schema.Json>>()
    const reply = (method: string, result: Schema.Json) => (params: ReadonlyArray<Schema.Json>) => {
      seen.set(method, params)
      return { result }
    }
    const context = { apiVersion: "4.4.1", slot: 7 }
    const { run } = setup({
      a: {
        getLatestBlockhash: reply("getLatestBlockhash", {
          context,
          value: { blockhash: "fg5jAcb27Hok8kTbs8bzgACf8SyfWF51NGoPabTJAPm", lastValidBlockHeight: 99 }
        }),
        simulateTransaction: reply("simulateTransaction", {
          context,
          value: { err: { InstructionError: [0, { Custom: 1 }] }, logs: ["log"], unitsConsumed: 150, returnData: null }
        }),
        getRecentPrioritizationFees: reply("getRecentPrioritizationFees", [{ slot: 5, prioritizationFee: 1000 }]),
        sendTransaction: reply("sendTransaction", SIGNATURE)
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getLatestBlockhash(confirmed)).toStrictEqual({
          slot: BigInt(7),
          blockhash: "fg5jAcb27Hok8kTbs8bzgACf8SyfWF51NGoPabTJAPm",
          lastValidBlockHeight: BigInt(99)
        })
        expect(
          yield* rpc.simulateTransaction({
            transaction: WIRE,
            ...confirmed,
            sigVerify: undefined,
            replaceRecentBlockhash: true
          })
        ).toStrictEqual({
          slot: BigInt(7),
          err: { InstructionError: [0, { Custom: 1 }] },
          logs: ["log"],
          unitsConsumed: BigInt(150)
        })
        expect(yield* rpc.getRecentPrioritizationFees({ addresses: [ADDRESS] })).toStrictEqual([
          { slot: BigInt(5), prioritizationFee: BigInt(1000) }
        ])
        expect(yield* rpc.sendTransaction({ transaction: WIRE, skipPreflight: undefined, maxRetries: 0 })).toBe(
          SIGNATURE
        )
        expect(
          yield* rpc.sendTransaction({ transaction: WIRE, skipPreflight: true, preflightCommitment: "confirmed" })
        )
          .toBe(SIGNATURE)
        expect(Object.fromEntries(seen)).toStrictEqual({
          getLatestBlockhash: [confirmed],
          simulateTransaction: ["AQ==", { encoding: "base64", ...confirmed, replaceRecentBlockhash: true }],
          getRecentPrioritizationFees: [[ADDRESS]],
          sendTransaction: ["AQ==", { encoding: "base64", skipPreflight: true, preflightCommitment: "confirmed" }]
        })
      })
    )
  })

  it.effect("encodes getBlockTime and getBlocksWithLimit params", () => {
    const seen = new Map<string, ReadonlyArray<Schema.Json>>()
    const reply = (method: string, result: Schema.Json) => (params: ReadonlyArray<Schema.Json>) => {
      seen.set(method, params)
      return { result }
    }
    const { run } = setup({
      a: {
        getBlockTime: reply("getBlockTime", 1700000000),
        getBlocksWithLimit: reply("getBlocksWithLimit", [10, 12])
      }
    })
    return run((rpc) =>
      Effect.gen(function*() {
        expect(yield* rpc.getBlockTime({ slot: BigInt(10) })).toBe(BigInt(1700000000))
        expect(yield* rpc.getBlocksWithLimit({ startSlot: BigInt(10), limit: 500_000, ...confirmed })).toStrictEqual(
          [BigInt(10), BigInt(12)]
        )
        expect(Object.fromEntries(seen)).toStrictEqual({
          getBlockTime: [10],
          getBlocksWithLimit: [10, 500_000, confirmed]
        })
      })
    )
  })

  it.effect("returns getBlockTime null and fails Pruned on a skipped slot", () => {
    const skipped = (code: number) => () => ({ error: { code, message: "Slot 400001264 was skipped" } })
    const { calls, run } = setup({
      a: { getBlockTime: skipped(-32007) },
      b: { getBlockTime: skipped(-32009) },
      c: { getBlockTime: () => ({ result: null }) }
    })
    return run((rpc) => rpc.getBlockTime({ slot: BigInt(400001264) })).pipe(Effect.map((time) => {
      expect(time).toBeNull()
      expect(calls.filter((call) => call.endsWith("getBlockTime"))).toStrictEqual([
        "a:getBlockTime",
        "b:getBlockTime",
        "c:getBlockTime"
      ])
    }))
  })

  it.effect("fails getBlocksWithLimit Rejected before any request when limit is above 500,000", () => {
    const { calls, run } = setup({ a: {} })
    return run((rpc) => Effect.flip(rpc.getBlocksWithLimit({ startSlot: BigInt(10), limit: 500_001, ...confirmed })))
      .pipe(Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, method: "getBlocksWithLimit" })
        expect(error.cause).toMatchObject({ message: "limit 500001 is above the maximum of 500000" })
        expect(calls).toStrictEqual([])
      }))
  })

  it.effect("encodes getTokenAccountsByOwner params and keeps the account fields it does not type", () => {
    const params: Array<ReadonlyArray<Schema.Json>> = []
    const { run } = setup({
      a: {
        getTokenAccountsByOwner: (p) => {
          params.push(p)
          return raw(
            `"result":{"context":{"apiVersion":"4.4.1","slot":7},"value":[{"pubkey":"${OWNER}","account":` +
              `{"data":["","base64"],"executable":false,"lamports":2039280,"owner":"${ADDRESS}",` +
              `"rentEpoch":18446744073709551615,"space":165}}]}`
          )()
        }
      }
    })
    return run((rpc) =>
      Effect.all([
        rpc.getTokenAccountsByOwner({ owner: OWNER, filter: { mint: OWNER }, ...confirmed }),
        rpc.getTokenAccountsByOwner({
          owner: OWNER,
          filter: { programId: ADDRESS },
          commitment: "finalized",
          minContextSlot: BigInt(42)
        })
      ])
    ).pipe(Effect.map(([accounts]) => {
      const config = { encoding: "base64", dataSlice: { offset: 0, length: 0 } }
      expect(params).toStrictEqual([
        [OWNER, { mint: OWNER }, { ...confirmed, ...config }],
        [OWNER, { programId: ADDRESS }, { commitment: "finalized", ...config, minContextSlot: 42 }]
      ])
      expect(accounts).toStrictEqual({
        slot: BigInt(7),
        value: [{
          pubkey: OWNER,
          account: {
            data: ["", "base64"],
            executable: false,
            lamports: BigInt(2039280),
            owner: ADDRESS,
            rentEpoch: "18446744073709551615",
            space: "165"
          }
        }]
      })
    }))
  })

  it.effect("maps getTokenAccountsByOwner minContextSlot not reached to Lagging and falls back", () => {
    const { calls, run } = setup({
      a: {
        getTokenAccountsByOwner: () => ({
          error: { code: -32016, message: "Minimum context slot has not been reached" }
        })
      },
      b: { getTokenAccountsByOwner: () => ({ result: { context: { slot: 50 }, value: [] } }) }
    })
    return run((rpc) =>
      rpc.getTokenAccountsByOwner({ owner: OWNER, filter: { mint: OWNER }, minContextSlot: BigInt(50), ...confirmed })
    ).pipe(Effect.map((accounts) => {
      expect(accounts).toStrictEqual({ slot: BigInt(50), value: [] })
      expect(calls).toStrictEqual([
        "a:getGenesisHash",
        "a:getTokenAccountsByOwner",
        "b:getGenesisHash",
        "b:getTokenAccountsByOwner"
      ])
    }))
  })

  it.effect("encodes getAccountInfo params and decodes the account by encoding, null when missing", () => {
    const params: Array<ReadonlyArray<Schema.Json>> = []
    const account = `"executable":false,"lamports":2039280,"owner":"${ADDRESS}","rentEpoch":18446744073709551615,` +
      `"space":82`
    const replies = [
      `"result":{"context":{"slot":7},"value":{"data":["AQ==","base64"],${account}}}`,
      `"result":{"context":{"slot":8},"value":{"data":{"parsed":{"info":{"decimals":6}},"program":"spl-token"},` +
      `${account}}}`,
      `"result":{"context":{"slot":9},"value":null}`
    ]
    const { run } = setup({
      a: {
        getAccountInfo: (p) => {
          params.push(p)
          return raw(replies[params.length - 1] ?? "")()
        }
      }
    })
    return run((rpc) =>
      Effect.all([
        rpc.getAccountInfo({ address: OWNER, encoding: "base64", ...confirmed }),
        rpc.getAccountInfo({
          address: OWNER,
          encoding: "jsonParsed",
          commitment: "finalized",
          minContextSlot: BigInt(42)
        }),
        rpc.getAccountInfo({ address: OWNER, encoding: "base64", ...confirmed })
      ])
    ).pipe(Effect.map(([base64, jsonParsed, missing]) => {
      expect(params).toStrictEqual([
        [OWNER, { ...confirmed, encoding: "base64" }],
        [OWNER, { commitment: "finalized", encoding: "jsonParsed", minContextSlot: 42 }],
        [OWNER, { ...confirmed, encoding: "base64" }]
      ])
      const fields = {
        executable: false,
        lamports: BigInt(2039280),
        owner: ADDRESS,
        rentEpoch: "18446744073709551615",
        space: "82"
      }
      expect(base64).toStrictEqual({ slot: BigInt(7), value: { data: ["AQ==", "base64"], ...fields } })
      expect(jsonParsed).toStrictEqual({
        slot: BigInt(8),
        value: { data: { parsed: { info: { decimals: "6" } }, program: "spl-token" }, ...fields }
      })
      expect(missing).toStrictEqual({ slot: BigInt(9), value: null })
    }))
  })

  it.effect("maps getAccountInfo minContextSlot not reached to Lagging and falls back", () => {
    const { calls, run } = setup({
      a: {
        getAccountInfo: () => ({ error: { code: -32016, message: "Minimum context slot has not been reached" } })
      },
      b: { getAccountInfo: () => ({ result: { context: { slot: 50 }, value: null } }) }
    })
    return run((rpc) =>
      rpc.getAccountInfo({ address: OWNER, encoding: "base64", minContextSlot: BigInt(50), ...confirmed })
    ).pipe(Effect.map((info) => {
      expect(info).toStrictEqual({ slot: BigInt(50), value: null })
      expect(calls).toStrictEqual(["a:getGenesisHash", "a:getAccountInfo", "b:getGenesisHash", "b:getAccountInfo"])
    }))
  })

  it.effect("fails getAccountInfo Lagging when no endpoint has reached minContextSlot", () => {
    const { run } = setup({
      a: {
        getAccountInfo: () => ({ error: { code: -32016, message: "Minimum context slot has not been reached" } })
      }
    })
    return run((rpc) =>
      Effect.flip(
        rpc.getAccountInfo({ address: OWNER, encoding: "jsonParsed", minContextSlot: BigInt(50), ...confirmed })
      )
    ).pipe(
      Effect.map((error) =>
        expect(error).toMatchObject({ reason: { _tag: "Lagging" }, code: -32016, method: "getAccountInfo" })
      )
    )
  })

  it.effect("fails sendTransaction Rejected with the node's message when the preflight fails", () => {
    const { run } = setup({
      a: {
        sendTransaction: () => ({
          error: { code: -32002, message: "Transaction simulation failed: Blockhash not found" }
        })
      }
    })
    return run((rpc) => Effect.flip(rpc.sendTransaction({ transaction: WIRE }))).pipe(
      Effect.map((error) =>
        expect(error).toMatchObject({
          reason: { _tag: "Rejected" },
          code: -32002,
          method: "sendTransaction",
          cause: { message: expect.stringContaining("Blockhash not found") }
        })
      )
    )
  })

  it.effect("fails sendTransaction Rejected without a request when the transaction is not base64", () => {
    const { calls, run } = setup({ a: {} })
    const transaction = "not base64" as SolanaWireTransaction
    return run((rpc) => Effect.flip(rpc.sendTransaction({ transaction }))).pipe(
      Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, method: "sendTransaction" })
        expect(calls.filter((call) => call.endsWith(":sendTransaction"))).toStrictEqual([])
      })
    )
  })

  it.effect("maps the chain error codes to reasons", () =>
    Effect.gen(function*() {
      const cases: ReadonlyArray<readonly [number, JsonRpc.CodeReason]> = [
        [429, "Unavailable"],
        [-32603, "Unavailable"],
        [-32005, "Unavailable"],
        [-32019, "Unavailable"],
        [-32016, "Lagging"],
        [-32004, "Lagging"],
        [-32014, "Lagging"],
        [-32001, "Pruned"],
        [-32007, "Pruned"],
        [-32009, "Pruned"],
        [-32011, "Pruned"],
        [-32010, "Pruned"],
        [-32602, "Rejected"]
      ]
      for (const [code, reason] of cases) {
        const error = yield* setup({ a: { getSlot: () => ({ error: { code, message: "no" } }) } }).run((rpc) =>
          Effect.flip(rpc.getSlot(confirmed))
        )
        expect(error, String(code)).toMatchObject({ reason: { _tag: reason }, code, method: "getSlot", endpoint: "a" })
        expect(error.message).toBe(`getSlot failed on a: ${reason} (${code})`)
      }
    }))

  it.effect("fails WrongNetwork on a network mismatch", () => {
    const devnet = () => ({ result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" })
    const { calls, run } = setup({ a: { getGenesisHash: devnet, getSlot: slot(1) }, b: {} })
    return run((rpc) => Effect.flip(rpc.getSlot(confirmed))).pipe(Effect.map((error) => {
      expect(error).toMatchObject({
        reason: { _tag: "WrongNetwork", actual: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" },
        method: "getGenesisHash",
        endpoint: "a"
      })
      expect(calls).toStrictEqual(["a:getGenesisHash"])
    }))
  })

  it.effect("falls back to the next endpoint through the layer", () => {
    const { calls, run } = setup({
      a: { getSlot: () => new Response("down", { status: 503 }) },
      b: { getSlot: slot(7) }
    })
    return run((rpc) => rpc.getSlot(confirmed)).pipe(Effect.map((value) => {
      expect(value).toBe(BigInt(7))
      expect(calls).toStrictEqual(["a:getGenesisHash", "a:getSlot", "b:getGenesisHash", "b:getSlot"])
    }))
  })
})

describe("layerConfig", () => {
  const endpoints = Config.all([Config.all({ name: Config.succeed("a"), url: Config.Redacted("SOLANA_RPC_URL") })])
  const run = (env: Record<string, string>) => {
    const { calls, fetch } = setup({ a: { getSlot: slot(300) } })
    const layer = SolanaRpc.layerConfig({ network: Config.succeed("Solana"), endpoints, retries: Config.succeed(0) })
      .pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))
      )
    return {
      calls,
      effect: Effect.gen(function*() {
        return yield* (yield* SolanaRpc.SolanaRpc).getSlot(confirmed)
      }).pipe(Effect.provide(layer))
    }
  }

  it.effect("builds from config", () =>
    Effect.gen(function*() {
      const { calls, effect } = run({ SOLANA_RPC_URL: "https://a.rpc.test/secret-key" })
      expect(yield* effect).toStrictEqual(BigInt(300))
      expect(calls.length).toBeGreaterThan(0)
    }))

  it.effect("fails with a ConfigError when a value is missing", () =>
    Effect.gen(function*() {
      const { calls, effect } = run({})
      expect(yield* Effect.flip(effect)).toMatchObject({ _tag: "ConfigError" })
      expect(calls).toStrictEqual([])
    }))

  it("keeps the endpoint url redacted", () => {
    SolanaRpc.layerConfig({
      network: Config.succeed("Solana"),
      // @ts-expect-error a plain string url is rejected
      endpoints: Config.all([Config.all({ name: Config.succeed("a"), url: Config.String("SOLANA_RPC_URL") })])
    })
  })
})

describe("SolanaRpc standard methods", () => {
  // every request with its params, answered by `replies` by method
  const recording = (replies: Record<string, Reply>) => {
    const sent: Array<readonly [string, ReadonlyArray<Schema.Json>]> = []
    const node: Node = Object.fromEntries(
      Object.entries(replies).map(([method, reply]) => [method, (params) => {
        sent.push([method, params])
        return reply
      }])
    )
    return { sent, ...setup({ a: node }) }
  }

  it.effect("sends getBlock with its defaults, decodes it and fails Pruned on a null block", () => {
    const { run, sent } = recording({
      getBlock: {
        result: {
          blockhash: "B",
          previousBlockhash: "P",
          parentSlot: 9,
          blockTime: null,
          blockHeight: 8,
          transactions: [{
            transaction: ["AQID", "base64"],
            meta: { err: null, fee: 5000, preBalances: [1], postBalances: [2] },
            version: "legacy"
          }],
          rewards: [{ pubkey: ADDRESS, lamports: -5, postBalance: 10, rewardType: "Fee", commission: null }]
        }
      }
    })
    return run((rpc) => rpc.getBlock({ slot: BigInt(10), ...confirmed })).pipe(
      Effect.map((block) => {
        expect(sent[0]).toStrictEqual(["getBlock", [10, {
          commitment: "confirmed",
          encoding: "base64",
          transactionDetails: "full",
          rewards: true,
          maxSupportedTransactionVersion: 1
        }]])
        expect(block).toStrictEqual({
          blockhash: "B",
          previousBlockhash: "P",
          parentSlot: BigInt(9),
          blockTime: null,
          blockHeight: BigInt(8),
          transactions: [{
            transaction: "AQID",
            meta: { err: null, fee: BigInt(5000), preBalances: [BigInt(1)], postBalances: [BigInt(2)] },
            version: "legacy"
          }],
          rewards: [{
            pubkey: ADDRESS,
            lamports: BigInt(-5),
            postBalance: BigInt(10),
            rewardType: "Fee",
            commission: null
          }]
        })
      }),
      Effect.andThen(Effect.flip(
        setup({ a: { getBlock: () => ({ result: null }) } }).run((rpc) =>
          rpc.getBlock({ slot: BigInt(10), ...confirmed, transactionDetails: "none", rewards: false })
        )
      )),
      Effect.map((error) => expect(error).toMatchObject({ reason: { _tag: "Pruned" }, method: "getBlock" }))
    )
  })

  it.effect("flattens the context of account reads and asks getProgramAccounts for it", () => {
    const account = { owner: ADDRESS, lamports: 7, executable: false, data: ["", "base64"], space: 0 }
    const { run, sent } = recording({
      getMultipleAccounts: { result: { context: { slot: 5 }, value: [account, null] } },
      getProgramAccounts: { result: { context: { slot: 6 }, value: [{ pubkey: OWNER, account }] } }
    })
    const decoded = { owner: ADDRESS, lamports: BigInt(7), executable: false, data: ["", "base64"], space: "0" }
    return run((rpc) =>
      Effect.all([
        rpc.getMultipleAccounts({ addresses: [OWNER, ADDRESS], encoding: "base64", ...confirmed }),
        rpc.getProgramAccounts({
          program: ADDRESS,
          encoding: "base64",
          filters: [{ dataSize: 165 }, { memcmp: { offset: 32, bytes: OWNER } }, "tokenAccountState"],
          ...confirmed
        })
      ])
    ).pipe(Effect.map(([accounts, program]) => {
      expect(accounts).toStrictEqual({ slot: BigInt(5), value: [decoded, null] })
      expect(program).toStrictEqual({ slot: BigInt(6), value: [{ pubkey: OWNER, account: decoded }] })
      expect(sent[1]).toStrictEqual(["getProgramAccounts", [ADDRESS, {
        commitment: "confirmed",
        encoding: "base64",
        filters: [{ dataSize: 165 }, { memcmp: { offset: 32, bytes: OWNER } }, "tokenAccountState"],
        withContext: true
      }]])
    }))
  })

  it.effect("sends getBlocks and getRecentPerformanceSamples with or without their optional position", () => {
    const { run, sent } = recording({ getBlocks: { result: [1, 2] }, getRecentPerformanceSamples: { result: [] } })
    return run((rpc) =>
      Effect.all([
        rpc.getBlocks({ startSlot: BigInt(1), ...confirmed }),
        rpc.getBlocks({ startSlot: BigInt(1), endSlot: BigInt(2), ...confirmed }),
        rpc.getRecentPerformanceSamples(),
        rpc.getRecentPerformanceSamples({ limit: 3 })
      ])
    ).pipe(Effect.map(([blocks]) => {
      expect(blocks).toStrictEqual([BigInt(1), BigInt(2)])
      expect(sent.map(([, params]) => params)).toStrictEqual([[1, confirmed], [1, 2, confirmed], [], [3]])
    }))
  })

  it.effect("fails getSlotLeaders Rejected before any request when limit is above 5,000", () => {
    const { calls, run } = setup({ a: {} })
    return run((rpc) => Effect.flip(rpc.getSlotLeaders({ startSlot: BigInt(1), limit: 5001 }))).pipe(
      Effect.map((error) => {
        expect(error).toMatchObject({ reason: { _tag: "Rejected" }, method: "getSlotLeaders" })
        expect(calls).toStrictEqual([])
      })
    )
  })

  it.effect("reads the cluster methods", () => {
    const { run } = recording({
      getHealth: { result: "ok" },
      getVersion: { result: { "solana-core": "2.2.0", "feature-set": 123 } },
      getIdentity: { result: { identity: ADDRESS } },
      getClusterNodes: { result: [{ pubkey: ADDRESS, gossip: "1.2.3.4:8001", shredVersion: 1 }] },
      // `foundation` as an integer, from a server that drops the fraction
      getInflationGovernor: {
        result: { initial: 0.08, terminal: 0.015, taper: 0.15, foundation: 0, foundationTerm: 0.0 }
      },
      getTokenLargestAccounts: {
        result: {
          context: { slot: 4 },
          value: [{ address: OWNER, amount: "18446744073709551615", decimals: 6, uiAmountString: "1" }]
        }
      },
      getFeeForMessage: { result: { context: { slot: 3 }, value: null } }
    })
    return run((rpc) =>
      Effect.all([
        rpc.getHealth,
        rpc.getVersion,
        rpc.getIdentity,
        rpc.getClusterNodes,
        rpc.getInflationGovernor(confirmed),
        rpc.getTokenLargestAccounts({ mint: ADDRESS, ...confirmed }),
        rpc.getFeeForMessage({ message: "AQ==", ...confirmed })
      ])
    ).pipe(Effect.map(([health, version, identity, nodes, governor, largest, fee]) => {
      expect(health).toBeUndefined()
      expect(version).toStrictEqual({ solanaCore: "2.2.0", featureSet: 123 })
      expect(identity).toBe(ADDRESS)
      expect(nodes).toStrictEqual([{ pubkey: ADDRESS, gossip: "1.2.3.4:8001", shredVersion: "1" }])
      expect(governor).toStrictEqual({ initial: 0.08, terminal: 0.015, taper: 0.15, foundation: 0, foundationTerm: 0 })
      expect(largest).toStrictEqual({
        slot: BigInt(4),
        value: [{ address: OWNER, amount: BigInt("18446744073709551615"), decimals: 6, uiAmountString: "1" }]
      })
      expect(fee).toStrictEqual({ slot: BigInt(3), value: null })
    }))
  })
})

describe("SolanaRpc.request", () => {
  const getAsset = JsonRpc.method({
    name: "getAsset",
    params: Schema.Struct({ id: Schema.String }),
    result: Schema.Struct({ decimals: Schema.Number, supply: Schema.String })
  })

  it.effect("reads a safe integer as a number and a larger one as its decimal string", () => {
    let params: Schema.Json | undefined
    const { calls, run } = setup({
      a: {
        getAsset: (p) => {
          params = p
          return raw(`"result":{"decimals":6,"supply":18446744073709551615}`)()
        }
      }
    })
    return run((rpc) => rpc.request(getAsset, { id: ADDRESS })).pipe(Effect.map((result) => {
      expect(result).toStrictEqual({ decimals: 6, supply: "18446744073709551615" })
      expect(params).toStrictEqual({ id: ADDRESS })
      expect(calls).toStrictEqual(["a:getGenesisHash", "a:getAsset"])
    }))
  })

  it.effect("fails with the reason of the Solana error code, after the fallback", () => {
    const lagging = () => ({ error: { code: -32016, message: "Minimum context slot has not been reached" } })
    const { calls, run } = setup({ a: { getAsset: lagging }, b: { getAsset: lagging } })
    return run((rpc) => Effect.flip(rpc.request(getAsset, { id: ADDRESS }))).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "Lagging" }, method: "getAsset", endpoint: "b", code: -32016 })
      expect(calls).toStrictEqual(["a:getGenesisHash", "a:getAsset", "b:getGenesisHash", "b:getAsset"])
    }))
  })
})

describe("custom network", () => {
  // the genesis hash of a local `solana-test-validator`, which no preset has
  const LOCAL = {
    name: "LocalValidator",
    genesisHash: SolanaNetwork.SolanaGenesisHash.make("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"),
    confirmations: 0
  }
  const local = () => ({ result: LOCAL.genesisHash })

  it.effect("checks endpoints against the genesis hash of a custom network", () => {
    const { run } = setup({ a: { getGenesisHash: local } }, LOCAL)
    return run((rpc) =>
      Effect.gen(function*() {
        expect(rpc.network).toStrictEqual(LOCAL)
        expect(yield* rpc.getGenesisHash).toBe(LOCAL.genesisHash)
      })
    )
  })

  it.effect("fails WrongNetwork with the custom genesis hash and name", () => {
    const { run } = setup({ a: {} }, LOCAL)
    return run((rpc) => Effect.flip(rpc.getGenesisHash)).pipe(Effect.map((error) => {
      expect(error).toMatchObject({ reason: { _tag: "WrongNetwork", expected: LOCAL.genesisHash } })
      expect(error.cause).toMatchObject({
        message: `expected genesis hash ${LOCAL.genesisHash} for LocalValidator, got ${
          SolanaNetwork.make("Solana").genesisHash
        }`
      })
    }))
  })
})
