/**
 * CBOR → DecodedTx. The ONLY module that touches @meshsdk/core-cst.
 *
 * Verified paths (2026-12-18, real preprod script-tx fixture 9dd985d0…):
 *  - transactionPrototypeFromHex: structured body/witness data (plain JSON-like)
 *  - Transaction.fromCbor().body().scriptDataHash() / .witnessSet().redeemers()/.plutusData()
 *  - hashScriptData(Costmdls, Redeemers, CborSet?) — recomputation matched the
 *    on-chain script_data_hash byte-for-byte
 *  - transactionOutputPrototypeToCardano(protoOut).toCore().to_bytes() — ledger-exact sizes
 *  - Ed25519PublicKey.fromHex(vkey).hash().to_hex() — key hash from a witness vkey
 */
import {
  CostModel,
  Costmdls,
  Redeemers,
  Transaction,
  hashScriptData,
  hexToBytes,
  resolveTxHash,
  transactionOutputPrototypeToCardano,
  transactionPrototypeFromHex,
} from "@meshsdk/core-cst";
import { blake2b } from "blakejs";
import type { Amount, DecodedTx, ProtocolParams, RedeemerInfo, TxOutput, TxRef } from "./types.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Loose shapes of the core-cst prototype data (validated at runtime in tests). */
interface ProtoRef {
  transaction_id?: string;
  index?: number | string;
}
interface ProtoAmount {
  coin?: string | number;
  multiasset?: Record<string, Record<string, string | number>>;
}
interface ProtoOutput {
  address?: string;
  amount?: ProtoAmount;
}
interface ProtoRedeemer {
  tag?: { type?: string };
  index?: string | number;
  ex_units?: { mem?: string | number; steps?: string | number };
}
interface ProtoWitness {
  vkeys?: { vkey?: string }[];
  plutus_v1_scripts?: unknown[];
  plutus_v2_scripts?: unknown[];
  plutus_v3_scripts?: unknown[];
  native_scripts?: unknown[];
  redeemers?: ProtoRedeemer[];
}
interface ProtoBody {
  fee?: string | number;
  ttl?: string | number;
  validity_start_interval?: string | number;
  inputs?: ProtoRef[];
  reference_inputs?: ProtoRef[];
  collateral?: ProtoRef[];
  collateral_return?: ProtoRef | ProtoRef[];
  total_collateral?: string | number;
  outputs?: ProtoOutput[];
  mint?: Record<string, Record<string, string | number>>;
  withdrawals?: unknown;
  required_signers?: string[];
  script_data_hash?: string;
  [k: string]: unknown;
}
interface Proto {
  body?: ProtoBody;
  witness_set?: ProtoWitness;
  is_valid?: boolean;
}

export class DecodeError extends Error {}

const toBig = (v: unknown): bigint | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  try {
    return BigInt(String(v));
  } catch {
    return undefined;
  }
};

function toRef(r: ProtoRef | undefined): TxRef | undefined {
  if (!r?.transaction_id) return undefined;
  const index = Number(r.index ?? 0);
  return { txId: String(r.transaction_id), index, ref: `${String(r.transaction_id)}#${index}` };
}

function toAmount(a: ProtoAmount | undefined): Amount {
  const coin = toBig(a?.coin) ?? 0n;
  if (!a?.multiasset || typeof a.multiasset !== "object") return { coin };
  const multiasset: Record<string, Record<string, bigint>> = {};
  for (const [pid, assets] of Object.entries(a.multiasset)) {
    multiasset[pid] = {};
    for (const [name, qty] of Object.entries(assets ?? {})) {
      multiasset[pid][name] = toBig(qty) ?? 0n;
    }
  }
  return { coin, multiasset };
}

function isNonEmpty(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return Boolean(v);
}

/**
 * Body keys whose presence does NOT break an exact ADA-balance model — the balance
 * rule may run when ONLY these keys are present. This is a WHITELIST (not a
 * blacklist of guessed field names): any OTHER non-empty body key — `certs`,
 * `voting_procedures`, `voting_proposals`, `current_treasury_value`, `donation`, or
 * any future era's field — marks the tx complex and the balance rule skips itself
 * (honesty over false confidence). Key names are exactly the ones
 * @meshsdk/core-cst `transactionBodyToPrototype` emits (verified against its source
 * and live prototype dumps; the previous blacklist had missed `voting_proposals`
 * and `current_treasury_value`). `auxiliary_data_hash` and `network_id` cannot
 * affect ADA conservation and are safe to ignore.
 */
