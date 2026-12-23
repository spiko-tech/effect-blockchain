// What the tests against a local validator share: they run with `solana-test-validator --reset`, then
// `SOLANA_TEST_VALIDATOR_RPC_URL=http://127.0.0.1:8899 pnpm vitest run`, and are skipped otherwise.
import { type SolanaAddress, SYSTEM_PROGRAM_ADDRESS } from "@effect-blockchain/solana/SolanaAddress"
import { SolanaGenesisHash } from "@effect-blockchain/solana/SolanaNetwork"
import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaRpc from "@effect-blockchain/solana/SolanaRpc"
import * as SolanaSigner from "@effect-blockchain/solana/SolanaSigner"
import type * as Provider from "@effect-blockchain/workflow/test/stories/Provider"
import {
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase58Encoder
} from "@solana/kit"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"

export const url = process.env.SOLANA_TEST_VALIDATOR_RPC_URL ?? ""

export const SOL = BigInt(1_000_000_000)
const Reply = Schema.Struct({ result: Schema.String })

// the genesis hash, read before the layer exists
const call = (endpoint: string, method: string, params: ReadonlyArray<Schema.Json>) =>
  Effect.promise(() =>
    fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    }).then((response) => response.json())
  ).pipe(Effect.map((reply) => Schema.decodeUnknownSync(Reply)(reply).result))

// The relayer and the RPC of one node of a local cluster, which has its own genesis hash. `relayer` is what
// `SolanaRelayer.layer` takes. With a `provider`, the requests go to its endpoints in place of the node
export const layerOf = (
  endpoint: { readonly name: string; readonly url: string },
  relayer?: Parameters<typeof SolanaRelayer.layer>[0],
  provider?: Provider.Provider
) =>
  Layer.unwrap(Effect.map(call(endpoint.url, "getGenesisHash", []), (genesisHash) =>
    SolanaRelayer.layer(relayer).pipe(
      Layer.provideMerge(SolanaRpc.layer({
        network: {
          name: "SolanaTestValidator",
          genesisHash: Schema.decodeSync(SolanaGenesisHash)(genesisHash),
          confirmations: 0
        },
        endpoints: Arr.map(
          provider?.endpoints ?? Arr.of(endpoint),
          ({ name, url }) => ({ name, url: Redacted.make(url) })
        ),
        ...provider?.rpc
      })),
      Layer.provide(FetchHttpClient.layer)
    )))

export const layer = layerOf({ name: "validator", url })

export const poll = Schedule.spaced("200 millis")

// a key made for the test, known to this validator only
export const generate = Effect.promise(async () => {
  const privateKey = crypto.getRandomValues(new Uint8Array(32))
  const keyPair = await createKeyPairFromPrivateKeyBytes(privateKey)
  const publicKey = getBase58Encoder().encode(await getAddressFromPublicKey(keyPair.publicKey))
  return getBase58Decoder().decode(Uint8Array.from([...privateKey, ...publicKey]))
}).pipe(Effect.flatMap((secret) => SolanaSigner.fromPrivateKey({ key: Redacted.make(secret) })))

// the blockhash, the fees and the preflight are read at `confirmed`: the airdrop is waited for at that commitment
export const funded = Effect.gen(function*() {
  const rpc = yield* SolanaRpc.SolanaRpc
  const signer = yield* generate
  const airdrop = yield* rpc.requestAirdrop({ address: signer.address, lamports: SOL, commitment: "confirmed" })
  // Agave refuses a config without `searchTransactionHistory`: left out here, it is sent as `false`
  yield* rpc.getSignatureStatuses({ signatures: [airdrop] }).pipe(
    Effect.repeat({
      schedule: poll,
      until: ({ value }) => value[0] !== null && value[0]?.confirmationStatus !== "processed"
    })
  )
  return signer
})

export const transfer = (from: SolanaAddress, to: SolanaAddress, lamports: bigint): SolanaRelayer.SolanaInstruction => {
  // the System program's `Transfer`: discriminator 2 (u32), then the lamports (u64), little-endian
  const data = new DataView(new ArrayBuffer(12))
  data.setUint32(0, 2, true)
  data.setBigUint64(4, lamports, true)
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [{ address: from, signer: true, writable: true }, { address: to, writable: true }],
    data: new Uint8Array(data.buffer)
  }
}
