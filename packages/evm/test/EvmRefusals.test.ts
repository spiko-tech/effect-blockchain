// What each EVM client answers to a refused `eth_sendRawTransaction`, the reason `EvmRelayer.broadcast` gives it, and
// whether `EvmSubmission.isFinal` ends the broadcast on it. `measured` answers were read on a node of that version
// started for this table. `trusted` answers were not: their comment tells where they come from.
import * as JsonRpc from "@effect-blockchain/core/JsonRpc"
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"
import * as EvmNetwork from "@effect-blockchain/evm/EvmNetwork"
import * as EvmRelayer from "@effect-blockchain/evm/EvmRelayer"
import * as EvmRpc from "@effect-blockchain/evm/EvmRpc"
import * as EvmSubmission from "@effect-blockchain/evm/EvmSubmission"
import { EvmTransaction } from "@effect-blockchain/evm/EvmTransaction"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { keccak256 } from "viem"

type Reason = EvmRelayer.EvmBroadcastReason["_tag"]

// `Accepted`: the broadcast succeeds with the hash. `Unclassified`: the `EvmRpcError` of the node is kept
type Verdict = "Accepted" | "Unclassified" | Reason

// What each verdict means for the workflow, and whether it ends a first broadcast. A final error makes the workflow
// give the nonce back or fill it, so it must prove that no node holds the transaction.
const FINAL: Record<Verdict, boolean> = {
  // the node has the transaction, in its pool or in a block
  Accepted: false,
  // The nonce is used. It is also the answer of a node for an attempt of ours that is in a block, when that node
  // does not show it by hash yet: `observe` settles it as `Confirmed` or `SequenceTaken`
  InvalidNonce: false,
  // another transaction holds the nonce in the pool: `replace` raises the fee again
  ReplacementUnderpriced: false,
  // the market moved, or the node asks for a higher priority fee: `replace` offers the fee of a new estimate
  FeeTooLow: false,
  // the account can be funded
  InsufficientFunds: false,
  // the nonces below are not used yet: the attempt is sent again every `rebroadcastAfter`
  NonceTooHigh: false,
  // the pool has no room now: the attempt is sent again every `rebroadcastAfter`
  PoolFull: false,
  // A setting of the answering node, `rpc.txfeecap`: another endpoint may take the transaction, or may already hold it
  // when the answer of an earlier broadcast was lost
  FeeTooHigh: false,
  // the bytes break a rule of the chain: no node holds them, and sending them again changes nothing
  InvalidTransaction: true,
  // unknown answers, and a wrong chain ID, which tells that the endpoint serves another chain
  Unclassified: false
}

type Answer = readonly [message: string, verdict: Verdict, code?: number]

interface Client {
  readonly name: string
  readonly measured: ReadonlyArray<Answer>
  readonly trusted: ReadonlyArray<Answer>
}

