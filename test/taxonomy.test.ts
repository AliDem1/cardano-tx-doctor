/** Unit tests: min-ADA formula + taxonomy integrity. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { UTXO_ENTRY_OVERHEAD_BYTES, minUtxoLovelace } from "../src/minada.js";
import { TAXONOMY, finding, tax } from "../src/taxonomy.js";
import type { ProtocolParams, Triage } from "../src/types.js";

const params: ProtocolParams = {
  minFeeA: 44n,
  minFeeB: 155381n,
  maxTxSize: 16384,
  minUtxoConstant: 0n,
  minUtxoCoefficient: 4310n,
  collateralPercentage: 150,
  maxCollateralInputs: 3,
  maxExUnitsPerTx: { mem: 16500000n, cpu: 10000000000n },
  costModels: {},
};

test("worked example from cardano.org: 67-byte ADA-only output → 978,370 lovelace", () => {
  assert.equal(UTXO_ENTRY_OVERHEAD_BYTES, 160n);
  assert.equal(minUtxoLovelace(67n, params), 978370n); // (160+67)×4310
});

test("deposit constant is added", () => {
  const p = { ...params, minUtxoConstant: 1000n };
  assert.equal(minUtxoLovelace(67n, p), 979370n);
});

const VALID_TRIAGE: Triage[] = ["retry", "retry-wait", "rebuild", "fix-build", "fix-script", "none"];

test("taxonomy: every code rules.ts can emit exists and is well-formed", () => {
  const usedCodes = [
    "BAD_INPUTS_UTXO", "VALUE_NOT_CONSERVED", "FEE_TOO_SMALL", "OUTPUT_TOO_SMALL",
    "OUTSIDE_VALIDITY_INTERVAL", "NO_COLLATERAL_INPUTS", "INSUFFICIENT_COLLATERAL",
    "TOTAL_COLLATERAL_MISMATCH", "COLLATERAL_INPUT_LIMIT", "MISSING_REQUIRED_SIGNERS",
    "SCRIPT_DATA_HASH_MISMATCH", "TX_TOO_LARGE", "DUPLICATE_INPUTS", "INPUT_ORDER",
    "EX_UNITS_EXCEEDED", "SCRIPT_EVALUATION_FAILED", "STRUCTURAL_CBOR_INVALID",
  ];
  for (const code of usedCodes) {
    const t = tax(code);
    assert.ok(VALID_TRIAGE.includes(t.triage), `${code} triage`);
    assert.equal(typeof t.retryable, "boolean", `${code} retryable`);
    assert.ok(t.hint.length > 20, `${code} hint`);
    assert.ok(t.nodeCode === null || /^[A-Z][A-Za-z]+$/.test(t.nodeCode), `${code} nodeCode shape`);
  }
  // portal-verified codes must carry their node names
  assert.equal(TAXONOMY.BAD_INPUTS_UTXO.nodeCode, "BadInputsUTxO");
  assert.equal(TAXONOMY.FEE_TOO_SMALL.nodeCode, "FeeTooSmallUTxO");
  assert.equal(TAXONOMY.VALUE_NOT_CONSERVED.nodeCode, "ValueNotConservedUTxO");
  assert.equal(TAXONOMY.OUTSIDE_VALIDITY_INTERVAL.nodeCode, "OutsideValidityIntervalUTxO");
  assert.equal(TAXONOMY.SCRIPT_DATA_HASH_MISMATCH.nodeCode, "PPViewHashesDontMatch");
});

test("finding(): builds from taxonomy; unknown code throws", () => {
  const f = finding("FEE_TOO_SMALL", "test message", "fee");
  assert.equal(f.code, "FEE_TOO_SMALL");
  assert.equal(f.nodeCode, "FeeTooSmallUTxO");
  assert.equal(f.message, "test message");
  assert.equal(f.fieldPath, "fee");
  assert.throws(() => finding("NOPE", "x"), /unknown finding code/);
});

test("retryable semantics: only genuinely transient situations are retryable", () => {
  for (const [code, t] of Object.entries(TAXONOMY)) {
    // MVP: no phase-1 code is retry-unchanged (portal table); retries are handled
    // by status triage (retry / retry-wait). Guard the invariant.
    assert.equal(t.retryable, false, `${code} should not be retryable-unchanged`);
  }
});