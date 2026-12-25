// `StarknetSubmission` on Starknet Sepolia, where the sequencer has a mempool and the accounts are the contracts of
// the wallets: a replacement and `fill` run as they do on mainnet. Run by hand: see `utils/sepolia.ts`.
import * as Submission from "@effect-blockchain/core/Submission"
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetRelayer from "@effect-blockchain/starknet/StarknetRelayer"
import * as StarknetRpc from "@effect-blockchain/starknet/StarknetRpc"
import * as StarknetSubmission from "@effect-blockchain/starknet/StarknetSubmission"
import { StarknetTransactionHash } from "@effect-blockchain/starknet/StarknetTransactionHash"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import { transfer } from "./utils/devnet.ts"
import { account, accountType, hasKey, layer, poll, raw, signer, throwaway, url } from "./utils/sepolia.ts"
import { payloadOf, workflowOf } from "./utils/workflow.ts"

// how long a transaction is given to reach a confirmed block
const LANDING = "4 minutes"

// a transfer of 1 FRI from the account to itself: it costs its fee only
const selfTransfer = (address: StarknetAddress) => payloadOf(transfer(address, BigInt(1)))

// the lowest value the sequencer takes in place of `value`: `StarknetRelayer.ReplacementUnderpriced` has the rule
const lowestReplacement = (value: bigint) =>
  value + (value * BigInt(StarknetSubmission.REPLACEMENT_PERCENT) + BigInt(99)) / BigInt(100)

const submissionOf = Effect.map(signer, (account) => ({
  account,
  submission: StarknetSubmission.make({ network: "StarknetSepolia", signer: account }),
  payload: selfTransfer(account.address)
}))

// The sender of a recent `INVOKE`, for the reads that need a deployed account and no key. An account deployed after
// the last block accepted on L1 has no nonce there: such a sender is passed over
const recentSender = Effect.gen(function*() {
  const rpc = yield* StarknetRpc.StarknetRpc
  const head = yield* rpc.blockNumber
  const seen = new Set<string>()
  for (let blockNumber = head; blockNumber > head - BigInt(20); blockNumber--) {
    const block = yield* rpc.getBlockWithTxs({ blockNumber })
    for (const transaction of block.transactions) {
      const sender = transaction.type === "INVOKE" ? transaction.raw.sender_address : undefined
      if (typeof sender !== "string" || seen.has(sender)) continue
      seen.add(sender)
      const address = Schema.decodeSync(StarknetAddress)(sender)
      const accepted = yield* Effect.result(rpc.getNonce({ address, blockTag: "l1_accepted" }))
      if (Result.isSuccess(accepted)) return address
    }
  }
  return yield* Effect.die("no INVOKE of an account that exists on L1 in the last 20 blocks")
})

// A tip above 0, in FRI per unit of L2 gas: the fee strategy of the layer offers none, and the sequencer asks no
// raise of a tip of 0, so that the rule on the tip would not be exercised
const TIP = BigInt(1000)

