// A model of the Starknet sequencer behind a full node, for the tests: a JSON-RPC server that keeps a mempool under
// the rules of the Apollo sequencer and answers a refusal as Juno words it. It runs no contract and checks no
// signature: every transaction it takes into a block succeeds.
//
// The rules are read in the source, at the defaults of the code, and no local node reproduces them. Production may
// run other values: only the suite on Starknet Sepolia (`StarknetSubmission.sepolia.test.ts`) confirms them.
//
// - Gateway, https://github.com/starkware-libs/sequencer/blob/8834bbc/crates/apollo_gateway/src/stateful_transaction_validator.rs
//   a nonce is taken when `account nonce <= nonce <= account nonce + 200` (`max_allowed_nonce_gap`), and an L2 gas
//   price when it is at least the price of the block (`min_gas_price_percentage` of 100). A `DEPLOY_ACCOUNT` is
//   taken at the nonce 0 only, for an account whose nonce is 0. It then runs the validator of the blockifier
//   (`run_validate_entry_point`), every failure of which is the gateway code `VALIDATE_FAILURE`: `__validate__`,
//   and a balance below the resource bounds (`Options.balances`).
// - Mempool, https://github.com/starkware-libs/sequencer/blob/8834bbc/crates/apollo_mempool/src/mempool.rs
//   a transaction replaces the one of its nonce when both its tip and its L2 gas price are at least 10% above, each
//   raise rounded up (`fee_escalation_percentage`), and a transaction leaves after 60 seconds (`transaction_ttl`).
// - Gateway errors, https://github.com/starkware-libs/sequencer/blob/8834bbc/crates/apollo_gateway/src/errors.rs
// - Juno, https://github.com/NethermindEth/juno/blob/d067a3f/rpc/v10/adapt_transaction.go
//   `MakeJSONErrorFromGatewayError` gives the JSON-RPC code of each gateway code, the gateway message as `data`, and
//   the code 63 to a gateway code it does not know.
import { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import * as StarknetNetwork from "@effect-blockchain/starknet/StarknetNetwork"
import * as Effect from "effect/Effect"
import * as http from "node:http"
import { deployAddress, transactionHash } from "../../src/internal/transactionHash.ts"

// the chain ID the model answers: no public network has it
export const NETWORK: StarknetNetwork.StarknetNetwork = {
  name: "SequencerModel",
  chainId: "SN_MODEL",
  confirmations: 0,
  feeTokenAddress: StarknetNetwork.STRK_TOKEN_ADDRESS
}

// `max_allowed_nonce_gap` of the gateway
export const MAX_NONCE_GAP = BigInt(200)
// `fee_escalation_percentage` of the mempool
export const FEE_ESCALATION_PERCENT = BigInt(10)
// `transaction_ttl` of the mempool, in milliseconds
export const TRANSACTION_TTL = 60_000

// the price of a unit of L2 gas when the model starts, in FRI
export const L2_GAS_PRICE = BigInt(1_000_000_000)

const hex = (value: bigint) => `0x${value.toString(16)}`

interface Pooled {
  readonly type: "INVOKE" | "DEPLOY_ACCOUNT"
  readonly hash: string
  readonly address: bigint
  readonly nonce: bigint
  readonly tip: bigint
  readonly l2GasPrice: bigint
  // when the mempool took it, in milliseconds
  receivedAt: number
}

interface RpcError {
  readonly code: number
  readonly message: string
  readonly data?: string
}

// the JSON-RPC errors of Juno (`rpc/rpccore/rpccore.go`)
const INVALID_NONCE = { code: 52, message: "Invalid transaction nonce" }
const DUPLICATE_TX = { code: 59, message: "A transaction with the same hash already exists in the mempool" }
const UNEXPECTED = { code: 63, message: "An unexpected error occurred" }
const TXN_HASH_NOT_FOUND = { code: 29, message: "Transaction hash not found" }
const BLOCK_NOT_FOUND = { code: 24, message: "Block not found" }
const VALIDATION_FAILURE = { code: 55, message: "Account validation failed" }

interface WireTransaction {
  readonly type: "INVOKE" | "DEPLOY_ACCOUNT"
  // of an `INVOKE`
  readonly sender_address: string
  readonly calldata: ReadonlyArray<string>
  // of a `DEPLOY_ACCOUNT`
  readonly class_hash: string
  readonly contract_address_salt: string
  readonly constructor_calldata: ReadonlyArray<string>
  readonly nonce: string
  readonly tip: string
  readonly signature: ReadonlyArray<string>
  readonly resource_bounds: Record<
    "l1_gas" | "l2_gas" | "l1_data_gas",
    { readonly max_amount: string; readonly max_price_per_unit: string }
  >
}

type BlockId = "latest" | "pre_confirmed" | "l1_accepted" | { readonly block_number: number }

/**
 * The state of the model and what a test does to it beside its JSON-RPC.
 */
export interface Model {
  // answers one JSON-RPC request: the result, or the error
  readonly handle: (method: string, params: any) => { readonly result: unknown } | { readonly error: RpcError }
  // closes one block with what the mempool holds and can land
  readonly produceBlock: () => void
  // lets the time to live of a transaction of the mempool pass: the mempool forgets it
  readonly expire: (hash: string) => void
  // the price of a unit of L2 gas, of the next blocks and of the estimates
  readonly setL2GasPrice: (price: bigint) => void
  // gives `amount` FRI to `address`, for a model that checks the balances
  readonly fund: (address: string, amount: bigint) => void
}

export interface Options {
  readonly clock?: (() => number) | undefined
  // the accounts refuse an `INVOKE` that runs no call
  readonly refusesNoCall?: boolean | undefined
  // a price under the one of the block is refused as Madara 0.11.0-alpha.9 words it, under the code 55
  readonly madaraWording?: boolean | undefined
  // An address holds what `fund` gave it, and a transaction whose resource bounds are above the balance of its
  // account is refused. Without it no balance is checked
  readonly balances?: boolean | undefined
}

export const make = (
  { balances = false, clock = Date.now, madaraWording = false, refusesNoCall = false }: Options = {}
): Model => {
  const funds = new Map<bigint, bigint>()
  let head = BigInt(0)
  let l2GasPrice = L2_GAS_PRICE
  // the next nonce of each account, after the last block
  const nonces = new Map<bigint, bigint>()
  // the next nonce of each account after each block that moved it
  const history = new Map<bigint, Array<{ readonly block: bigint; readonly nonce: bigint }>>()
  const pool = new Map<string, Pooled>()
  const landed = new Map<string, { readonly block: bigint; readonly transaction: Pooled }>()
  // the transactions of each block, in their order
  const blocks = new Map<bigint, Array<Pooled>>()

  const nonceOf = (address: bigint) => nonces.get(address) ?? BigInt(0)
  const pooledAt = (address: bigint, nonce: bigint) =>
    [...pool.values()].find((each) => each.address === address && each.nonce === nonce)

  // `remove_expired_txs`, which the mempool runs before it adds or gives transactions
  const evict = () => {
    for (const each of pool.values()) if (clock() - each.receivedAt > TRANSACTION_TTL) pool.delete(each.hash)
  }

  // `increased_enough`: the raise is rounded up, so 0 needs none
  const increasedEnough = (existing: bigint, incoming: bigint) =>
    incoming >= existing + (existing * FEE_ESCALATION_PERCENT + BigInt(99)) / BigInt(100)

  const add = (wire: WireTransaction): { readonly result: unknown } | { readonly error: RpcError } => {
    evict()
    const bound = (name: "l1_gas" | "l2_gas" | "l1_data_gas") => ({
      maxAmount: BigInt(wire.resource_bounds[name].max_amount),
      maxPricePerUnit: BigInt(wire.resource_bounds[name].max_price_per_unit)
    })
    const common = {
      chainId: NETWORK.chainId,
      nonce: BigInt(wire.nonce),
      resourceBounds: { l1Gas: bound("l1_gas"), l2Gas: bound("l2_gas"), l1DataGas: bound("l1_data_gas") },
      tip: BigInt(wire.tip)
    }
    const deployment = {
      classHash: wire.class_hash,
      contractAddressSalt: wire.contract_address_salt,
      constructorCalldata: wire.constructor_calldata
    }
    // the account of a `DEPLOY_ACCOUNT` is the one it deploys
    const senderAddress = wire.type === "DEPLOY_ACCOUNT"
      ? deployAddress(deployment)
      : StarknetAddress.make(`0x${BigInt(wire.sender_address).toString(16).padStart(64, "0")}`)
    const incoming: Pooled = {
      type: wire.type,
      hash: wire.type === "DEPLOY_ACCOUNT"
        ? transactionHash({ ...common, ...deployment, type: "DEPLOY_ACCOUNT" })
        : transactionHash({ ...common, type: "INVOKE", senderAddress, calldata: wire.calldata }),
      address: BigInt(senderAddress),
      nonce: BigInt(wire.nonce),
      tip: BigInt(wire.tip),
      l2GasPrice: bound("l2_gas").maxPricePerUnit,
      receivedAt: clock()
    }
    // `validate_tx_l2_gas_price_within_threshold`: the gateway code `GAS_PRICE_TOO_LOW`, which Juno does not know
    if (incoming.l2GasPrice < l2GasPrice) {
      if (madaraWording) {
        return {
          error: {
            ...VALIDATION_FAILURE,
            data: `Resource bounds were not satisfied: Max L2Gas price (${incoming.l2GasPrice}) is lower than the ` +
              `actual gas price: ${l2GasPrice}.`
          }
        }
      }
      return {
        error: {
          ...UNEXPECTED,
          data: `Transaction L2 gas price ${incoming.l2GasPrice} is below the required threshold ${l2GasPrice}.`
        }
      }
    }
    // `validate_nonce`
    const accountNonce = nonceOf(incoming.address)
    if (incoming.type === "DEPLOY_ACCOUNT") {
      if (accountNonce !== BigInt(0)) {
        return {
          error: {
            ...INVALID_NONCE,
            data: `Invalid deploy account transaction. Account is already deployed (nonce=${hex(accountNonce)}).`
          }
        }
      }
      if (incoming.nonce !== BigInt(0)) {
        return {
          error: {
            ...INVALID_NONCE,
            data: `Invalid transaction nonce. Expected: nonce = 0, got: ${hex(incoming.nonce)}.`
          }
        }
      }
    } else if (incoming.nonce < accountNonce || incoming.nonce > accountNonce + MAX_NONCE_GAP) {
      return {
        error: {
          ...INVALID_NONCE,
          data: `Invalid transaction nonce. Expected: ${hex(accountNonce)} <= nonce <= ${
            hex(accountNonce + MAX_NONCE_GAP)
          }, got: ${hex(incoming.nonce)}.`
        }
      }
    }
    // `MempoolError::DuplicateTransaction`
    if (pool.has(incoming.hash)) return { error: DUPLICATE_TX }
    const existing = pooledAt(incoming.address, incoming.nonce)
    if (existing !== undefined) {
      // `MempoolError::DuplicateNonce`, which the gateway words with its `Debug` and gives the code of a used nonce
      if (
        !increasedEnough(existing.tip, incoming.tip) || !increasedEnough(existing.l2GasPrice, incoming.l2GasPrice)
      ) {
        return {
          error: {
            ...INVALID_NONCE,
            data:
              `MempoolError(DuplicateNonce { address: ContractAddress(PatriciaKey(${senderAddress})), nonce: Nonce(${
                hex(incoming.nonce)
              }) })`
          }
        }
      }
    }
    // `run_validate_entry_point`, after the checks of the mempool. The message is the one a Braavos 1.2.0 account
    // gives on starknet-devnet 0.12.0
    if (refusesNoCall && incoming.type === "INVOKE" && BigInt(wire.calldata[0] ?? "0x0") === BigInt(0)) {
      return { error: { ...VALIDATION_FAILURE, data: "The `validate` entry point panicked with: Index out of bounds" } }
    }
    // `TransactionFeeError::ResourcesBoundsExceedBalance` of the blockifier, in the same validator
    const balance = funds.get(incoming.address) ?? BigInt(0)
    const { l1DataGas, l1Gas, l2Gas } = common.resourceBounds
    const most = l1Gas.maxAmount * l1Gas.maxPricePerUnit + l1DataGas.maxAmount * l1DataGas.maxPricePerUnit +
      l2Gas.maxAmount * (l2Gas.maxPricePerUnit + common.tip)
    if (balances && most > balance) {
      return {
        error: {
          ...VALIDATION_FAILURE,
          data: `Resources bounds ({ l1_gas: { max_amount: ${l1Gas.maxAmount}, max_price_per_unit: ` +
            `${l1Gas.maxPricePerUnit} }, l2_gas: { max_amount: ${l2Gas.maxAmount}, max_price_per_unit: ` +
            `${l2Gas.maxPricePerUnit} }, l1_data_gas: { max_amount: ${l1DataGas.maxAmount}, max_price_per_unit: ` +
            `${l1DataGas.maxPricePerUnit} } }) exceed balance (${balance}).`
        }
      }
    }
    if (existing !== undefined) pool.delete(existing.hash)
    pool.set(incoming.hash, incoming)
    return { result: { transaction_hash: incoming.hash } }
  }

  const produceBlock = () => {
    evict()
    head += BigInt(1)
    const block: Array<Pooled> = []
    blocks.set(head, block)
    for (const address of new Set([...pool.values()].map((each) => each.address))) {
      let nonce = nonceOf(address)
      // a nonce the mempool does not hold, or holds under the price of the block, keeps the later ones waiting
      for (let next = pooledAt(address, nonce); next !== undefined; next = pooledAt(address, nonce)) {
        if (next.l2GasPrice < l2GasPrice) break
        pool.delete(next.hash)
        landed.set(next.hash, { block: head, transaction: next })
        block.push(next)
        nonce += BigInt(1)
      }
      if (nonce === nonceOf(address)) continue
      nonces.set(address, nonce)
      history.set(address, [...(history.get(address) ?? []), { block: head, nonce }])
    }
  }

  const nonceAt = (address: bigint, block: BlockId) => {
    if (typeof block === "string") return nonceOf(address)
    const moves = (history.get(address) ?? []).filter((each) => each.block <= BigInt(block.block_number))
    return moves[moves.length - 1]?.nonce ?? BigInt(0)
  }

  const numberOf = (block: BlockId) => typeof block === "string" ? head : BigInt(block.block_number)
  // a block above the head, which a node answers with `BLOCK_NOT_FOUND`
  const unknownBlock = (block: BlockId) => numberOf(block) > head

  const header = (block: bigint) => ({
    status: "ACCEPTED_ON_L2",
    block_number: Number(block),
    block_hash: hex(block),
    parent_hash: hex(block - BigInt(1)),
    timestamp: 0
  })

  const receiptOf = ({ address, hash, type }: Pooled) => ({
    type,
    ...(type === "DEPLOY_ACCOUNT" ? { contract_address: hex(address) } : {}),
    transaction_hash: hash,
    actual_fee: { amount: "0x0", unit: "FRI" },
    finality_status: "ACCEPTED_ON_L2",
    execution_status: "SUCCEEDED",
    messages_sent: [],
    events: []
  })

  const handle: Model["handle"] = (method, params) => {
    switch (method) {
      case "starknet_chainId":
        return { result: `0x${Buffer.from(NETWORK.chainId).toString("hex")}` }
      case "starknet_blockNumber":
        return { result: Number(head) }
      case "starknet_getNonce":
        if (unknownBlock(params.block_id)) return { error: BLOCK_NOT_FOUND }
        return { result: hex(nonceAt(BigInt(params.contract_address), params.block_id)) }
      case "starknet_getBlockWithTxHashes": {
        if (unknownBlock(params.block_id)) return { error: BLOCK_NOT_FOUND }
        const number = numberOf(params.block_id)
        return { result: { ...header(number), transactions: (blocks.get(number) ?? []).map((each) => each.hash) } }
      }
      case "starknet_getBlockWithReceipts": {
        if (unknownBlock(params.block_id)) return { error: BLOCK_NOT_FOUND }
        const number = numberOf(params.block_id)
        return {
          result: {
            ...header(number),
            transactions: (blocks.get(number) ?? []).map((each) => ({
              transaction: {
                type: each.type,
                version: "0x3",
                // a `DEPLOY_ACCOUNT` has no `sender_address`
                ...(each.type === "INVOKE" ? { sender_address: hex(each.address) } : {}),
                nonce: hex(each.nonce),
                tip: hex(each.tip)
              },
              receipt: receiptOf(each)
            }))
          }
        }
      }
      // the model runs nothing: a transaction uses the same gas whatever it does
      case "starknet_estimateFee":
        return {
          result: (params.request as ReadonlyArray<unknown>).map(() => ({
            l1_gas_consumed: "0x0",
            l1_gas_price: hex(l2GasPrice),
            l1_data_gas_consumed: "0x80",
            l1_data_gas_price: hex(l2GasPrice),
            l2_gas_consumed: hex(BigInt(1_000_000)),
            l2_gas_price: hex(l2GasPrice),
            overall_fee: hex(l2GasPrice * BigInt(1_000_128)),
            unit: "FRI"
          }))
        }
      case "starknet_addInvokeTransaction":
        return add(params.invoke_transaction)
      case "starknet_addDeployAccountTransaction": {
        const added = add(params.deploy_account_transaction)
        if ("error" in added) return added
        const { class_hash, constructor_calldata, contract_address_salt } = params.deploy_account_transaction
        return {
          result: {
            ...(added.result as object),
            contract_address: deployAddress({
              classHash: class_hash,
              contractAddressSalt: contract_address_salt,
              constructorCalldata: constructor_calldata
            })
          }
        }
      }
      case "starknet_getTransactionStatus": {
        evict()
        const hash = String(params.transaction_hash)
        if (landed.has(hash)) return { result: { finality_status: "ACCEPTED_ON_L2", execution_status: "SUCCEEDED" } }
        return pool.has(hash) ? { result: { finality_status: "RECEIVED" } } : { error: TXN_HASH_NOT_FOUND }
      }
      case "starknet_getTransactionReceipt": {
        const hash = String(params.transaction_hash)
        const found = landed.get(hash)
        if (found === undefined) return { error: TXN_HASH_NOT_FOUND }
        const { block, transaction } = found
        return { result: { ...receiptOf(transaction), block_number: Number(block), block_hash: hex(block) } }
      }
      default:
        return { error: { code: -32601, message: "Method not found" } }
    }
  }

  return {
    handle,
    produceBlock,
    expire: (hash) => {
      const pooled = pool.get(hash)
      if (pooled !== undefined) pooled.receivedAt = clock() - TRANSACTION_TTL - 1
      evict()
    },
    setL2GasPrice: (price) => {
      l2GasPrice = price
    },
    fund: (address, amount) => {
      funds.set(BigInt(address), (funds.get(BigInt(address)) ?? BigInt(0)) + amount)
    }
  }
}

// Serves a new model over HTTP on a port of the loopback interface, until the scope closes. Juno answers a JSON-RPC
// error with the status 200
export const start = (options?: Options) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: http.Server; readonly model: Model }>((resume) => {
      const model = make(options)
      const server = http.createServer((request, response) => {
        const chunks: Array<Buffer> = []
        request.on("data", (chunk: Buffer) => chunks.push(chunk))
        request.on("end", () => {
          const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
          response.setHeader("content-type", "application/json")
          response.end(JSON.stringify({ jsonrpc: "2.0", id, ...model.handle(method, params ?? {}) }))
        })
      })
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed({ server, model })))
    }),
    ({ server }) =>
      Effect.sync(() => {
        server.closeAllConnections()
        server.close()
      })
  ).pipe(Effect.map(({ model, server }) => {
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("the model listens on no port")
    return {
      url: `http://127.0.0.1:${address.port}`,
      produceBlock: Effect.sync(model.produceBlock),
      expire: (hash: string) => Effect.sync(() => model.expire(hash)),
      setL2GasPrice: (price: bigint) => Effect.sync(() => model.setL2GasPrice(price)),
      fund: (address: string, amount: bigint) => Effect.sync(() => model.fund(address, amount))
    }
  }))
