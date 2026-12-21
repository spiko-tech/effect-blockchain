import { StellarAccountAddress, StellarContractAddress } from "@effect-blockchain/stellar/StellarAddress"
import * as StellarIndexer from "@effect-blockchain/stellar/StellarIndexer"
import * as StellarRelayer from "@effect-blockchain/stellar/StellarRelayer"
import * as StellarRpc from "@effect-blockchain/stellar/StellarRpc"
import * as StellarSigner from "@effect-blockchain/stellar/StellarSigner"
import * as StellarXdr from "@effect-blockchain/stellar/StellarXdr"
import { describe, expect, it } from "@effect/vitest"
import {
  Address,
  Asset,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  scValToBigInt,
  StrKey,
  TransactionBuilder,
  xdr
} from "@stellar/stellar-sdk"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import { accountEntry as decodeAccount } from "../src/internal/accountChange.ts"
import { accountKey } from "./utils/ledgerMeta.ts"

// runs against a local network (`docker run -p 8000:8000 stellar/quickstart --local --enable rpc`, then
// `QUICKSTART_RPC_URL=http://127.0.0.1:8000/rpc pnpm vitest run`), skipped otherwise
const url = process.env.QUICKSTART_RPC_URL ?? ""

// fresh keys, funded by the local friendbot only
const sender = Keypair.random()
const receiver = StellarAccountAddress.make(Keypair.random().publicKey())
const fund = (address: string) =>
  Effect.promise(async () => {
    const response = await fetch(new URL(`/friendbot?addr=${address}`, url))
    if (!response.ok) throw new Error(`friendbot did not fund ${address}`)
  })

const payment = (destination: string, amount: string) =>
  StellarXdr.fromOperation(Operation.payment({ destination, asset: Asset.native(), amount }))

const layer = StellarRelayer.layer().pipe(
  Layer.provideMerge(
    StellarRpc.layer({ network: "StellarStandalone", endpoints: [{ name: "quickstart", url: Redacted.make(url) }] })
  ),
  Layer.provide(FetchHttpClient.layer)
)

// the same node as an archive endpoint too: it serves the `getLedgers` metas of its own ledgers
const indexerLayer = Layer.merge(StellarRelayer.layer(), StellarIndexer.layer({ confirmations: 0 })).pipe(
  Layer.provideMerge(
    StellarRpc.layer({
      network: "StellarStandalone",
      endpoints: [
        { name: "quickstart", url: Redacted.make(url) },
        { name: "archive", url: Redacted.make(url), archive: true }
      ]
    })
  ),
  Layer.provide(FetchHttpClient.layer)
)

// ranges of 5 ledgers: the movements below span several
const movementsLayer = Layer.merge(StellarRelayer.layer(), StellarIndexer.layer({ confirmations: 0, maxBlockRange: 5 }))
  .pipe(
    Layer.provideMerge(
      StellarRpc.layer({ network: "StellarStandalone", endpoints: [{ name: "quickstart", url: Redacted.make(url) }] })
    ),
    Layer.provide(FetchHttpClient.layer)
  )

const poll = Schedule.spaced("200 millis")

const symbol = (name: string) => xdr.ScVal.scvSymbol(name).toXdr("base64")

const accountEntry = (address: string) =>
  Effect.gen(function*() {
    const rpc = yield* StellarRpc.StellarRpc
    const { entries } = yield* rpc.getLedgerEntries({ keys: [accountKey(address).toXdr("base64")] })
    return decodeAccount(entries[0]?.xdr ?? "")
  })