const clients: ReadonlyArray<Client> = [
  {
    name: "go-ethereum 1.17.12",
    measured: [
      ["already known", "Accepted"],
      ["replacement transaction underpriced", "ReplacementUnderpriced"],
      ["nonce too low: next nonce 3, tx nonce 2", "InvalidNonce"],
      [
        "insufficient funds for gas * price + value: balance 0, tx cost 49264813878001, overshot 49264813878001",
        "InsufficientFunds"
      ],
      ["tx fee (2.10 ether) exceeds the configured cap (1.00 ether)", "FeeTooHigh"],
      ["intrinsic gas too low: have 1000, want 21000", "InvalidTransaction"],
      ["exceeds block gas limit", "InvalidTransaction"],
      ["invalid sender: invalid chain id for signer: have 1338 want 1337", "Unclassified"],
      ["only replay-protected (EIP-155) transactions allowed over RPC", "InvalidTransaction"],
      ["rlp: too few elements for types.DynamicFeeTx", "InvalidTransaction"],
      ["transaction gas price below minimum: gas tip cap 0, minimum needed 1", "FeeTooLow"]
    ],
    // `core/txpool/errors.go` and `core/error.go` of go-ethereum 1.17.12: not provoked on the dev node
    trusted: [
      ["max priority fee per gas higher than max fee per gas", "InvalidTransaction"],
      ["transaction type not supported", "InvalidTransaction"],
      // EIP-3860, `ErrMaxInitCodeSizeExceeded`: the dev chain runs a later fork, whose limit is 131072 bytes
      ["max initcode size exceeded", "InvalidTransaction"],
      ["txpool is full", "PoolFull"],
      // a full pool, for a transaction cheaper than all it holds
      ["transaction underpriced", "FeeTooLow"]
    ]
  },
  {
    name: "Bor 2.13.2",
    measured: [
      ["already known", "Accepted"],
      ["replacement transaction underpriced", "ReplacementUnderpriced"],
      ["nonce too low: next nonce 1, tx nonce 0", "InvalidNonce"],
      [
        "insufficient funds for gas * price + value: balance 0, tx cost 630027199704001, overshot 630027199704001",
        "InsufficientFunds"
      ],
      ["tx fee (2.10 ether) exceeds the configured cap (1.00 ether)", "FeeTooHigh"],
      ["intrinsic gas too low: gas 1000, minimum needed 21000", "InvalidTransaction"],
      ["exceeds block gas limit", "InvalidTransaction"],
      ["invalid sender: invalid chain id for signer: have 1338 want 1337", "Unclassified"],
      ["only replay-protected (EIP-155) transactions allowed over RPC", "InvalidTransaction"],
      ["rlp: too few elements for types.DynamicFeeTx", "InvalidTransaction"],
      // the default of Bor: a priority fee under 25 gwei
      ["transaction gas price below minimum: gas tip cap 1, minimum needed 25000000000", "FeeTooLow"]
    ],
    trusted: []
  },
  {
    name: "reth 2.12.1",
    measured: [
      ["already known", "Accepted"],
      ["replacement transaction underpriced", "ReplacementUnderpriced"],
      ["nonce too low: next nonce 1, tx nonce 0", "InvalidNonce"],
      ["insufficient funds for gas * price + value: have 0 want 42550767924001", "InsufficientFunds", -32003],
      [
        "tx fee (2100000000000000000 wei) exceeds the configured cap (1000000000000000000 wei)",
        "FeeTooHigh"
      ],
      ["intrinsic gas too low", "InvalidTransaction"],
      ["exceeds block gas limit", "InvalidTransaction"],
      // EIP-3860: a creation whose init code is above 49152 bytes
      ["max initcode size exceeded", "InvalidTransaction"],
      // EIP-7825: above 16777216 gas
      ["gas limit too high", "InvalidTransaction", -32003],
      ["invalid chain ID", "Unclassified"],
      ["failed to decode signed transaction", "InvalidTransaction", -32602]
    ],
    // reported for reth 2.12.1 and taken on trust: the dev node never gave it
    trusted: [
      ["max priority fee per gas higher than max fee per gas", "InvalidTransaction", -32003],
      ["txpool is full", "PoolFull", -32003]
    ]
  },
  {
    name: "Erigon 3.8.3",
    measured: [],
    // reported for a node of Erigon 3.8.3, and each message is in the binary of `erigontech/erigon:v3.8.3`
    trusted: [
      ["ALREADY_EXISTS: already known", "Accepted"],
      ["INTERNAL_ERROR: could not replace existing tx", "ReplacementUnderpriced"],
      ["INTERNAL_ERROR: nonce too low", "InvalidNonce"],
      // a nonce more than 64 above the one of the account
      [
        "INTERNAL_ERROR: nonce gap too large: transaction nonce is too far ahead of sender's on-chain nonce",
        "NonceTooHigh"
      ],
      ["INTERNAL_ERROR: insufficient funds", "InsufficientFunds"],
      ["INTERNAL_ERROR: IntrinsicGas", "InvalidTransaction"],
      ["INVALID: max priority fee per gas higher than max fee per gas", "InvalidTransaction"],
      ["INTERNAL_ERROR: gas limit is too high", "InvalidTransaction"],
      ["invalid chain id, expected: 1337 got: 1338", "Unclassified"],
      ["INTERNAL_ERROR: pending sub-pool is full", "PoolFull"],
      ["INTERNAL_ERROR: fee too low", "FeeTooLow"],
      ["INTERNAL_ERROR: underpriced", "FeeTooLow"]
    ]
  },
  {
    name: "Nethermind 2.3.0",
    measured: [],
    // reported for a node of Nethermind 2.3.0
    trusted: [
      ["already known", "Accepted"],
      ["replacement transaction underpriced", "ReplacementUnderpriced"],
      ["nonce too low", "InvalidNonce"],
      ["insufficient funds for gas * price + value, Balance is zero, cannot pay gas", "InsufficientFunds"],
      ["transaction invalid, intrinsic gas too low", "InvalidTransaction"],
      [
        "transaction invalid, InvalidMaxPriorityFeePerGas: Cannot be higher than maxFeePerGas.",
        "InvalidTransaction"
      ],
      ["gas limit reached, Gas limit: 16777216, gas limit of rejected tx: 16777217", "InvalidTransaction"],
      ["transaction invalid, InvalidTxChainId: Expected 99, got 100.", "Unclassified"],
      ["Invalid RLP.", "InvalidTransaction"],
      // a full pool
      ["transaction underpriced", "FeeTooLow"],
      // the names of `AcceptTxResult`, which older versions answer
      ["AlreadyKnown", "Accepted"],
      ["OldNonce", "InvalidNonce"],
      ["ReplacementNotAllowed", "ReplacementUnderpriced"],
      ["FeeTooLow", "FeeTooLow"],
      ["InsufficientFunds", "InsufficientFunds"]
    ]
  },
  {
    name: "Besu 26.12.1",
    measured: [],
    // `RpcErrorType` in `besu-ethereum-api-26.12.1.jar` of `hyperledger/besu:26.12.1`. The node was not run
    trusted: [
      ["Known transaction", "Accepted"],
      ["Replacement transaction underpriced", "ReplacementUnderpriced"],
      ["Nonce too low", "InvalidNonce", -32001],
      ["Nonce too high", "NonceTooHigh"],
      ["Transaction nonce is too distant from current sender nonce", "NonceTooHigh"],
      ["Upfront gas cost exceeds account balance", "InsufficientFunds", -32004],
      ["Gas price below configured minimum gas price", "FeeTooLow"],
      ["Gas price below current base fee", "FeeTooLow"],
      ["Transaction fee cap exceeded", "FeeTooHigh"],
      ["Intrinsic gas exceeds gas limit", "InvalidTransaction", -32003],
      ["Transaction gas limit exceeds block gas limit", "InvalidTransaction", -32005],
      ["Transaction gas limit cap exceeded", "InvalidTransaction"],
      ["Max priority fee per gas exceeds max fee per gas", "InvalidTransaction"],
      ["Invalid transaction type", "InvalidTransaction"],
      ["Wrong chainId", "Unclassified"],
      // the node is not in sync yet
      ["Transaction pool not enabled. (Either txpool explicitly disabled, or node not yet in sync).", "Unclassified"]
    ]
  },
  {
    name: "Anvil 1.9.0",
    measured: [
      ["transaction already imported", "Accepted", -32003],
      ["replacement transaction underpriced", "ReplacementUnderpriced", -32003],
      ["nonce too low", "InvalidNonce", -32003],
      ["Insufficient funds for gas * price + value", "InsufficientFunds", -32003],
      ["max fee per gas less than block base fee", "FeeTooLow", -32003],
      ["intrinsic gas too low", "InvalidTransaction"],
      ["intrinsic gas too high -- tx.gas_limit > env.block.gas_limit", "InvalidTransaction"],
      // EIP-3860: a creation whose init code is above 49152 bytes
      ["max initcode size exceeded", "InvalidTransaction", -32003],
      ["invalid chain id for signer", "Unclassified", -32003],
      ["Failed to decode transaction", "InvalidTransaction", -32602]
    ],
    trusted: []
  },
  {
    name: "Nitro 3.13.0",
    measured: [
      // the sequencer has no pool: a transaction it took is in a block
      ["nonce too low: address 0x56911373fd3f90C55aBE7502cD492BfC985a240e, tx: 0 state: 1", "InvalidNonce"],
      // answered after about 1 second: the sequencer waits for the nonces below, and queues nothing
      ["nonce too high: address 0x56911373fd3f90C55aBE7502cD492BfC985a240e, tx: 2 state: 1", "NonceTooHigh"],
      [
        "insufficient funds for gas * price + value: address 0x9d9F2a676B41216D25Dd3710877d77745a2a4A06 have 0 want 3600000000000001",
        "InsufficientFunds"
      ],
      [
        "max fee per gas less than block base fee: address 0x56911373fd3f90C55aBE7502cD492BfC985a240e, maxFeePerGas: 50000000 baseFee: 100000000",
        "FeeTooLow"
      ],
      // the gas limit must also cover the fee of the data posted to the parent chain, which moves
      ["intrinsic gas too low", "InvalidTransaction"],
      // EIP-3860
      ["max initcode size exceeded: code size 49153 limit 49152", "InvalidTransaction"],
      ["tx fee (2.10 ether) exceeds the configured cap (1.00 ether)", "FeeTooHigh"],
      ["invalid chain id for signer: have 412347 want 412346", "Unclassified"],
      ["rlp: too few elements for types.DynamicFeeTx", "InvalidTransaction"]
    ],
    // reported for a sequencer that still holds the first transaction in its queue, which the dev node never does
    trusted: [
      ["already known", "Accepted"],
      ["replacement transaction underpriced", "ReplacementUnderpriced"]
    ]
  },
  {
    name: "octez-evm-node 0.69 (Etherlink)",
    measured: [
      ["Nonce too low", "InvalidNonce", -32003],
      // the 17th transaction of a sender in the pool
      ["Limit of transaction for a user was reached. Transaction is rejected.", "PoolFull", -32003],
      [
        "Error:\n  The provided gas limit (1000) is insufficient to cover the transaction cost of 621000 gas. Please increase the gas limit or use eth_estimateGas to get the recommended amount.\n",
        "InvalidTransaction",
        -32603
      ],
      ["Error:\n  Invalid EIP-1559 transaction\n", "InvalidTransaction", -32603],
      // EIP-3860, with a gas limit that covers the transaction
      ["Contract initcode exceeded the allowed size of 49152 bytes.", "InvalidTransaction", -32003],
      ["Invalid chain id", "Unclassified", -32003]
    ],
    // `etherlink/bin_node/lib_dev/prevalidator.ml` of octez-evm-node 0.69: not provoked on the sandbox, which takes
    // a transaction of an account without funds and one under the base fee, and drops them at the next block
    trusted: [
      ["Cannot prepay transaction.", "InsufficientFunds", -32003],
      ["Max gas fee too low", "FeeTooLow", -32003]
    ]
  }
]

