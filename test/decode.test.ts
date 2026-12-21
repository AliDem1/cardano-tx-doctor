/** Unit tests: decoding + the node-faithful helpers, against the real preprod
 *  script-tx fixture (9dd985d0…) and captured protocol params. Offline (WASM is local). */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { transactionPrototypeFromHex } from "@meshsdk/core-cst";
import {
  decodeTx,
  keyHashOfVkey,
  outputSizes,
  recomputeScriptDataHash,
  hasUnmodeledBodyFields,
  BALANCE_SAFE_BODY_KEYS,
} from "../src/decode.js";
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

test("decodeTx: Byron-era addresses decode via CSL fallback (regression)", () => {
  // 2026-12-21: confirmed mainnet tx b2bdb4b3… touching legacy Byron
  // addresses. core-cst's prototype conversion throws "Only Shelley
  // addresses will be encoded in bech32" → previously mis-reported as
  // STRUCTURAL_CBOR_INVALID. The CSL fallback must decode it fully.
  const byronHex = fix("tx-mainnet-byron.hex");
  const byronHash = fix("tx-mainnet-byron.hash");
  const tx = decodeTx(byronHex);
  assert.equal(tx.hash, byronHash);
  assert.equal(tx.sizeBytes, byronHex.length / 2);
  assert.equal(tx.fee, 248381n);
  assert.equal(tx.inputs.length, 1);
  assert.equal(tx.inputs[0].txId.slice(0, 8), "465a1657");
  assert.equal(tx.inputs[0].index, 1);
  assert.deepEqual(tx.outputs.map((o) => o.amount.coin), [219091674n, 100135663265n]);
  assert.ok(tx.outputs[0].address.startsWith("DdzFFz"), "legacy base58 address preserved");
  assert.equal(tx.hasComplexFields, false);
});

test("outputSizes: Byron fixture sizes via CSL fallback", () => {
  const byronHex = fix("tx-mainnet-byron.hex");
  assert.deepEqual(outputSizes(byronHex), [84n, 57n]);
});

test("recomputeScriptDataHash: missing cost model → undefined (honest unverifiable)", () => {
  const p: ProtocolParams = { ...params, costModels: {} };
  assert.equal(recomputeScriptDataHash(hex, p), undefined);
});

test("hasUnmodeledBodyFields: whitelist semantics (regression: blacklist missed keys)", () => {
  const modeledOnly = {
    fee: "170000",
    inputs: [{ transaction_id: "aa".repeat(32), index: 0 }],
    outputs: [{ address: "addr_test1...", amount: { coin: "2000000" } }],
    ttl: "1000",
    validity_start_interval: "500",
    collateral: [],
    collateral_return: {},
    total_collateral: "100",
    mint: {},
    withdrawals: {},
    reference_inputs: [],
    required_signers: [],
    script_data_hash: "bb".repeat(32),
  };
  assert.equal(hasUnmodeledBodyFields(modeledOnly), false);
  // balance-affecting fields the OLD blacklist missed (core-cst emits these names):
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, voting_proposals: [{ x: 1 }] }), true);
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, current_treasury_value: "5000000" }), true);
  // classic complex fields:
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, certs: [{ x: 1 }] }), true);
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, voting_procedures: { v: {} } }), true);
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, donation: "1000" }), true);
  // any unknown future-era key ⇒ complex (the whitelist guarantee a blacklist lacks):
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, some_future_field: 1 }), true);
  // balance-irrelevant extras are safe to ignore:
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, auxiliary_data_hash: "cc".repeat(32) }), false);
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, network_id: { type: "MAINNET" } }), false);
  // empty containers never mark a tx complex:
  assert.equal(hasUnmodeledBodyFields({ ...modeledOnly, certs: [], donation: "" }), false);
});

test("decodeTx: the live fixture body contains only balance-safe keys", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const proto = transactionPrototypeFromHex(hex) as any;
  const bodyKeys = Object.keys(proto.body) as string[];
  assert.ok(bodyKeys.length > 0);
  for (const k of bodyKeys) {
    assert.ok(BALANCE_SAFE_BODY_KEYS.has(k), `fixture body key '${k}' outside the balance-safe whitelist`);
  }
});