export const BALANCE_SAFE_BODY_KEYS: ReadonlySet<string> = new Set([
  "fee", "inputs", "outputs", "ttl", "validity_start_interval",
  "collateral", "collateral_return", "total_collateral", "mint", "withdrawals",
  "reference_inputs", "required_signers", "script_data_hash",
  "auxiliary_data_hash", "network_id",
]);

/** True when the body carries a non-empty field outside the balance-safe set. */
export function hasUnmodeledBodyFields(body: Record<string, unknown>): boolean {
  return Object.entries(body).some(([k, v]) => !BALANCE_SAFE_BODY_KEYS.has(k) && isNonEmpty(v));
}

/**
 * Derive the Ed25519 key hash of a witness vkey (hex public key):
 * blake2b with a 28-byte output directly (BLAKE2b-224) — the Cardano standard for
 * key/script hashes. NOTE: blake2b-256 truncated to 28 bytes is a DIFFERENT digest
 * (BLAKE2b mixes the output length into its init) — verified empirically against the
 * fixture: blake2b-224(vkey) === the tx's on-chain required signer, blake2b-256[:28]
 * does not. @cardano-sdk's Ed25519PublicKey.hash() requires native sodium (absent in
 * plain Node), so blakejs (pure JS, already in the core-cst tree) is the portable path.
 */
export function keyHashOfVkey(vkeyHex: string): string {
  const digest = blake2b(hexToBytes(vkeyHex), undefined, 28);
  let hex = "";
  for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, "0");
  return hex;
}

