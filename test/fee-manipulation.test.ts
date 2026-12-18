/**
 * Regression: crafted fee manipulations must fire exactly the expected rules with
 * hand-verifiable numbers. Mirrors the live real-world verification (13/13 checks,
 * 2026-12-18: fee=req−1 produced FEE_TOO_SMALL "short by 1" + VALUE_NOT_CONSERVED
 * delta 39531) as offline unit tests.
 *
 * Mesh wrapper quirk (verified live): `body()` returns a COPY — `setBody()` is
 * required for mutations to persist into `toCbor()`.
 *
 * Ledger truth encoded here: the fee is part of value conservation — lowering it
 * without touching outputs necessarily breaks conservation by exactly the lowering.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as cst from "@meshsdk/core-cst";
import { decodeTx } from "../src/decode.js";
import { runPhase1, type RuleState } from "../src/rules.js";
import { normalizeParams } from "../src/koios.js";
import type { DecodedTx } from "../src/types.js";

const fix = (n: string): string =>
  fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8").trim();

const hex = fix("tx-preprod-script.hex");
const params = normalizeParams(JSON.parse(fix("params-preprod.json")));

// Fixture-pinned historical values (live tx_utxos, 2026-12-18):
const INPUT_A = "d3912d1363e3eba4c7e4859c8c2743870fe9b215475b4acee498d093c18dc13e#0";
const INPUT_B = "d3912d1363e3eba4c7e4859c8c2743870fe9b215475b4acee498d093c18dc13e#1";
const COLL_REF = "7fdac3aa85de7aadba8e9973250ea7bccd2dc29ad0adfa60399632bcf4253c4d#1";
const INPUT_VALUES: Record<string, bigint> = { [INPUT_A]: 4000000n, [INPUT_B]: 993746127n };
const COLL_VALUE = 5698273n; // historical collateral value (total check: 5698273 − 5221700 = 476573 ✓)
// tip inside the fixture's validity window (141908883 ≤ slot < 141908998) so the
// validity rule stays quiet; membership forced true so only fee/balance speak.
const QUIET_TIP = 141908900n;

const orig = decodeTx(hex);
const REQUIRED = params.minFeeB + params.minFeeA * BigInt(orig.sizeBytes); // 278185
const OUT_SUM = orig.outputs.reduce((a, o) => a + o.amount.coin, 0n); // 997428412
assert.equal(OUT_SUM + orig.fee, 997746127n); // conservation sanity on the fixture itself

function stateFor(): RuleState {
  return {
    tipSlot: QUIET_TIP,
    inputExists: () => true,
    refValue: (ref) => (ref === COLL_REF ? COLL_VALUE : INPUT_VALUES[ref]),
  };
}

function craftFee(newFee: bigint): DecodedTx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const t: any = cst.Transaction.fromCbor(hex);
  const b = t.body();
  b.setFee(newFee);
  t.setBody(b); // body() returns a copy — setBody persists the mutation
  return decodeTx(t.toCbor());
}

test("fee = required−1 → FEE_TOO_SMALL (short by 1) + VALUE_NOT_CONSERVED (delta = origFee−newFee)", () => {
  const newFee = REQUIRED - 1n;
  const mod = craftFee(newFee);
  assert.equal(mod.fee, newFee);
  const r = runPhase1(mod, stateFor(), params, []);
  const codes = r.findings.map((f) => f.code);
  assert.deepEqual(codes, ["FEE_TOO_SMALL", "VALUE_NOT_CONSERVED"]);
  assert.match(r.findings[0].message, /short by 1 lovelace/);
  assert.match(r.findings[1].message, new RegExp(`exceed outputs\\+fee by ${orig.fee - newFee} lovelace`));
});

test("fee above required → NO FEE_TOO_SMALL; conservation short by the excess", () => {
  const newFee = REQUIRED + 500000n;
  const mod = craftFee(newFee);
  const r = runPhase1(mod, stateFor(), params, []);
  const codes = r.findings.map((f) => f.code);
  assert.equal(codes.includes("FEE_TOO_SMALL"), false, "fee rule must stay quiet when fee is sufficient");
  assert.deepEqual(codes, ["VALUE_NOT_CONSERVED"]);
  assert.match(r.findings[0].message, new RegExp(`fall short of outputs\\+fee by ${newFee - orig.fee} lovelace`));
});

test("positive control: fee+1000 with output−1000 (rebalanced) → zero findings", () => {
  // prototype route: mutate fee AND one output so conservation holds exactly
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p: any = cst.transactionPrototypeFromHex(hex);
  p.body.fee = String(orig.fee + 1000n);
  p.body.outputs[0].amount.coin = String(orig.outputs[0].amount.coin - 1000n);
  const mod = decodeTx((cst.transactionPrototypeToCardano as any)(p).toCbor());
  assert.equal(mod.fee, orig.fee + 1000n);
  const r = runPhase1(mod, stateFor(), params, []);
  assert.deepEqual(r.findings.map((f) => f.code), [], `unexpected findings: ${JSON.stringify(r.findings.map((f) => f.code))}`);
});