// The account contracts the story worlds deploy: the classes the wallets deploy on Starknet mainnet and Sepolia,
// committed under `test/fixtures/accounts` and refreshed by `scripts/fetch-account-classes.ts`. A world declares the
// classes of its kind on its node, then deploys one account per story.
import type { StarknetAddress } from "@effect-blockchain/starknet/StarknetAddress"
import type { StarknetChainId } from "@effect-blockchain/starknet/StarknetNetwork"
import * as StarknetSigner from "@effect-blockchain/starknet/StarknetSigner"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"
import { Account, ec, hash, num, RpcProvider, shortString } from "starknet"

export interface AccountKind {
  readonly name: string
  // the class a `DEPLOY_ACCOUNT` names
  readonly classHash: string
  // the fixtures to declare before the first deployment, by file name
  readonly classes: ReadonlyArray<string>
  readonly constructorCalldata: (publicKey: string) => ReadonlyArray<string>
  // the signer of the account at `address`, which holds `key`
  readonly signer: (options: {
    readonly address: StarknetAddress
    readonly key: string
    readonly chainId: StarknetChainId
  }) => Effect.Effect<StarknetSigner.StarknetSigner, StarknetSigner.StarknetSignerError>
  // whether `__validate__` takes an `INVOKE` that runs no call, the filler of `StarknetSubmission.fill`
  readonly validatesNoCall: boolean
  // whether the constructor runs without a signature, as `StarknetRelayer.signDeployAccount` estimates it
  readonly estimatesDeployment: boolean
}

const CLASS_HASHES = {
  "argent-0.4.0": "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f",
  "argent-0.5.0": "0x073414441639dcd11d1846f287650a00c60c416b9d3ba45d31c651672125b2c2",
  "braavos-base": "0x03d16c7a9a60b0593bd202f660a28c5d76e0403601d9ccc7e4fa253b6a70c201",
  "braavos": "0x03957f9f5a1cbfe918cedc2015c85200ca51a5f7506ecb6de98a5207b759bf8a",
  "openzeppelin": "0x061dac032f228abef9c6626f995015233097ae253a7f72d68552db02f2971b8f"
} as const

const plain: AccountKind["signer"] = ({ address, key }) =>
  StarknetSigner.fromPrivateKey({ address, key: Redacted.make(key) })

export const openZeppelin: AccountKind = {
  name: "OpenZeppelin",
  classHash: CLASS_HASHES.openzeppelin,
  classes: ["openzeppelin"],
  constructorCalldata: (publicKey) => [publicKey],
  signer: plain,
  validatesNoCall: true,
  estimatesDeployment: true
}

// An Argent account owned by one Stark key, without a guardian: the constructor takes the owner as the `Starknet`
// variant (0) of its `Signer` enum and the guardian as `Option::None` (1)
// https://github.com/argentlabs/argent-contracts-starknet/blob/v0.4.0/src/presets/argent_account.cairo
const argent = (version: "0.4.0" | "0.5.0"): AccountKind => ({
  name: `Argent ${version}`,
  classHash: CLASS_HASHES[`argent-${version}`],
  classes: [`argent-${version}`],
  constructorCalldata: (publicKey) => ["0x0", publicKey, "0x1"],
  signer: plain,
  validatesNoCall: true,
  estimatesDeployment: true
})

export const argent040: AccountKind = argent("0.4.0")

export const argent050: AccountKind = argent("0.5.0")

// A Braavos account is deployed from its base class, which replaces itself with the implementation named in the
// signature of the `DEPLOY_ACCOUNT`: `[r, s, implementation, 9 zeros, chain ID, r', s']`, where `r'` and `s'` sign the
// Poseidon hash of the 11 felts before them
// https://github.com/myBraavos/braavos-account-cairo/blob/v1.2.0/src/presets/braavos_base_account.cairo
export const braavos: AccountKind = {
  name: "Braavos 1.2.0",
  classHash: CLASS_HASHES["braavos-base"],
  classes: ["braavos-base", "braavos"],
  constructorCalldata: (publicKey) => [publicKey],
  signer: Effect.fnUntraced(function*(options) {
    const signer = yield* plain(options)
    const auxiliary = [
      CLASS_HASHES.braavos,
      ...Array.from({ length: 9 }, () => "0x0"),
      shortString.encodeShortString(options.chainId)
    ]
    const { r, s } = ec.starkCurve.sign(hash.computePoseidonHashOnElements(auxiliary), options.key)
    return {
      address: signer.address,
      signTransaction: (transaction) =>
        Effect.map(
          signer.signTransaction(transaction),
          (signature) =>
            transaction.type === "DEPLOY_ACCOUNT"
              ? [...signature, ...auxiliary, num.toHex(r), num.toHex(s)]
              : signature
        )
    }
  }),
  validatesNoCall: false,
  // the constructor of the base class reads the implementation in the signature
  estimatesDeployment: false
}

export const kinds: ReadonlyArray<AccountKind> = [openZeppelin, argent040, argent050, braavos]

const load = (name: string, kind: "sierra" | "casm") =>
  JSON.parse(
    gunzipSync(readFileSync(new URL(`../fixtures/accounts/${name}.${kind}.json.gz`, import.meta.url))).toString()
  )

// The Sierra class and its CASM as starknet.js declares them. `starknet_getClass` answers the ABI as a string, which
// hashes to another class hash than its array. `starknet_getCompiledCasm` answers `[0]` as the segment lengths of a
// class compiled before Cairo 2.6, which has no segments
const fixtureOf = (name: string) => {
  const contract = load(name, "sierra")
  const casm = load(name, "casm")
  const lengths: ReadonlyArray<number> = casm.bytecode_segment_lengths ?? []
  if (lengths.reduce((total, length) => total + length, 0) !== casm.bytecode.length) {
    delete casm.bytecode_segment_lengths
  }
  return { contract: { ...contract, abi: JSON.parse(contract.abi) }, casm }
}

// Declares the class of the fixture `name` from `declarer`, an account the node predeploys, unless the node has it.
// It answers whether it sent a `DECLARE`: the world then closes a block, as only it knows how its node does, and
// starknet.js estimates the next `DECLARE` at the last closed block. A class hash that differs from the one of the
// wallet is a defect
export const declare = (options: {
  readonly url: string
  readonly name: string
  readonly declarer: { readonly address: string; readonly key: string }
}): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const provider = new RpcProvider({ nodeUrl: options.url })
    const account = new Account({ provider, address: options.declarer.address, signer: options.declarer.key })
    const classHash = CLASS_HASHES[options.name as keyof typeof CLASS_HASHES]
    const known = await provider.getClassByHash(classHash).then(() => true, () => false)
    if (known) return false
    // starknet.js estimates the bounds: a class of a wallet uses over 10^9 L2 gas, most of it for its size
    const declared = await account.declare(fixtureOf(options.name), {
      nonce: await provider.getNonceForAddress(options.declarer.address, "pre_confirmed"),
      tip: BigInt(0)
    })
    // Madara executes a transaction some milliseconds after it took it: a block closed before that leaves it out
    while ((await provider.getTransactionStatus(declared.transaction_hash)).finality_status === "RECEIVED") {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    if (BigInt(declared.class_hash) !== BigInt(classHash)) {
      throw new Error(`${options.name} declares as ${declared.class_hash}, the wallet deploys ${classHash}`)
    }
    return true
  })