function decodeViaPrototype(cborHex: string): DecodedTx {
  let proto: Proto;
  try {
    proto = transactionPrototypeFromHex(cborHex) as unknown as Proto;
  } catch (e) {
    throw new DecodeError(
      `not a decodable Cardano transaction: ${e instanceof Error ? e.message.slice(0, 140) : String(e).slice(0, 140)}`,
    );
  }
  const body = proto.body ?? {};
  const ws = proto.witness_set ?? {};

  let hash = "";
  try {
    hash = String(resolveTxHash(cborHex));
  } catch {
    /* hash stays "" — size/fee checks still work */
  }
  const sizeBytes = hexToBytes(cborHex).length;

  // Any non-empty body key outside the balance-safe whitelist → balance rule skips
  // itself (honesty over false confidence — see BALANCE_SAFE_BODY_KEYS).
  let hasComplexFields = hasUnmodeledBodyFields(body);

  // Withdrawals: model only a flat {address: amount} map.
  let withdrawals: Record<string, bigint> | undefined;
  if (isNonEmpty(body.withdrawals)) {
    const w = body.withdrawals;
    if (w && typeof w === "object" && !Array.isArray(w)) {
      withdrawals = {};
      for (const [addr, amt] of Object.entries(w as Record<string, unknown>)) {
        const b = toBig(amt);
        if (b === undefined) {
          hasComplexFields = true;
          withdrawals = undefined;
          break;
        }
        withdrawals[addr] = b;
      }
    } else {
      hasComplexFields = true;
    }
  }

  // collateral_return is modeled by the prototype as an OUTPUT ({address, amount}), not a
  // ref (verified live 2026-12-18 against fixture 9dd985d0…).
  const crRaw = body.collateral_return as ProtoOutput | ProtoOutput[] | undefined;
  const crObj = Array.isArray(crRaw) ? crRaw[0] : crRaw;
  const collateralReturn: TxOutput | undefined =
    crObj && typeof crObj === "object" && crObj.address
      ? { address: String(crObj.address), amount: toAmount(crObj.amount) }
      : undefined;

  const vkeyHashes: string[] = [];
  for (const vk of ws.vkeys ?? []) {
    if (vk?.vkey) {
      try {
        vkeyHashes.push(keyHashOfVkey(String(vk.vkey)));
      } catch {
        /* skip unparseable witness entries; signers rule reports what's missing */
      }
    }
  }

  const plutusScriptVersions = ([1, 2, 3] as const).filter((v) =>
    isNonEmpty(ws[`plutus_v${v}_scripts` as keyof ProtoWitness]),
  ) as number[];

  const redeemers: RedeemerInfo[] = (ws.redeemers ?? [])
    .map((r): RedeemerInfo | undefined => {
      const mem = toBig(r?.ex_units?.mem);
      const steps = toBig(r?.ex_units?.steps);
      if (mem === undefined || steps === undefined) return undefined;
      return {
        tag: String(r?.tag?.type ?? "UNKNOWN"),
        index: Number(r?.index ?? 0),
        mem,
        steps,
      };
    })
    .filter((r): r is RedeemerInfo => r !== undefined);

  return {
    hex: cborHex,
    hash,
    sizeBytes,
    fee: toBig(body.fee) ?? 0n,
    ttl: toBig(body.ttl),
    validityStart: toBig(body.validity_start_interval),
    inputs: (body.inputs ?? []).map(toRef).filter((r): r is TxRef => r !== undefined),
    referenceInputs: (body.reference_inputs ?? []).map(toRef).filter((r): r is TxRef => r !== undefined),
    collateral: (body.collateral ?? []).map(toRef).filter((r): r is TxRef => r !== undefined),
    ...(collateralReturn ? { collateralReturn } : {}),
    ...(toBig(body.total_collateral) !== undefined ? { totalCollateral: toBig(body.total_collateral) } : {}),
    outputs: (body.outputs ?? []).map((o) => ({
      address: String(o?.address ?? ""),
      amount: toAmount(o?.amount),
    })),
    ...(isNonEmpty(body.mint)
      ? {
          mint: Object.fromEntries(
            Object.entries(body.mint as Record<string, Record<string, string | number>>).map(([pid, assets]) => [
              pid,
              Object.fromEntries(Object.entries(assets ?? {}).map(([n, q]) => [n, toBig(q) ?? 0n])),
            ]),
          ),
        }
      : {}),
    ...(withdrawals ? { withdrawals } : {}),
    hasComplexFields,
    ...(Array.isArray(body.required_signers) && body.required_signers.length > 0
      ? { requiredSigners: body.required_signers.map(String) }
      : {}),
    ...(body.script_data_hash ? { scriptDataHash: String(body.script_data_hash) } : {}),
    plutusScriptVersions,
    hasNativeScripts: isNonEmpty(ws.native_scripts),
    vkeyHashes,
    redeemers,
    ...(proto.is_valid !== undefined ? { isPrototypeValid: Boolean(proto.is_valid) } : {}),
  };
}

/**
 * Decode directly via @cardano-sdk/core (CSL) when core-cst's prototype
 * conversion fails. The prototype path calls `address().toBech32()`, which
 * throws on Byron-era (legacy) addresses — verified live 2026-12-21: 3 of 40
 * confirmed mainnet txs carried Byron addresses and previously mis-reported
 * as STRUCTURAL_CBOR_INVALID. Addresses use bech32 when possible, base58
 * (legacy) otherwise; the rules only need coin + serialized sizes from
 * outputs, so this fallback is lossless for phase-1. Witnesses of Byron
 * inputs are legacy bootstraps (not Shelley vkeys) — vkeyHashes therefore
 * come from vkeys only.
 */
const REDEEMER_TAG_NAMES: Record<number, string> = {
  0: "SPEND", 1: "MINT", 2: "CERT", 3: "REWARD", 4: "VOTE", 5: "VOTING_PROPOSAL",
};

function cslAddressToString(addr: any): string {
  try {
    return String(addr.toBech32());
  } catch {
    // Byron-era (legacy) addresses are not bech32-encodable — base58 is their
    // canonical form (matches what Koios reports as payment_addr.bech32).
    try { return String(addr.toBase58()); } catch { return String(addr.toBytes?.() ?? "?"); }
  }
}

function cslAmountToAmount(amount: any): Amount {
  const coin = BigInt(String(amount.coin().toString()));
  const ma = amount.multiasset?.();
  if (!ma) return { coin };
  const multiasset: Record<string, Record<string, bigint>> = {};
  for (const [assetId, qty] of ma) {
    const id = String(assetId); // hex: 56-char policy id + asset name
    (multiasset[id.slice(0, 56)] ??= {})[id.slice(56)] = BigInt(String(qty.toString()));
  }
  return { coin, multiasset };
}

