/** Unit tests: phase-1 rules on synthetic models — every finding fires exactly when
 *  it should, with exact shortfalls. Pure/offline (SPEC §5.3). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runPhase1, type RuleState } from "../src/rules.js";
import type { DecodedTx, ProtocolParams } from "../src/types.js";

const A = "a".repeat(64);
const B = "b".repeat(64);

const params: ProtocolParams = {
  minFeeA: 44n,
  minFeeB: 155381n,
  maxTxSize: 16384,
  minUtxoConstant: 0n,
  minUtxoCoefficient: 4310n,
  collateralPercentage: 150,
  maxCollateralInputs: 3,
  maxExUnitsPerTx: { mem: 16500000n, cpu: 10000000000n },
  refScriptFee: { base: 15, range: 25600, multiplier: 1.2 },
  costModels: {},
};
// requiredFee at size 400 = 155381 + 44*400 = 172981; fee 200000 passes.
// min-ada for a 100-byte output = (160+100)*4310 = 1120600; output 2000000 passes.

function baseTx(over: Partial<DecodedTx> = {}): DecodedTx {
  return {
    hex: "",
    hash: "h",
    sizeBytes: 400,
    fee: 200000n,
    inputs: [{ txId: A, index: 0, ref: `${A}#0` }],
    referenceInputs: [],
    collateral: [],
    outputs: [{ address: "addr1x", amount: { coin: 2000000n } }],
    hasComplexFields: false,
    plutusScriptVersions: [],
    hasNativeScripts: false,
    vkeyHashes: [],
    redeemers: [],
    ...over,
  };
}

function baseState(over: Partial<RuleState> = {}): RuleState {
  return { tipSlot: 1000n, inputExists: () => true, refValue: () => 2200000n, ...over };
}

const codes = (f: { findings: { code: string }[] }): string[] => f.findings.map((x) => x.code);

test("reference inputs present → surcharge note emitted (base fee check unaffected)", () => {
  const tx = baseTx({ referenceInputs: [{ txId: "c".repeat(64), index: 0, ref: `${"c".repeat(64)}#0` }] });
  const r = runPhase1(tx, baseState(), params, [100n]);
  assert.ok(r.notes.some((n) => /reference-scripts surcharge/i.test(n)));
  assert.equal(r.findings.length, 0);
});

test("happy path: no findings", () => {
  const r = runPhase1(baseTx(), baseState(), params, [100n]);
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.notes, []);
});

test("spent input → BAD_INPUTS_UTXO", () => {
  const r = runPhase1(baseTx(), baseState({ inputExists: () => false }), params, [100n]);
  assert.deepEqual(codes(r), ["BAD_INPUTS_UTXO"]);
  assert.match(r.findings[0].message, /1\/1 input/);
  assert.equal(r.findings[0].nodeCode, "BadInputsUTxO");
  assert.equal(r.findings[0].retryable, false);
});

test("fee 1 lovelace short → FEE_TOO_SMALL with exact shortfall", () => {
  const r = runPhase1(baseTx({ fee: 172980n }), baseState(), params, [100n]);
  const f = r.findings.find((x) => x.code === "FEE_TOO_SMALL");
  assert.ok(f);
  assert.match(f.message, /short by 1 lovelace/);
  assert.equal(f.nodeCode, "FeeTooSmallUTxO");
});

test("node-measured size governs the fee check (Koios tx_size; CBOR length runs +1 byte)", () => {
  // Real example (confirmed mainnet tx 73edcdf0…, 2026-12-20 scan): fee equals the
  // exact minimum on the node-measured size; the CBOR length (+1 byte) would
  // false-positive. 155381 + 44×575 = 180681 = fee.
  const tx = baseTx({ sizeBytes: 576, fee: 180681n });
  const state = baseState({ refValue: () => 2180681n }); // outputs 2000000 + fee → balance-consistent
  const withNode = runPhase1(tx, state, params, [100n], undefined, 575);
  assert.equal(withNode.findings.find((f) => f.code === "FEE_TOO_SMALL"), undefined);
  const without = runPhase1(tx, state, params, [100n]);
  const f = without.findings.find((x) => x.code === "FEE_TOO_SMALL");
  assert.ok(f);
  assert.match(f.message, /short by 44 lovelace/);
});

test("output below min-ADA → OUTPUT_TOO_SMALL with exact shortfall (balance kept valid)", () => {
  const tx = baseTx({ outputs: [{ address: "addr1x", amount: { coin: 1000000n } }] });
  const r = runPhase1(tx, baseState({ refValue: () => 1200000n }), params, [100n]);
  const f = r.findings.find((x) => x.code === "OUTPUT_TOO_SMALL");
  assert.ok(f);
  assert.match(f.message, /short by 120600/); // 1120600 - 1000000
});

test("inputs exceed outputs+fee → VALUE_NOT_CONSERVED with delta", () => {
  const r = runPhase1(baseTx(), baseState({ refValue: () => 2300000n }), params, [100n]);
  const f = r.findings.find((x) => x.code === "VALUE_NOT_CONSERVED");
  assert.ok(f);
  assert.match(f.message, /exceed outputs\+fee by 100000 lovelace/);
  assert.equal(f.nodeCode, "ValueNotConservedUTxO");
});

test("expired TTL → OUTSIDE_VALIDITY_INTERVAL", () => {
  const r = runPhase1(baseTx({ ttl: 500n }), baseState(), params, [100n]);
  const f = r.findings.find((x) => x.code === "OUTSIDE_VALIDITY_INTERVAL");
  assert.ok(f);
  assert.match(f.message, /500 slot\(s\) behind the tip/);
  assert.equal(f.nodeCode, "OutsideValidityIntervalUTxO");
});

test("TTL boundary: ttl == tip fires (window closed); ttl == tip+1 does not", () => {
  const at = runPhase1(baseTx({ ttl: 1000n }), baseState({ tipSlot: 1000n }), params, [100n]);
  assert.ok(at.findings.some((f) => f.code === "OUTSIDE_VALIDITY_INTERVAL"));
  const after = runPhase1(baseTx({ ttl: 1001n }), baseState({ tipSlot: 1000n }), params, [100n]);
  assert.equal(after.findings.some((f) => f.code === "OUTSIDE_VALIDITY_INTERVAL"), false);
});

test("validity start in the future → OUTSIDE_VALIDITY_INTERVAL", () => {
  const r = runPhase1(baseTx({ validityStart: 1500n }), baseState(), params, [100n]);
  assert.ok(r.findings.some((x) => x.code === "OUTSIDE_VALIDITY_INTERVAL" && /after the tip/.test(x.message)));
});

test("script tx without collateral → NO_COLLATERAL_INPUTS", () => {
  const tx = baseTx({ plutusScriptVersions: [3] });
  const r = runPhase1(tx, baseState(), params, [100n]);
  const f = r.findings.find((x) => x.code === "NO_COLLATERAL_INPUTS");
  assert.ok(f);
  assert.equal(f.nodeCode, "NoCollateralInputs");
});

test("collateral below 150% of fee → INSUFFICIENT_COLLATERAL", () => {
  const tx = baseTx({
    plutusScriptVersions: [3],
    collateral: [{ txId: B, index: 0, ref: `${B}#0` }],
  });
  const state = baseState({ refValue: (ref) => (ref === `${B}#0` ? 100000n : 2200000n) });
  const r = runPhase1(tx, state, params, [100n]);
  const f = r.findings.find((x) => x.code === "INSUFFICIENT_COLLATERAL");
  assert.ok(f);
  assert.match(f.message, /requires ≥ 300000/); // ceil(200000*150/100)
  assert.equal(f.nodeCode, "InsufficientCollateral");
});

test("total_collateral = Σcollateral − collateral return (verified fixture relation)", () => {
  const coll = { txId: B, index: 0, ref: `${B}#0` };
  const mk = (total: bigint, withReturn: boolean) =>
    baseTx({
      plutusScriptVersions: [3],
      collateral: [coll],
      totalCollateral: total,
      ...(withReturn ? { collateralReturn: { address: "addr1r", amount: { coin: 5221700n } } } : {}),
    });
  const state = baseState({ refValue: (ref) => (ref === coll.ref ? 5698273n : 2200000n) });
  // 5698273 − 5221700 = 476573 → consistent, no finding
  const ok = runPhase1(mk(476573n, true), state, params, [100n]);
  assert.equal(ok.findings.some((f) => f.code === "TOTAL_COLLATERAL_MISMATCH"), false);
  // inconsistent → finding spelling out the expected value
  const r = runPhase1(mk(999n, true), state, params, [100n]);
  const f = r.findings.find((x) => x.code === "TOTAL_COLLATERAL_MISMATCH");
  assert.ok(f);
  assert.match(f.message, /expected 476573/);
});

test("missing required signer → MISSING_REQUIRED_SIGNERS", () => {
  const tx = baseTx({ requiredSigners: ["f".repeat(56)], vkeyHashes: ["e".repeat(56)] });
  const r = runPhase1(tx, baseState(), params, [100n]);
  const f = r.findings.find((x) => x.code === "MISSING_REQUIRED_SIGNERS");
  assert.ok(f);
  assert.match(f.message, /1 required signer/);
});

test("script-data-hash mismatch → SCRIPT_DATA_HASH_MISMATCH (node: PPViewHashesDontMatch)", () => {
  const tx = baseTx({ scriptDataHash: "d".repeat(64), plutusScriptVersions: [3] });
  const r = runPhase1(tx, baseState(), params, [100n], () => "e".repeat(64));
  const f = r.findings.find((x) => x.code === "SCRIPT_DATA_HASH_MISMATCH");
  assert.ok(f);
  assert.equal(f.nodeCode, "PPViewHashesDontMatch");
});

test("unverifiable script-data-hash → note, not a mismatch finding", () => {
  const tx = baseTx({ scriptDataHash: "d".repeat(64), plutusScriptVersions: [3] });
  const r = runPhase1(tx, baseState(), params, [100n], () => undefined);
  // script tx without collateral will (correctly) report NO_COLLATERAL_INPUTS — what
  // matters here is that an unverifiable hash produces a NOTE, never a mismatch finding
  assert.equal(r.findings.some((f) => f.code === "SCRIPT_DATA_HASH_MISMATCH"), false);
  assert.ok(r.notes.some((n) => /not verified/.test(n)));
});

test("complex fields → balance check skipped with note", () => {
  const tx = baseTx({ hasComplexFields: true });
  const r = runPhase1(tx, baseState({ refValue: () => 999999999n }), params, [100n]);
  assert.equal(r.findings.find((x) => x.code === "VALUE_NOT_CONSERVED"), undefined);
  assert.ok(r.notes.some((n) => /balance check skipped/.test(n)));
});

test("duplicate inputs → DUPLICATE_INPUTS (balance kept valid via per-ref values)", () => {
  const tx = baseTx({
    inputs: [
      { txId: A, index: 0, ref: `${A}#0` },
      { txId: A, index: 0, ref: `${A}#0` },
    ],
  });
  const r = runPhase1(tx, baseState({ refValue: () => 1100000n }), params, [100n]);
  assert.ok(codes(r).includes("DUPLICATE_INPUTS"));
  assert.equal(r.findings.find((x) => x.code === "VALUE_NOT_CONSERVED"), undefined);
});

// Regression guard: the ledger does NOT enforce input ordering (sorting is a
// client-side convention). A former INPUT_ORDER rule flagged 8 of 120 confirmed
// live mainnet txs — every one a false positive; removed 2026-12-20 after live
// fuzzing caught it via the smoke suite's false-positive whitelist.
test("unsorted inputs are NOT a finding (ledger does not enforce order)", () => {
  const tx = baseTx({
    inputs: [
      { txId: B, index: 0, ref: `${B}#0` },
      { txId: A, index: 0, ref: `${A}#0` },
    ],
  });
  const r = runPhase1(tx, baseState({ refValue: () => 1100000n }), params, [100n]);
  assert.equal(r.findings.find((f) => f.code === "INPUT_ORDER"), undefined);
  assert.equal(r.findings.length, 0);
});

test("oversized tx → TX_TOO_LARGE (fee kept sufficient)", () => {
  const tx = baseTx({ sizeBytes: 20000, fee: 1100000n });
  const r = runPhase1(tx, baseState({ refValue: () => 3100000n }), params, [100n]);
  const f = r.findings.find((x) => x.code === "TX_TOO_LARGE");
  assert.ok(f);
  assert.match(f.message, /20000 bytes/);
  assert.equal(r.findings.find((x) => x.code === "FEE_TOO_SMALL"), undefined);
});

test("output-size/count mismatch → note, no min-ADA findings", () => {
  const r = runPhase1(baseTx(), baseState(), params, []);
  assert.equal(r.findings.length, 0);
  assert.ok(r.notes.some((n) => /output size list does not match/.test(n)));
});