const SIGNED = EvmHexData.make("0x02ab")

const known = Schema.decodeUnknownSync(EvmTransaction)({
  hash: keccak256(SIGNED),
  from: "0x" + "11".repeat(20),
  to: "0x" + "22".repeat(20),
  nonce: "0x0",
  value: "0x0",
  input: "0x",
  gas: "0x5208",
  blockNumber: "0x1",
  blockHash: "0x" + "ab".repeat(32),
  transactionIndex: "0x0"
})

// A relayer over a node that refuses every broadcast with `message`, and knows the transaction by hash or not. The
// relayer calls no other method: any other member dies
const broadcast = (message: string, code: number, transaction: EvmTransaction | null) => {
  const rpc = new Proxy(
    {
      network: EvmNetwork.make("Ethereum"),
      sendRawTransaction: () =>
        Effect.fail(
          new EvmRpc.EvmRpcError({
            reason: new JsonRpc.Rejected(),
            method: "eth_sendRawTransaction",
            endpoint: "a",
            code,
            cause: new Error(message)
          })
        ),
      getTransactionByHash: () => Effect.succeed(transaction)
    } as Partial<EvmRpc.EvmRpc["Service"]>,
    { get: (target, key) => Reflect.get(target, key) ?? (() => Effect.die(`unused: ${String(key)}`)) }
  ) as EvmRpc.EvmRpc["Service"]
  return Effect.flatMap(EvmRelayer.EvmRelayer, (relayer) => relayer.broadcast({ signed: SIGNED })).pipe(
    Effect.provide(EvmRelayer.layer().pipe(Layer.provide(Layer.succeed(EvmRpc.EvmRpc, rpc)), Layer.orDie)),
    Effect.match({
      onSuccess: () => ({ verdict: "Accepted" as Verdict, final: false }),
      onFailure: (error) => ({
        verdict: (error._tag === "EvmBroadcastError" ? error.reason._tag : "Unclassified") as Verdict,
        final: EvmSubmission.isFinal(error, "broadcast")
      })
    })
  )
}