function cslRefToTxRef(ref: any): TxRef {
  const txId = String(ref.transactionId().toString());
  const index = Number(ref.index());
  return { txId, index, ref: `${txId}#${index}` };
}

function cslTxOutToTxOutput(out: any): TxOutput {
  return { address: cslAddressToString(out.address()), amount: cslAmountToAmount(out.amount()) };
}

function decodeViaCsl(cborHex: string): DecodedTx {
  const t: any = (Transaction as any).fromCbor(cborHex);
  const b: any = t.body();
  const ws: any = t.witnessSet();

  let hash = "";
  try { hash = String(resolveTxHash(cborHex)); } catch { /* stays "" */ }
  const sizeBytes = hexToBytes(cborHex).length;

  // Complex-field detection mirroring the prototype whitelist semantics:
  // certs / votes / proposals / treasury / donation / guards break the ADA
  // balance model → skip the balance rule (honest note).
  const sizeOf = (opt: any): number => (opt ? Number(opt.size?.() ?? 0) : 0);
  let hasComplexFields =
    sizeOf(b.certs?.()) > 0 ||
    b.votingProcedures?.() !== undefined ||
    sizeOf(b.proposalProcedures?.()) > 0 ||
    b.currentTreasuryValue?.() !== undefined ||
    b.donation?.() !== undefined ||
    b.guards?.() !== undefined;

  // Withdrawals: flat reward-account → coin map.
  let withdrawals: Record<string, bigint> | undefined;
  const w = b.withdrawals?.();
  if (w) {
    withdrawals = {};
    for (const [account, coin] of w) {
      try {
        withdrawals[cslAddressToString(account)] = BigInt(String(coin.toString()));
      } catch {
        hasComplexFields = true;
        withdrawals = undefined;
        break;
      }
    }
  }

  const cr = b.collateralReturn?.();
  const collateralReturn = cr ? cslTxOutToTxOutput(cr) : undefined;

  const vkeyHashes: string[] = [];
  for (const vk of ws.vkeys?.()?.values?.() ?? []) {
    try { vkeyHashes.push(keyHashOfVkey(String(vk.vkey().toHex()))); } catch { /* skip */ }
  }
  const plutusScriptVersions = ([1, 2, 3] as const).filter((v) => sizeOf(ws[`plutusV${v}Scripts`]?.()) > 0) as number[];
  const redeemers: RedeemerInfo[] = [];
  for (const r of ws.redeemers?.()?.values?.() ?? []) {
    try {
      redeemers.push({
        tag: REDEEMER_TAG_NAMES[Number(r.tag())] ?? String(r.tag()),
        index: Number(r.index()),
        mem: BigInt(String(r.exUnits().mem().toString())),
        steps: BigInt(String(r.exUnits().steps().toString())),
      });
    } catch { /* skip unparseable redeemer */ }
  }

  const mint = b.mint?.();
  return {
    hex: cborHex,
    hash,
    sizeBytes,
    fee: BigInt(String(b.fee().toString())),
    ttl: b.ttl?.() !== undefined ? BigInt(String(b.ttl().toString())) : undefined,
    validityStart: b.validityStartInterval?.() !== undefined ? BigInt(String(b.validityStartInterval().toString())) : undefined,
    inputs: [...b.inputs().values()].map(cslRefToTxRef),
    referenceInputs: b.referenceInputs?.() ? [...b.referenceInputs().values()].map(cslRefToTxRef) : [],
    collateral: b.collateral?.() ? [...b.collateral().values()].map(cslRefToTxRef) : [],
    ...(collateralReturn ? { collateralReturn } : {}),
    ...(b.totalCollateral?.() !== undefined ? { totalCollateral: BigInt(String(b.totalCollateral().toString())) } : {}),
    outputs: b.outputs().map(cslTxOutToTxOutput),
    ...(mint
      ? {
          mint: (() => {
            const m: Record<string, Record<string, bigint>> = {};
            for (const [assetId, qty] of mint) {
              const id = String(assetId);
              (m[id.slice(0, 56)] ??= {})[id.slice(56)] = BigInt(String(qty.toString()));
            }
            return m;
          })(),
        }
      : {}),
    ...(withdrawals ? { withdrawals } : {}),
    hasComplexFields,
    ...(sizeOf(b.requiredSigners?.()) > 0
      ? {
          requiredSigners: [...b.requiredSigners().values()].map((s: any) => {
            try { return String(s.toHex()); } catch { return String(s); }
          }),
        }
      : {}),
    ...(b.scriptDataHash?.() !== undefined ? { scriptDataHash: String(b.scriptDataHash().toString()) } : {}),
    plutusScriptVersions,
    hasNativeScripts: sizeOf(ws.nativeScripts?.()) > 0,
    vkeyHashes,
    redeemers,
    ...(typeof t.isValid === "function" ? { isPrototypeValid: Boolean(t.isValid()) } : {}),
  };
}

