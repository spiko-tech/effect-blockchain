// The sequences the exploration found, kept as fixed tests. Each one is the `As a fixed test` part of a report, with
// what it showed: a bug of `src`, a fault of the simulated world, or an invariant that promised too much.
import type { Sequence } from "./all.ts"
import type * as Exploration from "./World.ts"

const usual: Exploration.Config = {
  confirmations: 0,
  rebroadcastAfter: 4,
  replaceAfter: 6,
  feeMultiplier: 1.25,
  feeCapPercent: null,
  maxAttempts: 5
}

export const found: ReadonlyArray<{ readonly name: string; readonly sequence: Sequence }> = [
  {
    // `src`, fixed in 0.1.1: the fee cap leaves no filler, and the cancelled execution no longer sent its lost
    // attempt, so it observed for ever and held the nonce. The story of it is in `cancellation.ts`
    name: "a cancelled execution whose attempt was lost and whose filler is above the fee cap ends",
    sequence: {
      config: { ...usual, confirmations: 1, rebroadcastAfter: 9, feeCapPercent: 300, maxAttempts: 3 },
      steps: [
        ["lose the next broadcasts", { broadcasts: 1 }],
        ["set the minimum fee", { percent: 250 }],
        ["submit", { key: "alice/payment-2" }],
        ["cancel", { key: "alice/payment-2" }]
      ]
    }
  },
  {
    // The world: the transaction of a rival was still in the pool when the next transaction of the account was
    // submitted, which ended `SequenceTaken`. The rest now produces a block before it
    name: "the next transaction of an account meets no rival left in the pool",
    sequence: {
      config: usual,
      steps: [
        ["refuse the next broadcasts for good", { broadcasts: 1 }],
        ["submit", { key: "alice/payment-3" }],
        ["let time pass", { seconds: 1 }],
        ["outbid", { key: "alice/payment-3", percent: 200 }]
      ]
    }
  },
  {
    // The world: a reorganisation forgot the transaction of another signer, and left a nonce that no execution can
    // fill in front of an attempt. It now forgets the transactions of the executions only
    name: "a reorganisation that forgets transactions leaves the ones of other signers in the pool",
    sequence: {
      config: { ...usual, confirmations: 2 },
      steps: [
        ["use the next sequence", { account: "bob" }],
        ["submit", { key: "bob/payment-1" }],
        ["produce a block", null],
        ["reorganise", { depth: 2, forget: true }]
      ]
    }
  },
  {
    // The invariant: an outcome with the sequence `Gap` tells the caller to fill it, and the executions behind it
    // wait until then. The rest now fills it, and the sentence of the invariant says so
    name: "the executions behind a sequence reported as a Gap end once the caller fills it",
    sequence: {
      config: usual,
      steps: [
        ["refuse the next broadcasts", { broadcasts: 2 }],
        ["refuse the next broadcasts for good", { broadcasts: 2 }],
        ["submit", { key: "alice/payment-2" }],
        ["submit", { key: "alice/payment-3" }],
        ["let time pass", { seconds: 1 }]
      ]
    }
  },
  {
    // The world: the step waited for the `cancel` to be read, which an execution that already ends by itself does
    // not do. A step now waits for nothing that needs the clock
    name: "a cancel sent to an execution that is filling its sequence is no failure of the step",
    sequence: {
      config: { ...usual, feeMultiplier: 1.1 },
      steps: [
        ["refuse the next broadcasts", { broadcasts: 2 }],
        ["refuse the next broadcasts for good", { broadcasts: 1 }],
        ["submit", { key: "alice/payment-2" }],
        ["submit", { key: "alice/payment-1" }],
        ["cancel", { key: "alice/payment-2" }]
      ]
    }
  },
  {
    // the world, for the same reason: the runner stopped the execution again while it read its `cancel`
    name: "a cancel sent to an execution the runner stopped is read once the runner starts again",
    sequence: {
      config: { ...usual, rebroadcastAfter: 9, feeMultiplier: 2, maxAttempts: 2 },
      steps: [
        ["stop the runner in the next broadcasts", { broadcasts: 2 }],
        ["submit", { key: "alice/payment-2" }],
        ["cancel", { key: "alice/payment-2" }]
      ]
    }
  }
]