// one sender: the tests share its sequence number
describe.skipIf(url === "")("StellarRelayer on quickstart", { concurrent: false, timeout: 60_000 }, () => {
  it.live("signs, broadcasts and confirms a payment", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const rpc = yield* StellarRpc.StellarRpc
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      yield* Effect.all([fund(signer.address), fund(receiver)])
      const { hash, maxLedger, sequence, signed } = yield* relayer.sign({
        signer,
        operations: [payment(receiver, "1")]
      })
      expect(yield* relayer.fetchTransactionStatus({ hash, maxLedger })).toStrictEqual({ _tag: "NotFound" })
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
      // the node holds the transaction until its ledger closes
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
      const status = yield* relayer.awaitConfirmation({ hash, maxLedger, poll })
      const transaction = yield* rpc.getTransaction({ hash })
      expect(transaction).toMatchObject({ status: "SUCCESS" })
      expect(status).toMatchObject({ _tag: "Confirmed", block: "ledger" in transaction ? transaction.ledger : 0 })
      if ("ledger" in transaction) {
        const page = yield* rpc.getTransactions({ startLedger: transaction.ledger, limit: 200 })
        expect(page.transactions.find((each) => each.hash === hash)).toMatchObject({
          status: "SUCCESS",
          ledger: transaction.ledger,
          envelopeXdr: transaction.envelopeXdr
        })
      }
      expect((yield* rpc.getVersionInfo).protocolVersion).toBeGreaterThan(0)
      // the transaction is in a ledger: the node refuses its second copy
      expect(yield* relayer.broadcast({ signed })).toBe(hash)
      const next = yield* relayer.sign({ signer, operations: [payment(receiver, "1")], maxLedger })
      expect(next.sequence).toBe(sequence + BigInt(1))
    }).pipe(Effect.provide(layer)))

  it.live("reports a failing operation as Failed with its codes", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const { hash, maxLedger, signed } = yield* relayer.sign({
        signer,
        operations: [payment(receiver, "1"), payment(Keypair.random().publicKey(), "1")]
      })
      yield* relayer.broadcast({ signed })
      expect(yield* relayer.awaitConfirmation({ hash, maxLedger, poll })).toMatchObject({
        _tag: "Failed",
        reason: { code: "txFailed", operations: ["paymentSuccess", "paymentNoDestination"] }
      })
    }).pipe(Effect.provide(layer)))

  it.live("reads the fee event of a failed transaction, with its indexes, from getEvents and from the ledger meta", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const rpc = yield* StellarRpc.StellarRpc
      const indexer = yield* StellarIndexer.StellarIndexer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const { hash, maxLedger, signed } = yield* relayer.sign({
        signer,
        operations: [payment(Keypair.random().publicKey(), "1")]
      })
      yield* relayer.broadcast({ signed })
      expect(yield* relayer.awaitConfirmation({ hash, maxLedger, poll })).toMatchObject({ _tag: "Failed" })
      const transaction = yield* rpc.getTransaction({ hash })
      const block = "ledger" in transaction ? transaction.ledger : BigInt(0)
      const filter = {
        contractIds: [StellarContractAddress.make(Asset.native().contractId(Networks.STANDALONE))] as const,
        // 7 patterns, sent as two filters of one request: a `fee` event matches the first pattern of each
        topics: [
          [symbol("fee"), "**"],
          ...["a", "b", "c", "d"].map((name) => [symbol(name)]),
          [symbol("fee"), "*"],
          [symbol("e")]
        ],
        includeFailed: true
      }
      const events = yield* indexer.fetchEvents({ ...filter, fromBlock: block, toBlock: block })
      const archived = yield* indexer.fetchArchivedEvents({ filter, fromBlock: block, toBlock: block })
      const fee = events.filter((event) => event.transactionHash === hash)
      // charged before all transactions: the sentinels, not the position of the transaction
      expect(fee).toMatchObject([{ transactionIndex: 0, operationIndex: 0 }])
      // stellar-rpc v30 no longer sends `inSuccessfulContractCall`: only the ledger meta tells the failure
      expect(fee[0].inSuccessfulContractCall).toBe(true)
      expect(archived.events.filter((event) => event.transactionHash === hash)).toStrictEqual([
        { ...fee[0], inSuccessfulContractCall: false }
      ])
      expect(archived.events.map((event) => ({ ...event, inSuccessfulContractCall: true }))).toStrictEqual(events)
      const kept = yield* indexer.fetchArchivedEvents({
        filter: { ...filter, includeFailed: false },
        fromBlock: block,
        toBlock: block
      })
      expect(kept.events).toStrictEqual(archived.events.filter((event) => event.transactionHash !== hash))
    }).pipe(Effect.provide(indexerLayer)))

  it.live("reports a transaction that was never sent as Expired after maxLedger", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const rpc = yield* StellarRpc.StellarRpc
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const { latestLedger } = yield* rpc.getFeeStats
      const { hash, maxLedger } = yield* relayer.sign({
        signer,
        operations: [payment(receiver, "1")],
        maxLedger: latestLedger + BigInt(1)
      })
      expect(yield* relayer.awaitConfirmation({ hash, maxLedger, poll })).toStrictEqual({ _tag: "Expired" })
    }).pipe(Effect.provide(layer)))

  it.live("fails a refused transaction with its result code", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const operations = [payment(receiver, "1")] as const
      const used = yield* relayer.sign({ signer, operations, sequence: BigInt(1) })
      expect(yield* Effect.flip(relayer.broadcast({ signed: used.signed }))).toMatchObject({
        _tag: "StellarBroadcastError",
        reason: { _tag: "InvalidNonce" }
      })
      const cheap = yield* relayer.sign({ signer, operations, fees: { fee: BigInt(1) } })
      expect(yield* Effect.flip(relayer.broadcast({ signed: cheap.signed }))).toMatchObject({
        _tag: "StellarBroadcastError",
        reason: { _tag: "Refused", code: "txInsufficientFee" }
      })
      const late = yield* relayer.sign({ signer, operations, maxLedger: BigInt(1) })
      expect(yield* Effect.flip(relayer.broadcast({ signed: late.signed }))).toMatchObject({
        _tag: "StellarBroadcastError",
        reason: { _tag: "Refused", code: "txTooLate" }
      })
    }).pipe(Effect.provide(layer)))

  it.live("signs, broadcasts and confirms a contract invocation", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const send = Effect.fnUntraced(
        function*(operation: StellarXdr.StellarOperationXdr, resourceFeeMultiplier?: number) {
          const { hash, maxLedger, signed } = yield* relayer.sign({
            signer,
            operations: [operation],
            resourceFeeMultiplier
          })
          yield* relayer.broadcast({ signed })
          return yield* relayer.awaitConfirmation({ hash, maxLedger, poll })
        }
      )
      // the contract of the native asset: creating it is an invocation too, which fails once it exists
      yield* Effect.ignore(
        send(StellarXdr.fromOperation(Operation.createStellarAssetContract({ asset: Asset.native() })))
      )
      const call = (name: string, from: string) =>
        StellarXdr.fromOperation(Operation.invokeContractFunction({
          contract: Asset.native().contractId(Networks.STANDALONE),
          function: name,
          args: [new Address(from).toScVal(), new Address(receiver).toScVal(), nativeToScVal(1, { type: "i128" })]
        }))
      expect(yield* send(call("transfer", signer.address))).toMatchObject({ _tag: "Confirmed" })
      expect(yield* send(call("transfer", signer.address), 1.5)).toMatchObject({ _tag: "Confirmed" })
      expect(yield* Effect.flip(send(call("transfer", receiver)))).toMatchObject({
        _tag: "StellarSimulationError",
        reason: { _tag: "UnsupportedAuth" }
      })
      expect(yield* Effect.flip(send(call("missing", signer.address)))).toMatchObject({
        _tag: "StellarSimulationError",
        reason: { _tag: "SimulationFailed" }
      })
    }).pipe(Effect.provide(layer)))

  it.live("authorizes a transfer through a channel by the source account, or by a cosigner's address entry", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const [channel, owner] = yield* Effect.forEach(
        [Keypair.random(), Keypair.random()],
        (key) => StellarSigner.fromPrivateKey({ key: Redacted.make(key.secret()) })
      )
      yield* Effect.all([fund(channel.address), fund(owner.address)], { concurrency: 2 })
      const transfer = (from: string) =>
        StellarXdr.fromOperation(Operation.invokeContractFunction({
          contract: Asset.native().contractId(Networks.STANDALONE),
          function: "transfer",
          args: [new Address(from).toScVal(), new Address(receiver).toScVal(), nativeToScVal(1, { type: "i128" })]
        }))
      const send = Effect.fnUntraced(function*(from: string, cosigners: ReadonlyArray<StellarSigner.StellarSigner>) {
        const { hash, maxLedger, signed } = yield* relayer.sign({
          signer,
          channel,
          cosigners,
          operations: [transfer(from)]
        })
        const transaction = TransactionBuilder.fromXdr(signed, Networks.STANDALONE)
        const operation = "operations" in transaction ? transaction.operations[0] : undefined
        const auth = operation?.type === "invokeHostFunction" ? operation.auth ?? [] : []
        yield* relayer.broadcast({ signed })
        return {
          credentials: auth.map((entry) => entry.credentials.type),
          signatures: "signatures" in transaction ? transaction.signatures.length : 0,
          status: yield* relayer.awaitConfirmation({ hash, maxLedger, poll })
        }
      })
      // the operation's source is the signer, which the simulation authorizes with the transaction's signatures
      expect(yield* send(signer.address, [])).toMatchObject({
        credentials: ["sorobanCredentialsSourceAccount"],
        signatures: 2,
        status: { _tag: "Confirmed" }
      })
      // the owner is neither the transaction's source nor the operation's: it signs an address entry only
      expect(yield* send(owner.address, [owner])).toMatchObject({
        credentials: ["sorobanCredentialsAddress"],
        signatures: 2,
        status: { _tag: "Confirmed" }
      })
    }).pipe(Effect.provide(layer)))

  it.live("estimates an invocation before its sequence number, then signs it without simulating", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const [channel, owner] = yield* Effect.forEach(
        [Keypair.random(), Keypair.random()],
        (key) => StellarSigner.fromPrivateKey({ key: Redacted.make(key.secret()) })
      )
      yield* Effect.all([fund(channel.address), fund(owner.address)], { concurrency: 2 })
      const call = (name: string, from: string) =>
        [StellarXdr.fromOperation(Operation.invokeContractFunction({
          contract: Asset.native().contractId(Networks.STANDALONE),
          function: name,
          args: [new Address(from).toScVal(), new Address(receiver).toScVal(), nativeToScVal(1, { type: "i128" })]
        }))] as const
      // an account that does not exist estimates too: the sender then authorizes with an address entry
      const stranger = StellarAccountAddress.make(Keypair.random().publicKey())
      const foreign = yield* relayer.estimateFees({ address: stranger, operations: call("transfer", signer.address) })
      expect(foreign.soroban?.auth).toHaveLength(1)
      expect(
        yield* Effect.flip(relayer.estimateFees({ address: signer.address, operations: call("missing", receiver) }))
      )
        .toMatchObject({ _tag: "StellarSimulationError", reason: { _tag: "SimulationFailed" } })
      const send = Effect.fnUntraced(function*(
        options: {
          readonly operations: readonly [StellarXdr.StellarOperationXdr]
          readonly channel?: StellarSigner.StellarSigner
          readonly cosigners?: ReadonlyArray<StellarSigner.StellarSigner>
        }
      ) {
        const fees = yield* relayer.estimateFees({ signer, ...options })
        expect(fees.soroban?.resourceFee).toBeGreaterThan(BigInt(0))
        const source = (options.channel ?? signer).address
        const { ledger, sequence = BigInt(0) } = yield* relayer.fetchSequence({ address: source })
        const signed = yield* relayer.sign({
          signer,
          ...options,
          sequence: sequence + BigInt(1),
          maxLedger: ledger + BigInt(60),
          fees
        })
        yield* relayer.broadcast(signed)
        expect(yield* relayer.awaitConfirmation({ ...signed, poll })).toMatchObject({ _tag: "Confirmed" })
        expect(yield* relayer.fetchSequence({ address: source })).toMatchObject({ sequence: signed.sequence })
      })
      yield* send({ operations: call("transfer", signer.address) })
      // the owner's address entry is recorded by the estimate and signed by `sign`: its resources cover the signature
      yield* send({ operations: call("transfer", owner.address), channel, cosigners: [owner] })
    }).pipe(Effect.provide(layer)))

  it.live("confirms a transaction wrapped in a fee bump paid by another account", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const rpc = yield* StellarRpc.StellarRpc
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const payer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(Keypair.random().secret()) })
      yield* fund(payer.address)
      const inner = yield* relayer.sign({ signer, operations: [payment(receiver, "1")] })
      const bumped = yield* relayer.feeBump({ signer: payer, signed: inner.signed })
      const { hash } = bumped
      expect([bumped.sequence, bumped.maxLedger]).toStrictEqual([inner.sequence, inner.maxLedger])
      expect(yield* relayer.broadcast(bumped)).toBe(hash)
      const status = yield* relayer.awaitConfirmation({ ...bumped, poll })
      expect(status).toMatchObject({ _tag: "Confirmed" })
      expect(yield* rpc.getTransaction({ hash })).toMatchObject({ status: "SUCCESS", feeBump: true })
    }).pipe(Effect.provide(layer)))

  it.live("replaces a queued transaction only with a fee bump of 10 times its fee", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const operations = [payment(receiver, "1")] as const
      // a ledger that closes between two broadcasts takes the queued transaction: start again with the next one
      const attempt = Effect.gen(function*() {
        const inner = yield* relayer.sign({ signer, operations })
        const low = yield* relayer.feeBump({ signer, signed: inner.signed, fees: { fee: BigInt(999) } })
        const high = yield* relayer.feeBump({ signer, signed: inner.signed, replaces: inner.signed })
        const higher = yield* relayer.feeBump({ signer, signed: inner.signed, replaces: high.signed })
        yield* relayer.broadcast(inner)
        const refused = yield* Effect.result(relayer.broadcast(low))
        yield* relayer.broadcast(high)
        // the same envelope again, and the transaction the queued fee bump wraps, are duplicates
        yield* relayer.broadcast(high)
        yield* relayer.broadcast(inner)
        yield* relayer.broadcast(higher)
        return { inner, higher, refused }
      })
      const { higher, inner, refused } = yield* Effect.retry(attempt, {
        while: (error) => error._tag === "StellarBroadcastError" && error.reason._tag !== "Refused",
        times: 10
      })
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { reason: { _tag: "Refused", code: "txInsufficientFee" } }
      })
      expect(yield* relayer.awaitConfirmation({ ...higher, poll })).toMatchObject({ _tag: "Confirmed" })
      // the inner transaction entered the ledger once, inside the last fee bump
      expect(yield* relayer.fetchSequence({ address: signer.address })).toMatchObject({ sequence: inner.sequence })
    }).pipe(Effect.provide(layer)))

  it.live("reads that another transaction used the sequence number of one that was never sent", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const { latestLedger } = yield* (yield* StellarRpc.StellarRpc).getFeeStats
      const ours = yield* relayer.sign({
        signer,
        operations: [payment(receiver, "1")],
        maxLedger: latestLedger + BigInt(2)
      })
      const other = yield* relayer.sign({ signer, operations: [payment(receiver, "2")], sequence: ours.sequence })
      yield* relayer.broadcast(other)
      expect(yield* relayer.awaitConfirmation({ ...other, poll })).toMatchObject({ _tag: "Confirmed" })
      expect(yield* relayer.awaitConfirmation({ ...ours, poll })).toStrictEqual({ _tag: "Expired" })
      const { ledger, sequence } = yield* relayer.fetchSequence({ address: signer.address })
      expect(sequence).toBe(ours.sequence)
      expect(ledger).toBeGreaterThan(ours.maxLedger)
    }).pipe(Effect.provide(layer)))

  it.live("sends two payments of one account at once through two channels, one wrapped in a fee bump", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const channels = yield* Effect.forEach(
        [Keypair.random(), Keypair.random()],
        (channel) => StellarSigner.fromPrivateKey({ key: Redacted.make(channel.secret()) })
      )
      yield* Effect.forEach(channels, (channel) => fund(channel.address), { concurrency: 2 })
      const before = yield* accountEntry(signer.address)
      const operations = [payment(receiver, "1")] as const
      const [direct, wrapped] = yield* Effect.forEach(
        channels,
        (channel) => relayer.sign({ signer, channel, operations }),
        { concurrency: 2 }
      )
      const bumped = yield* relayer.feeBump({ signer, signed: wrapped.signed })
      yield* Effect.all([relayer.broadcast(direct), relayer.broadcast(bumped)], { concurrency: 2 })
      expect(
        yield* Effect.all([
          relayer.awaitConfirmation({ ...direct, poll }),
          relayer.awaitConfirmation({ ...bumped, poll })
        ], { concurrency: 2 })
      ).toMatchObject([{ _tag: "Confirmed" }, { _tag: "Confirmed" }])
      const after = yield* accountEntry(signer.address)
      // both payments left the account, whose sequence number did not move
      expect(after.seqNum).toBe(before.seqNum)
      // 2 stroops paid, and the fee of the fee bump: 100 stroops for the payment and 100 for the bump
      expect(after.balance).toBe(before.balance - BigInt(20_000_200))
    }).pipe(Effect.provide(layer)))

  it.live("creates an account whose reserve is paid by its sponsor", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const rpc = yield* StellarRpc.StellarRpc
      const signer = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(sender.secret()) })
      const account = yield* StellarSigner.fromPrivateKey({ key: Redacted.make(Keypair.random().secret()) })
      const { hash, maxLedger, signed } = yield* relayer.sign({
        signer,
        operations: StellarRelayer.createSponsoredAccount({ sponsor: signer.address, account: account.address }),
        cosigners: [account]
      })
      yield* relayer.broadcast({ signed })
      expect(yield* relayer.awaitConfirmation({ hash, maxLedger, poll })).toMatchObject({ _tag: "Confirmed" })
      const { entries: [entry] } = yield* rpc.getLedgerEntries({ keys: [accountKey(account.address).toXdr("base64")] })
      expect(decodeAccount(entry?.xdr ?? "").balance).toBe(BigInt(0))
      const ext = xdr.LedgerEntryExt.fromXdr(entry?.extXdr ?? "", "base64")
      const sponsor = ext.type === "v1" ? ext.v1.sponsoringId : null
      expect(sponsor ? StrKey.encodeEd25519PublicKey(sponsor.ed25519.toBytes()) : undefined).toBe(signer.address)
    }).pipe(Effect.provide(layer)))

  it.live("reads the native movements of an account from its creation on, checked in ranges of 5 ledgers", () =>
    Effect.gen(function*() {
      const relayer = yield* StellarRelayer.StellarRelayer
      const rpc = yield* StellarRpc.StellarRpc
      const indexer = yield* StellarIndexer.StellarIndexer
      const [account, other] = yield* Effect.forEach(
        [Keypair.random(), Keypair.random()],
        (key) => StellarSigner.fromPrivateKey({ key: Redacted.make(key.secret()) })
      )
      const send = Effect.fnUntraced(
        function*(signer: StellarSigner.StellarSigner, operation: StellarXdr.StellarOperationXdr) {
          const { hash, maxLedger, signed } = yield* relayer.sign({ signer, operations: [operation] })
          yield* relayer.broadcast({ signed })
          yield* relayer.awaitConfirmation({ hash, maxLedger, poll })
          return hash
        }
      )
      const fromBlock = (yield* rpc.getLatestLedger).sequence
      yield* Effect.all([fund(account.address), fund(other.address)])
      yield* Effect.ignore(
        send(other, StellarXdr.fromOperation(Operation.createStellarAssetContract({ asset: Asset.native() })))
      )
      const received = yield* send(other, payment(account.address, "1"))
      const sent = yield* send(account, payment(other.address, "2"))
      const failed = yield* send(account, payment(Keypair.random().publicKey(), "1"))
      const called = yield* send(
        account,
        StellarXdr.fromOperation(Operation.invokeContractFunction({
          contract: Asset.native().contractId(Networks.STANDALONE),
          function: "transfer",
          args: [
            new Address(account.address).toScVal(),
            new Address(other.address).toScVal(),
            nativeToScVal(3, { type: "i128" })
          ]
        }))
      )
      const toBlock = (yield* rpc.getLatestLedger).sequence
      const movements = yield* indexer.fetchNativeMovements({ address: account.address, fromBlock, toBlock })
      const xlm = (amount: number) => BigInt(amount) * BigInt(10_000_000)
      expect(movements).toMatchObject([
        // friendbot creates the account with 10000 XLM
        { valueIn: xlm(10_000), valueOut: BigInt(0), fee: BigInt(0), failed: false, transfers: [{ kind: "transfer" }] },
        {
          transactionHash: received,
          valueIn: xlm(1),
          valueOut: BigInt(0),
          fee: BigInt(0),
          failed: false,
          transfers: [{ kind: "transfer", from: other.address, to: account.address, value: xlm(1), operationIndex: 0 }]
        },
        {
          transactionHash: sent,
          valueIn: BigInt(0),
          valueOut: xlm(2),
          fee: BigInt(100),
          failed: false,
          transfers: [{ kind: "transfer", from: account.address, to: other.address, value: xlm(2), operationIndex: 0 }]
        },
        {
          transactionHash: failed,
          valueIn: BigInt(0),
          valueOut: BigInt(0),
          fee: BigInt(100),
          failed: true,
          transfers: []
        },
        {
          transactionHash: called,
          valueIn: BigInt(0),
          valueOut: BigInt(3),
          failed: false,
          transfers: [{ kind: "transfer", from: account.address, to: other.address, value: BigInt(3) }]
        }
      ])
      for (const movement of movements) {
        const transaction = yield* rpc.getTransaction({ hash: movement.transactionHash })
        expect(transaction).toMatchObject({ ledger: movement.block, applicationOrder: movement.transactionIndex })
      }
      // the charge of the Soroban call and its refund, a negative `fee` event after all transactions
      const fees = (yield* indexer.fetchEvents({
        contractIds: [StellarContractAddress.make(Asset.native().contractId(Networks.STANDALONE))],
        topics: [[symbol("fee"), "*"]],
        fromBlock: movements[4].block,
        toBlock: movements[4].block
      })).filter((event) => event.transactionHash === called).map((event) =>
        scValToBigInt(xdr.ScVal.fromXdr(event.value, "base64"))
      )
      expect(fees.map((fee) => fee > BigInt(0))).toStrictEqual([true, false])
      expect(movements[4].fee).toBe(fees[0] + fees[1])
      const balance = (yield* accountEntry(account.address)).balance
      expect(movements.reduce((total, each) => total + each.valueIn - each.valueOut - each.fee, BigInt(0))).toBe(
        balance
      )
      expect(yield* indexer.fetchNativeMovements({ address: account.address, fromBlock: toBlock + BigInt(1), toBlock }))
        .toStrictEqual([])
    }).pipe(Effect.provide(movementsLayer)))
})