/** Prototype path first; CSL fallback when Byron-era addresses break it. */
export function decodeTx(cborHex: string): DecodedTx {
  try {
    return decodeViaPrototype(cborHex);
  } catch (protoErr) {
    try {
      return decodeViaCsl(cborHex);
    } catch {
      throw protoErr; // genuinely undecodable — keep the original error
    }
  }
}

/**
 * Ledger-exact serialized size (bytes) of each transaction output.
 * The Mesh TransactionOutput wrapper's toCbor() is the exact TxOut encoding;
 * toCore() returns a plain object without serialization methods (verified live).
 * Correctness is pinned by the fixture test: min-ADA must hold for every output
 * of a confirmed on-chain transaction.
 */
export function outputSizes(cborHex: string): bigint[] {
  try {
    const proto = transactionPrototypeFromHex(cborHex) as unknown as Proto;
    return (proto.body?.outputs ?? []).map((o) => {
      const csl = (transactionOutputPrototypeToCardano as any)(o);
      return BigInt(csl.toCbor().length / 2);
    });
  } catch {
    // Byron-era addresses break the prototype conversion (see decodeViaCsl);
    // CSL TxOut.toCbor() gives the same ledger-exact size.
    const t: any = (Transaction as any).fromCbor(cborHex);
    return t.body().outputs().map((o: any) => BigInt(o.toCbor().length / 2));
  }
}

/**
 * Recompute the script_data_hash the way the ledger does (mirrors Mesh 2.x internals,
 * verified byte-identical against the fixture). Returns undefined when it cannot be
 * verified (missing cost model for a used language, or reference-script-only case).
 */
export function recomputeScriptDataHash(cborHex: string, params: ProtocolParams): string | undefined {
  try {
    const t = (Transaction as any).fromCbor(cborHex);
    const b = t.body();
    const ws = t.witnessSet();
    const size = (s: any): number =>
      s == null ? 0 : typeof s.size === "function" ? s.size() : Array.isArray(s) ? s.length : 1;
    const langs: number[] = [];
    if (size(ws.plutusV1Scripts?.()) > 0) langs.push(1);
    if (size(ws.plutusV2Scripts?.()) > 0) langs.push(2);
    if (size(ws.plutusV3Scripts?.()) > 0) langs.push(3);
    const redeemerCount = size(ws.redeemers?.());
    if (langs.length === 0 && redeemerCount > 0) return undefined; // reference scripts: language unknown here
    const cms = new (Costmdls as any)();
    for (const v of langs) {
      const models = v === 1 ? params.costModels.plutusV1 : v === 2 ? params.costModels.plutusV2 : params.costModels.plutusV3;
      if (!models) return undefined;
      cms.insert(
        v === 1
          ? (CostModel as any).newPlutusV1(models)
          : v === 2
            ? (CostModel as any).newPlutusV2(models)
            : (CostModel as any).newPlutusV3(models),
      );
    }
    const redeemersSet = ws.redeemers?.() ?? (Redeemers as any).fromCore([]);
    const datums = ws.plutusData?.();
    const datumSet = datums && typeof datums.size === "function" && datums.size() > 0 ? datums : undefined;
    const h = hashScriptData(cms as any, redeemersSet as any, datumSet as any);
    return h ? String(h) : undefined;
  } catch {
    return undefined;
  }
}