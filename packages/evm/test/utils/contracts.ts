// The contracts the tests and the stories of a creation deploy, written in EVM opcodes: no compiler is needed, and
// every EVM client runs them. Init code is what a creation carries in `data`: it runs once, and what it returns is
// the code of the contract.
import { EvmHexData } from "@effect-blockchain/evm/EvmHexData"

// `PUSH1 <size> PUSH1 0x0c PUSH1 0 CODECOPY PUSH1 <size> PUSH1 0 RETURN`: returns the `size` bytes that follow these
// 12 bytes
const deploying = (code: string) => {
  const size = ((code.length - 2) / 2).toString(16).padStart(2, "0")
  return EvmHexData.make(`0x60${size}600c60003960${size}6000f3${code.slice(2)}`)
}

// `PUSH1 0 PUSH1 0 LOG0 STOP`: a call of the contract emits one log without topic nor data, for 381 gas
export const LOGGER_CODE = EvmHexData.make("0x60006000a000")
export const LOGGER = deploying(LOGGER_CODE)

// `STOP`: another contract, for a creation that is no attempt
export const IDLE_CODE = EvmHexData.make("0x00")
export const IDLE = deploying(IDLE_CODE)

// `PUSH1 0 PUSH1 0 REVERT`: a constructor that reverts
export const REVERTS = EvmHexData.make("0x60006000fd")

// `STOP`: a constructor that returns nothing. The creation would land with status 1 and deploy no code
export const DEPLOYS_NOTHING = EvmHexData.make("0x00")

// `CALLER SELFDESTRUCT`: the code of a library. A contract that runs it by a delegate call destroys itself
export const DESTROYER_CODE = EvmHexData.make("0x33ff")
export const DESTROYER = deploying(DESTROYER_CODE)

// A constructor that runs the library at `destroyer` by a delegate call, then returns one byte of code:
// `PUSH1 0 PUSH1 0 PUSH1 0 PUSH1 0 PUSH20 <destroyer> GAS DELEGATECALL POP`, then the 12 bytes of `deploying` for
// the byte at 0x2c. `eth_call` answers that byte, and the contract is destroyed at the end of its transaction
// (EIP-6780: https://eips.ethereum.org/EIPS/eip-6780)
export const destroysItselfAndReturnsCode = (destroyer: string) =>
  EvmHexData.make(`0x600060006000600073${destroyer.slice(2)}5af4506001602c60003960016000f300`)

// `PUSH2 0x6001 PUSH1 0 RETURN`: returns 24577 bytes of code, one above the limit of EIP-170
export const CODE_OVER_EIP_170 = EvmHexData.make("0x6160016000f3")

// 49153 bytes of init code, one above the limit of EIP-3860
export const INIT_CODE_OVER_EIP_3860 = EvmHexData.make(`0x${"00".repeat(49153)}`)

// The gas a creation pays before its init code runs: 21000 of a transaction, 32000 of a creation (EIP-2), 16 per
// byte of init code and 4 per zero byte (EIP-2028), and 2 per word of init code (EIP-3860)
export const intrinsicGas = (initCode: EvmHexData): bigint => {
  const bytes = Buffer.from(initCode.slice(2), "hex")
  const data = bytes.reduce((gas, byte) => gas + (byte === 0 ? 4 : 16), 0)
  return BigInt(21000 + 32000 + data + 2 * Math.ceil(bytes.length / 32))
}
