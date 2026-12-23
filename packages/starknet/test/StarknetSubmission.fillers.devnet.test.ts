// What each account contract answers to the filler of `StarknetSubmission.fill`, on starknet-devnet 0.12.0, which runs
// `__validate__` before it takes a transaction. `STARKNET_DEVNET_DEMAND_RPC_URL` is the node of the story worlds.
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Accounts from "./utils/accounts.ts"
import { devnetFillAnswer, transferOfNothing } from "./utils/worlds.ts"

describe.skipIf((process.env.STARKNET_DEVNET_DEMAND_RPC_URL ?? "") === "")(
  "the filler of StarknetSubmission on each account contract, on starknet-devnet",
  // one funder: the tests share its nonce
  { concurrent: false, timeout: 120_000 },
  () => {
    it.live.each([Accounts.openZeppelin, Accounts.argent040, Accounts.argent050])(
      "an account of $name takes an INVOKE that runs no call",
      (kind) =>
        Effect.gen(function*() {
          expect(yield* devnetFillAnswer(kind)).toBe("Accepted")
        }).pipe(Effect.scoped)
    )

    it.live("a Braavos 1.2.0 account refuses an INVOKE that runs no call as a ValidationFailure", () =>
      Effect.gen(function*() {
        expect(yield* devnetFillAnswer(Accounts.braavos)).toBe("ValidationFailure")
      }).pipe(Effect.scoped))

    it.live("a Braavos 1.2.0 account takes a filler that transfers no STRK to itself", () =>
      Effect.gen(function*() {
        expect(yield* devnetFillAnswer(Accounts.braavos, transferOfNothing)).toBe("Accepted")
      }).pipe(Effect.scoped))
  }
)