// Parks an attempt in the mempool, to replace it there. The attempt is signed one nonce ahead of the account's: the
// sequencer takes a nonce up to 200 above the account's and holds the transaction until the nonces before it are used
// (`validate_nonce` and `max_allowed_nonce_gap` in
// https://github.com/starkware-libs/sequencer/blob/1e9fb7a3c3aca31105a997a0f41e9928db913bc8/crates/apollo_gateway/src/stateful_transaction_validator.rs#L245-L300).
// Low fees cannot make it wait: the same file refuses an L2 gas price below the one of the last block
// (`GAS_PRICE_TOO_LOW`), and a transaction above it enters the next block of a testnet that is never full.
//
// `release` lands a transaction at the account's nonce, which lets the parked attempt or its replacement in, and
// succeeds once the account is two nonces further. It also runs when the scenario ends, so that a failure leaves
// nothing in the mempool. It is registered before the broadcast: a node can take the attempt and lose its answer,
// and nothing tells a parked transaction from an unknown one by its hash.
//
// A node that takes no nonce ahead of the account's, as starknet-devnet 0.7.1, refuses the attempt with
// `InvalidNonce`: nothing was sent, and the answer is a sentence saying that the scenario was not exercised.
const parked = Effect.gen(function*() {
  const relayer = yield* StarknetRelayer.StarknetRelayer
  const { account, payload, submission } = yield* submissionOf
  const nonce = yield* relayer.fetchNonce({ address: account.address })
  const prepared = { ...(yield* submission.prepare(payload)), tip: TIP }
  const first = yield* submission.sign({ payload, prepared, sequence: nonce + BigInt(1), previous: [] })
  const release = yield* Effect.cached(
    Effect.gen(function*() {
      const unblocking = yield* submission.sign({ payload, prepared, sequence: nonce, previous: [] })
      yield* submission.broadcast(unblocking)
      yield* relayer.awaitConfirmation({ hash: unblocking.hash, poll })
      yield* relayer.fetchNonce({ address: account.address }).pipe(
        Effect.repeat({ schedule: poll, until: (next) => next >= nonce + BigInt(2) })
      )
    }).pipe(Effect.timeout(LANDING))
  )
  // only a refusal for the nonce proves that the node holds nothing
  let refused = false
  yield* Effect.addFinalizer(() => refused ? Effect.void : Effect.ignore(release))
  const sent = yield* Effect.result(submission.broadcast(first))
  if (Result.isFailure(sent)) {
    const error = sent.failure
    if (error._tag === "StarknetBroadcastError" && error.reason._tag === "InvalidNonce") {
      refused = true
      return `not exercised: the node holds no transaction ahead of the nonce ${nonce} of the account (InvalidNonce)`
    }
    return yield* error
  }
  return { relayer, account, submission, payload, prepared, nonce, first, release }
})

// A scenario that needs a transaction waiting in the mempool. It answers a sentence when the node gave it none: the
// test is then skipped with that sentence, so that it neither fails nor passes without having run
const exercised = (
  name: string,
  scenario: Effect.Effect<
    string | void,
    unknown,
    StarknetRelayer.StarknetRelayer | StarknetRpc.StarknetRpc | Scope.Scope
  >
) =>
  it(name, async (ctx) => {
    const note = await Effect.runPromise(scenario.pipe(Effect.scoped, Effect.provide(layer)), { signal: ctx.signal })
    if (typeof note === "string") ctx.skip(note)
  })

