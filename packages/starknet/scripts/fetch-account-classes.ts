// Fetches the account classes of `test/utils/accounts.ts` from Starknet Sepolia into `test/fixtures/accounts`: the
// Sierra class (`starknet_getClass`) and its CASM (`starknet_getCompiledCasm`) of each wallet contract, gzipped. The
// story worlds declare them on a local node, so that no test reads a public endpoint.
//
//   STARKNET_SEPOLIA_RPC_URL=<url> pnpm --filter @effect-blockchain/starknet fetch-account-classes
//
// A class is immutable under its hash: a re-run writes the same bytes, and only a new entry of `CLASSES` adds a file.
import { mkdirSync, writeFileSync } from "node:fs"
import { gzipSync } from "node:zlib"

// the class hashes the wallets deploy on Starknet mainnet and Sepolia
const CLASSES = {
  "argent-0.4.0": "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f",
  "argent-0.5.0": "0x073414441639dcd11d1846f287650a00c60c416b9d3ba45d31c651672125b2c2",
  "braavos-base": "0x03d16c7a9a60b0593bd202f660a28c5d76e0403601d9ccc7e4fa253b6a70c201",
  "braavos": "0x03957f9f5a1cbfe918cedc2015c85200ca51a5f7506ecb6de98a5207b759bf8a",
  "openzeppelin": "0x061dac032f228abef9c6626f995015233097ae253a7f72d68552db02f2971b8f"
}

const url = process.env.STARKNET_SEPOLIA_RPC_URL
if (url === undefined || url === "") throw new Error("STARKNET_SEPOLIA_RPC_URL is not set")

const call = async (method: string, params: unknown): Promise<unknown> => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  })
  const body = await response.json() as { readonly result?: unknown; readonly error?: { readonly message: string } }
  if (body.error !== undefined) throw new Error(`${method}: ${body.error.message}`)
  return body.result
}

const directory = new URL("../test/fixtures/accounts/", import.meta.url)
mkdirSync(directory, { recursive: true })

for (const [name, classHash] of Object.entries(CLASSES)) {
  const sierra = await call("starknet_getClass", { block_id: "latest", class_hash: classHash })
  const casm = await call("starknet_getCompiledCasm", { class_hash: classHash })
  for (const [kind, value] of [["sierra", sierra], ["casm", casm]] as const) {
    const bytes = gzipSync(JSON.stringify(value), { level: 9 })
    writeFileSync(new URL(`${name}.${kind}.json.gz`, directory), bytes)
    console.log(`${name}.${kind}.json.gz ${bytes.length} bytes`)
  }
}
