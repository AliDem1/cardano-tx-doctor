/**
 * Min-ADA (min-UTxO) — Babbage/Conway rule.
 *
 *   minUTxO(output) = minUtxoDepositConstant + (160 + serializedOutputBytes) × minUtxoDepositCoefficient
 *
 * Sources (verified 2026-12-18):
 * - CIP-55: "(160 + |serialized_output|) * coinsPerUTxOByte"; the 160-byte constant
 *   overhead covers the transaction input + the UTxO-map entry (20 words × 8 bytes).
 * - CPS-0037 (2026): the ledger checks coin(o) ≥ minUTxO(o) on the FINAL serialized
 *   output (the ada itself is part of the encoding — we encode the real output, so a
 *   single pass is exact).
 * - Worked example (cardano.org/fees-and-transactions): a ~67-byte ADA-only output →
 *   (160 + 67) × 4310 = 978,370 lovelace. Pinned as a unit-test vector.
 * - Mainnet constants via Ogmios (keyless, probed): minUtxoDepositConstant = 0,
 *   minUtxoDepositCoefficient = 4310.
 */
import type { ProtocolParams } from "./types.js";

/** Ledger per-output overhead constant (CIP-55): input ref + UTxO-map entry. */
export const UTXO_ENTRY_OVERHEAD_BYTES = 160n;

export function minUtxoLovelace(outputSizeBytes: bigint, p: ProtocolParams): bigint {
  return p.minUtxoConstant + (UTXO_ENTRY_OVERHEAD_BYTES + outputSizeBytes) * p.minUtxoCoefficient;
}