describe.skipIf(url === "")("StarknetSubmission on Starknet Sepolia", { concurrent: false, timeout: 600_000 }, () => {
  it.live("reads the nonce of an account at each block the adapter reads it at", () =>
    Effect.gen(function*() {
      const rpc = yield* StarknetRpc.StarknetRpc
      const relayer = yield* StarknetRelayer.StarknetRelayer
      const address = account ?? (yield* recentSender)
      const submission = StarknetSubmission.make({ network: "StarknetSepolia", signer: yield* throwaway(address) })
      // read from the oldest block to the newest: a nonce only rises, so each read is at least the one before
      const accepted = yield* rpc.getNonce({ address, blockTag: "l1_accepted" })
      const confirmed = yield* relayer.fetchConfirmedNonce({ address })
      const latest = yield* rpc.getNonce({ address, blockTag: "latest" })
      const next = yield* relayer.fetchNonce({ address })
      const lane = submission.lane(selfTransfer(address))
      const floor = lane._tag === "None" ? undefined : yield* lane.floor
      console.log([
        `endpoint ${new URL(url).host}, JSON-RPC spec ${yield* rpc.specVersion}, account ${address}`,
        `  nonce ${accepted} at l1_accepted, ${confirmed.nonce} at the confirmed block ${confirmed.block}, ` +
        `${latest} at latest, ${next} at pre_confirmed, floor ${floor}`
      ].join("\n"))
      expect(lane).toMatchObject({ _tag: "Counter", key: `starknet:SN_SEPOLIA:${address}` })
      expect(accepted <= confirmed.nonce && confirmed.nonce <= latest && latest <= next).toBe(true)
      expect(floor !== undefined && floor >= next).toBe(true)
      // a hash no transaction has
      const unknown = Schema.decodeSync(StarknetTransactionHash)(
        `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(31))).toString("hex")}`
      )
      expect(yield* relayer.fetchTransactionStatus({ hash: unknown })).toStrictEqual({ _tag: "NotFound" })
    }).pipe(Effect.provide(layer)))

  // Without the key: the fee estimate of a filler runs the account contract. A node estimates a query transaction,
  // where Argent and Braavos accounts take any signature and OpenZeppelin accounts do not
  it.live.skipIf(account === undefined)(
    "reports whether the account contract validates and runs an empty call list in a fee estimate",
    () =>
      Effect.gen(function*() {
        const rpc = yield* StarknetRpc.StarknetRpc
        const address = account!
        const submission = StarknetSubmission.make({ network: "StarknetSepolia", signer: yield* throwaway(address) })
        const payload = selfTransfer(address)
        const classHash = yield* rpc.getClassHashAt({ address, blockTag: "latest" })
        const prepared = yield* submission.prepare(payload)
        // `fill` prices the empty `INVOKE` without its validation: `__execute__` ran an empty call list
        const { fill } = submission
        const policy = yield* Submission.makePolicy()
        const filler = yield* fill({ payload, prepared, sequence: BigInt(0), attempts: [], policy })
        expect(filler.signed.calldata).toStrictEqual(["0x0"])
        // the same estimate with the validation, as a query transaction (version 2^128 + 3)
        const bound = { max_amount: "0x0", max_price_per_unit: "0x0" }
        const validated = yield* raw("starknet_estimateFee", {
          request: [{
            type: "INVOKE",
            sender_address: address,
            calldata: filler.signed.calldata,
            version: "0x100000000000000000000000000000003",
            signature: filler.signed.signature,
            nonce: `0x${(yield* rpc.getNonce({ address, blockTag: "pre_confirmed" })).toString(16)}`,
            resource_bounds: { l1_gas: bound, l2_gas: bound, l1_data_gas: bound },
            tip: "0x0",
            paymaster_data: [],
            account_deployment_data: [],
            nonce_data_availability_mode: "L1",
            fee_data_availability_mode: "L1"
          }],
          simulation_flags: [],
          block_id: "pre_confirmed"
        })
        const refusal = JSON.stringify(validated.error ?? "")
        // 40 and 41 are `CONTRACT_ERROR` and `TRANSACTION_EXECUTION_ERROR` of the Starknet JSON-RPC spec: the account
        // contract ran and failed. Anything else, as a rate limit, says nothing of the account
        const code = typeof validated.error === "object" && validated.error !== null && "code" in validated.error
          ? validated.error.code
          : undefined
        const verdict = "result" in validated
          ? "__validate__ and __execute__ take an empty call list"
          : code !== 40 && code !== 41
          ? "inconclusive: the endpoint did not run the account contract"
          : /signature|sig/i.test(refusal)
          ? "__validate__ refused the signature of the estimate: only the scenario that sends a filler tells"
          : "__validate__ refuses an empty call list: a filler of this account is refused with ValidationFailure"
        console.log([
          `account ${address}, class ${classHash}${accountType === "" ? "" : `, declared as ${accountType}`}`,
          `  starknet_estimateFee of the filler with its validation: ${"result" in validated ? "estimated" : refusal}`,
          `  ${verdict}`
        ].join("\n"))
        if (accountType === "argent") expect("result" in validated).toBe(true)
        // `_assert_valid_etd_call` reads the first call:
        // https://github.com/myBraavos/braavos-account-cairo/blob/v1.2.0/src/presets/braavos_account.cairo#L414
        if (accountType === "braavos") expect(refusal).toContain("Index out of bounds")
      }).pipe(Effect.provide(layer))
  )

  describe.skipIf(!hasKey)("with the key of the account", () => {
    it.live("confirms an invocation through the workflow", () =>
      Effect.gen(function*() {
        const { account, payload } = yield* submissionOf
        // no replacement here: the attempt is given the time to land
        const h = yield* workflowOf({ signer: account, pollInterval: "2 seconds", policy: { replaceAfter: LANDING } })
        const nonce = yield* h.nonce
        const outcome = yield* h.execute("payment-1", payload).pipe(Effect.timeout(LANDING))
        expect(outcome).toMatchObject({ _tag: "Confirmed", attempts: [{ nonce }] })
        const [attempt] = outcome._tag === "Confirmed" ? outcome.attempts : []
        expect(outcome).toMatchObject({ hash: attempt?.hash })
        expect(h.tags("payment-1").filter((tag) => tag !== "Included")).toStrictEqual([
          "Prepared",
          "Signed",
          "Broadcast",
          "Confirmed"
        ])
        expect(yield* h.relayer.fetchTransactionStatus({ hash: attempt!.hash })).toMatchObject({ _tag: "Confirmed" })
        expect(yield* h.nonce).toBe(nonce + BigInt(1))
        expect(yield* h.allocations).toStrictEqual([])
      }).pipe(Effect.scoped, Effect.provide(layer)))

    exercised(
      "replaces an attempt waiting in the mempool, and only the replacement lands",
      Effect.gen(function*() {
        const waiting = yield* parked
        if (typeof waiting === "string") return waiting
        const { first, payload, nonce, prepared, relayer, release, submission } = waiting
        const sequence = first.nonce
        const before = yield* submission.observe({ payload, attempts: [first], sequence })
        expect(["Pending", "NotFound"]).toContain(before._tag)
        // a multiplier of 1 leaves the raise to the minimum of the sequencer: the adapter offers exactly its rule
        const policy = yield* Submission.makePolicy({ feeMultiplier: 1 })
        const second = yield* submission.replace({ payload, prepared, attempts: [first], policy })
        expect(second.nonce).toBe(sequence)
        expect(second.hash).not.toBe(first.hash)
        const [was, is] = [first.signed, second.signed]
        expect(is.resourceBounds.l2Gas.maxPricePerUnit >= lowestReplacement(was.resourceBounds.l2Gas.maxPricePerUnit))
          .toBe(true)
        expect(is.tip >= lowestReplacement(was.tip) && is.tip > was.tip).toBe(true)
        // the node took the replacement: a refusal fails here, with `InvalidNonce`
        yield* submission.broadcast(second)
        const replaced = yield* submission.observe({ payload, attempts: [first, second], sequence })
        yield* release
        const landed = yield* relayer.awaitConfirmation({ hash: second.hash, poll }).pipe(Effect.timeout(LANDING))
        expect(landed).toMatchObject({ _tag: "Confirmed" })
        // exactly one of the two landed: the first attempt is in no block, and the account is two nonces further
        const old = yield* relayer.fetchTransactionStatus({ hash: first.hash })
        expect(["Pending", "NotFound"]).toContain(old._tag)
        expect(yield* submission.observe({ payload, attempts: [first, second], sequence })).toMatchObject({
          _tag: "Confirmed",
          hash: second.hash
        })
        expect(yield* relayer.fetchNonce({ address: waiting.account.address })).toBe(nonce + BigInt(2))
        console.log([
          `replacement at the nonce ${sequence}: ${first.hash} by ${second.hash}`,
          `  L2 gas price ${was.resourceBounds.l2Gas.maxPricePerUnit} to ${is.resourceBounds.l2Gas.maxPricePerUnit}, ` +
          `tip ${was.tip} to ${is.tip}`,
          `  observed ${before._tag} while parked, ${replaced._tag} once replaced, and the replaced attempt reads ` +
          `${old._tag} after the replacement landed`
        ].join("\n"))
      })
    )

    exercised(
      "is refused a replacement one FRI below the 10% rule, and the attempt in the mempool lands",
      Effect.gen(function*() {
        const waiting = yield* parked
        if (typeof waiting === "string") return waiting
        const { account, first, payload, nonce, relayer, release } = waiting
        const { resourceBounds, tip } = first.signed
        const price = resourceBounds.l2Gas.maxPricePerUnit
        // each one passes the rule on one fee and misses it by one FRI on the other
        expect(tip).toBe(TIP)
        const underpriced = [
          { name: "the L2 gas price", tip: lowestReplacement(tip), price: lowestReplacement(price) - BigInt(1) },
          { name: "the tip", tip: lowestReplacement(tip) - BigInt(1), price: lowestReplacement(price) }
        ]
        const refusals: Array<string> = []
        const hashes: Array<StarknetTransactionHash> = []
        for (const each of underpriced) {
          const signed = yield* relayer.sign({
            signer: account,
            calls: payload.calls,
            nonce: first.nonce,
            fees: {
              resourceBounds: { ...resourceBounds, l2Gas: { ...resourceBounds.l2Gas, maxPricePerUnit: each.price } },
              tip: each.tip
            }
          })
          const refusal = yield* Effect.flip(relayer.broadcast({ signed: signed.signed }))
          // the spec has `ReplacementUnderpriced`, the sequencer answers `InvalidNonce`
          if (refusal._tag !== "StarknetBroadcastError") return yield* refusal
          const reason = refusal.reason._tag
          expect(["InvalidNonce", "ReplacementUnderpriced"]).toContain(reason)
          refusals.push(`  one FRI short on ${each.name} (price ${each.price}, tip ${each.tip}): ${reason}`)
          hashes.push(signed.hash)
        }
        yield* release
        // the attempt that was never replaced lands, and no refused transaction does
        expect(yield* relayer.awaitConfirmation({ hash: first.hash, poll }).pipe(Effect.timeout(LANDING)))
          .toMatchObject({ _tag: "Confirmed" })
        for (const hash of hashes) {
          expect(yield* relayer.fetchTransactionStatus({ hash })).toStrictEqual({ _tag: "NotFound" })
        }
        expect(yield* relayer.fetchNonce({ address: account.address })).toBe(nonce + BigInt(2))
        console.log([`refused replacements of ${first.hash} (price ${price}, tip ${tip}):`, ...refusals].join("\n"))
      })
    )

    it.live("fills a nonce with an INVOKE that runs no call, when the account contract takes one", () =>
      Effect.gen(function*() {
        const relayer = yield* StarknetRelayer.StarknetRelayer
        const rpc = yield* StarknetRpc.StarknetRpc
        const { account, payload, submission } = yield* submissionOf
        // oxlint's `no-array-fill-with-reference-type` reads `submission.fill(...)` as `Array.prototype.fill`
        const { fill } = submission
        const classHash = yield* rpc.getClassHashAt({ address: account.address, blockTag: "latest" })
        const nonce = yield* relayer.fetchNonce({ address: account.address })
        const prepared = yield* submission.prepare(payload)
        const policy = yield* Submission.makePolicy()
        const filler = yield* fill({ payload, prepared, sequence: nonce, attempts: [], policy })
        expect(filler).toMatchObject({ nonce, signed: { calldata: ["0x0"] } })
        const sent = yield* Effect.result(submission.broadcast(filler))
        const about = `account ${account.address}, class ${classHash}${accountType === "" ? "" : `, ${accountType}`}`
        if (accountType === "braavos") {
          // read from the source: `__validate__` reads the first call of the list, so the node refuses the filler
          // https://github.com/myBraavos/braavos-account-cairo/blob/v1.2.0/src/presets/braavos_account.cairo#L414
          expect(Result.isFailure(sent) ? sent.failure : undefined).toMatchObject({
            _tag: "StarknetBroadcastError",
            reason: { _tag: "ValidationFailure" }
          })
          expect(yield* relayer.fetchNonce({ address: account.address })).toBe(nonce)
          console.log(
            `${about}: the filler ${filler.hash} was refused with ValidationFailure, the nonce ${nonce} is free`
          )
          return
        }
        if (Result.isFailure(sent)) return yield* sent.failure
        expect(yield* relayer.awaitConfirmation({ hash: filler.hash, poll }).pipe(Effect.timeout(LANDING)))
          .toMatchObject({ _tag: "Confirmed" })
        expect(yield* relayer.fetchNonce({ address: account.address })).toBe(nonce + BigInt(1))
        console.log(`${about}: the filler ${filler.hash} used the nonce ${nonce}`)
      }).pipe(Effect.provide(layer)))
  })
})
