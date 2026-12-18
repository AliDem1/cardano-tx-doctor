/** Unit tests: decoding + the node-faithful helpers, against the real preprod
 *  script-tx fixture (9dd985d0…) and captured protocol params. Offline (WASM is local). */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { transactionPrototypeFromHex } from "@meshsdk/core-cst";
import { decodeTx, keyHashOfVkey, outputSizes, recomputeScriptDataHash } from "../src/decode.js";
import { minUtxoLovelace } from "../src/minada.js";
import { normalizeParams } from "../src/koios.js";
import type { ProtocolParams } from "../src/types.js";

const fix = (name: string): string =>
  fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").trim();

const hex = fix("tx-preprod-script.hex");
const expectedHash = fix("tx-preprod-script.hash");
const params = normalizeParams(JSON.parse(fix("params-preprod.json")));

test("normalizeParams: captured Ogmios payload normalizes", () => {
  assert.equal(typeof params.minFeeA, "bigint");
  assert.ok(params.minFeeA > 0n);
  assert.ok(params.minFeeB > 0n);
  assert.equal(params.maxTxSize, 16384);
  assert.equal(params.collateralPercentage, 150);
  assert.equal(params.maxCollateralInputs, 3);
  assert.ok(Array.isArray(params.costModels.plutusV3));
  assert.ok((params.costModels.plutusV3 as number[]).length > 10);
  assert.equal(params.maxExUnitsPerTx.mem > 0n, true);
});

test("decodeTx: fixture script tx decodes to the expected model", () => {
  const tx = decodeTx(hex);
  assert.equal(tx.hash, expectedHash);
  assert.equal(tx.sizeBytes, hex.length / 2);
  assert.ok(tx.fee > 0n);
  assert.ok(tx.inputs.length >= 1);
  assert.ok(tx.outputs.length >= 1);
  assert.equal(tx.plutusScriptVersions.join(","), "3");
  assert.equal(tx.hasNativeScripts, false);
  assert.equal(tx.hasComplexFields, false);
  assert.ok(tx.scriptDataHash && /^[0-9a-f]{64}$/.test(tx.scriptDataHash));
  assert.ok(tx.redeemers.length >= 1);
  assert.equal(tx.redeemers[0].tag, "SPEND");
  assert.ok(tx.redeemers[0].mem > 0n);
  // collateral_return decodes as an OUTPUT (shape verified live against this fixture)
  assert.equal(tx.collateralReturn?.amount.coin, 5221700n);
  assert.equal(tx.totalCollateral, 476573n);
  assert.ok(tx.vkeyHashes.length >= 1);
  // a confirmed tx must satisfy its own required signers via the witness set
  assert.ok(tx.requiredSigners && tx.requiredSigners.length >= 1);
  for (const s of tx.requiredSigners) {
    assert.ok(tx.vkeyHashes.includes(s), `required signer ${s} not covered by a vkey witness`);
  }
});

test("keyHashOfVkey: derivation matches the decoded witness hash", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const proto = transactionPrototypeFromHex(hex) as any;
  const vkeyHex = String(proto.witness_set.vkeys[0].vkey);
  assert.ok(keyHashOfVkey(vkeyHex).match(/^[0-9a-f]{56}$/));
  const tx = decodeTx(hex);
  assert.ok(tx.vkeyHashes.includes(keyHashOfVkey(vkeyHex)));
});

test("recomputeScriptDataHash: matches the on-chain value (node-faithful rule)", () => {
  const tx = decodeTx(hex);
  const computed = recomputeScriptDataHash(hex, params);
  assert.equal(computed, tx.scriptDataHash);
});

test("outputSizes: ledger-exact sizes; min-ADA formula holds on a confirmed tx", () => {
  const tx = decodeTx(hex);
  const sizes = outputSizes(hex);
  assert.equal(sizes.length, tx.outputs.length);
  sizes.forEach((s, i) => {
    assert.ok(s > 0n, `output ${i} size`);
    const need = minUtxoLovelace(s, params);
    assert.ok(
      tx.outputs[i].amount.coin >= need,
      `output ${i}: coin ${tx.outputs[i].amount.coin} < min-ada ${need} (size ${s}) — encoder/formula mismatch`,
    );
  });
});

test("decodeTx: garbage bytes throw DecodeError", () => {
  assert.throws(() => decodeTx("de".repeat(64)), /decodable/);
});

test("recomputeScriptDataHash: missing cost model → undefined (honest unverifiable)", () => {
  const p: ProtocolParams = { ...params, costModels: {} };
  assert.equal(recomputeScriptDataHash(hex, p), undefined);
});