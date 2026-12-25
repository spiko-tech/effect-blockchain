import * as SolanaRelayer from "@effect-blockchain/solana/SolanaRelayer"
import * as SolanaSubmission from "@effect-blockchain/solana/SolanaSubmission"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { funded, generate, layer, poll, SOL, transfer, url } from "./utils/validator.ts"
import { writeSeed } from "./utils/worlds.ts"

const file = process.env.SOLANA_RPC_NODE_SEED ?? ""

// Run before the second node of the stories takes its snapshot, with `SOLANA_RPC_NODE_SEED=<file>`: the ledger of that
// node then starts after this transfer, which `SolanaSubmission.node.stories.test.ts` reads from the file
describe.skipIf(url === "" || file === "")("the seed of the second node", { timeout: 60_000 }, () => {
  it.live("lands a transfer with the adapter and writes its attempt to the seed file", () =>
    Effect.gen(function*() {
      const relayer = yield* SolanaRelayer.SolanaRelayer
      const payer = yield* funded
      const submission = SolanaSubmission.make({ signer: payer })
      const payload = { instructions: [transfer(payer.address, (yield* generate).address, SOL / BigInt(10))] as const }
      const prepared = yield* submission.prepare(payload)
      const attempt = yield* submission.sign({ payload, prepared, sequence: undefined, previous: [] })
      yield* submission.broadcast(attempt)
      expect(yield* relayer.awaitConfirmation({ ...attempt, poll })).toMatchObject({ _tag: "Confirmed" })
      writeSeed(file, attempt)
    }).pipe(Effect.provide(layer)))
})
