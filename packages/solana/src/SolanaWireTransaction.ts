/**
 * Solana wire transactions: the bytes `sendTransaction` and `simulateTransaction` take, encoded as base64.
 *
 * @since 0.12.0
 */
import * as Schema from "effect/Schema"

// canonical base64 of at least one byte, with its padding
const base64Regex = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)$/u

/**
 * A Solana transaction in its wire format (the signatures, then the message), encoded as base64, signed or not.
 * Decoding checks the base64 shape only: the node checks the bytes.
 *
 * @since 0.12.0
 * @category schemas
 */
export const SolanaWireTransaction = Schema.String.pipe(
  Schema.check(Schema.isPattern(base64Regex, { expected: "a base64 Solana wire transaction" })),
  Schema.brand("SolanaWireTransaction"),
  Schema.annotate({
    identifier: "SolanaWireTransaction",
    title: "Solana wire transaction",
    description: "a Solana transaction in its wire format, encoded as base64"
  })
)

/**
 * @since 0.12.0
 * @category models
 */
export type SolanaWireTransaction = typeof SolanaWireTransaction.Type
