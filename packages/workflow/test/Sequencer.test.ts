import * as Sequencer from "@effect-blockchain/workflow/Sequencer"
import { describe } from "@effect/vitest"
import * as SequencerSuite from "./utils/sequencerSuite.ts"

describe("Sequencer.layerMemory", () => {
  SequencerSuite.suite(() => Sequencer.layerMemory)
})