describe("refusals of eth_sendRawTransaction by client", () => {
  for (const client of clients) {
    const answers = [
      ...client.measured.map((answer) => ({ answer, source: "measured" })),
      ...client.trusted.map((answer) => ({ answer, source: "trusted" }))
    ]
    describe(client.name, () => {
      for (const { answer: [message, verdict, code = -32000], source } of answers) {
        it.effect(`${JSON.stringify(message)} (${source}) is ${verdict}`, () =>
          Effect.gen(function*() {
            expect(yield* broadcast(message, code, null)).toStrictEqual({ verdict, final: FINAL[verdict] })
            // a used nonce is a success when the node knows the transaction, and nothing else changes
            expect((yield* broadcast(message, code, known)).verdict).toBe(
              verdict === "InvalidNonce" ? "Accepted" : verdict
            )
          }))
      }
    })
  }

  it("ends a broadcast only on bytes that no node takes", () => {
    expect(Object.entries(FINAL).filter(([, final]) => final).map(([verdict]) => verdict)).toStrictEqual([
      "InvalidTransaction"
    ])
  })

  it("gives every reason of the relayer to an answer of the table", () => {
    const given = new Set(
      clients.flatMap((client) => [...client.measured, ...client.trusted]).map(([, verdict]) => verdict)
    )
    expect([...given].sort()).toStrictEqual(Object.keys(FINAL).sort())
  })
})
