/** Unit tests: phase-2 (node-verified) evaluation mapping + status forensics. Offline via fakes. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyEvalError, runPhase2 } from "../src/evaluate.js";
import { runStatus } from "../src/forensics.js";
import type { ProtocolParams, TxInfoRow } from "../src/types.js";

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

const fakeClient = (response: unknown, throws?: Error) => ({
  ogmios: async () => {
    if (throws) throw throws;
    return response as Record<string, unknown>;
  },
});

test("phase2: budgets within limits → pass", async () => {
  const { phase2, result } = await runPhase2(
    fakeClient({ result: [{ validator: "spend:0", budget: { memory: 449005, cpu: 188930329 } }] }),
    "hex",
    params,
  );
  assert.equal(result, "pass");
  assert.equal(phase2.evaluated, true);
  assert.equal(phase2.budgets?.[0].validator, "spend:0");
  assert.equal(phase2.totals?.withinLimits, true);
});

test("phase2: multi-validator totals summed against limits", async () => {
  const { phase2, result } = await runPhase2(
    fakeClient({
      result: [
        { validator: "spend:0", budget: { memory: 10000000, cpu: 1000 } },
        { validator: "mint:1", budget: { memory: 9000000, cpu: 2000 } },
      ],
    }),
    "hex",
    params,
  );
  assert.equal(result, "fail"); // 19M mem > 16.5M limit
  assert.equal(phase2.totals?.mem, "19000000");
  assert.equal(phase2.totals?.withinLimits, false);
  assert.equal(phase2.errors?.[0].kind, "EX_UNITS_EXCEEDED");
});

test("phase2: no scripts → empty budgets, pass", async () => {
  const { phase2, result } = await runPhase2(fakeClient({ result: [] }), "hex", params);
  assert.equal(result, "pass");
  assert.equal(phase2.budgets?.length, 0);
});

test("phase2: ogmios malformed-tx error → STRUCTURAL_CBOR_INVALID", async () => {
  const { phase2, result } = await runPhase2(
    fakeClient({ error: { code: -32602, message: "Invalid transaction; It looks like the given transaction wasn't well-formed." } }),
    "hex",
    params,
  );
  assert.equal(result, "fail");
  assert.equal(phase2.evaluated, false);
  assert.equal(phase2.errors?.[0].kind, "STRUCTURAL_CBOR_INVALID");
});

test("phase2: UnknownInputs error → BAD_INPUTS_UTXO", async () => {
  const { phase2 } = await runPhase2(
    fakeClient({ error: { code: -32602, message: "UnknownInputs: the transaction references inputs not in the UTxO set" } }),
    "hex",
    params,
  );
  assert.equal(phase2.errors?.[0].kind, "BAD_INPUTS_UTXO");
});

test("phase2: transport failure → evaluated false, unknown", async () => {
  const { phase2, result } = await runPhase2(fakeClient(null, new Error("network down")), "hex", params);
  assert.equal(result, "unknown");
  assert.equal(phase2.evaluated, false);
  assert.equal(phase2.errors?.[0].kind, "TRANSPORT_ERROR");
  assert.match(phase2.errors?.[0].message ?? "", /network down/);
});

test("phase2: historical tx + context error → unknown EVALUATION_CONTEXT_UNAVAILABLE", async () => {
  const { phase2, result } = await runPhase2(
    fakeClient({ error: { code: 3010, message: "Some scripts of the transactions terminated with error(s)." } }),
    "hex",
    params,
    { historical: true },
  );
  assert.equal(result, "unknown");
  assert.equal(phase2.historical, true);
  assert.equal(phase2.errors?.[0].kind, "EVALUATION_CONTEXT_UNAVAILABLE");
});

test("phase2: same error on a draft (non-historical) → fail SCRIPT_EVALUATION_FAILED", async () => {
  const { result } = await runPhase2(
    fakeClient({ error: { code: 3010, message: "Some scripts of the transactions terminated with error(s)." } }),
    "hex",
    params,
  );
  assert.equal(result, "fail");
});

test("phase2: historical + malformed CBOR stays STRUCTURAL (fail, not unknown)", async () => {
  const { result, phase2 } = await runPhase2(
    fakeClient({ error: { code: -32602, message: "Invalid transaction; wasn't well-formed." } }),
    "hex",
    params,
    { historical: true },
  );
  assert.equal(result, "fail");
  assert.equal(phase2.errors?.[0].kind, "STRUCTURAL_CBOR_INVALID");
});

test("classifyEvalError patterns", () => {
  assert.equal(classifyEvalError("Invalid transaction; malformed in ALL eras"), "STRUCTURAL_CBOR_INVALID");
  assert.equal(classifyEvalError("UnknownInputs"), "BAD_INPUTS_UTXO");
  assert.equal(classifyEvalError("Script complexity exceeds budget"), "EX_UNITS_EXCEEDED");
  assert.equal(classifyEvalError("Evaluation failure: validator rejected"), "SCRIPT_EVALUATION_FAILED");
});

/* ---- status forensics ---- */

const confirmedRow: TxInfoRow = {
  tx_hash: "h1",
  block_hash: "bh",
  block_height: 5543571,
  epoch_no: 332,
  tx_timestamp: 1797591649,
  tx_size: 720,
  fee: "18728",
};

test("status: confirmed tx → pass with lifecycle", async () => {
  const v = await runStatus(
    {
      txInfo: async () => [confirmedRow],
      txStatus: async () => new Map([["h1", 42]]),
    },
    "h1",
    "preprod",
  );
  assert.equal(v.result, "pass");
  assert.equal(v.lifecycle?.state, "confirmed");
  assert.equal(v.lifecycle?.blockHeight, 5543571);
  assert.equal(v.lifecycle?.confirmations, 42);
  assert.ok(v.lifecycle?.time?.startsWith("2026-"));
  assert.equal(v.tx?.fee, "18728");
});

test("status: not on-chain, no key → fail + guidance", async () => {
  const v = await runStatus({ txInfo: async () => [], txStatus: async () => new Map() }, "h2", "mainnet");
  assert.equal(v.result, "fail");
  assert.equal(v.lifecycle?.state, "not-on-chain");
  assert.equal(v.lifecycle?.mempool, "unknown-no-key");
  assert.ok(v.lifecycle?.notes?.some((n) => /Blockfrost/.test(n)));
  assert.ok(v.lifecycle?.notes?.some((n) => /may already be included/.test(n)));
});

test("status: not on-chain + mempool pending (key) → unknown / retry-wait", async () => {
  const v = await runStatus(
    { txInfo: async () => [], txStatus: async () => new Map(), mempoolPending: async () => true },
    "h3",
    "mainnet",
  );
  assert.equal(v.result, "unknown");
  assert.equal(v.triage, "retry-wait");
  assert.equal(v.lifecycle?.state, "pending-mempool");
});

test("status: not on-chain + mempool gone (key) → fail / rebuild", async () => {
  const v = await runStatus(
    { txInfo: async () => [], txStatus: async () => new Map(), mempoolPending: async () => false },
    "h4",
    "mainnet",
  );
  assert.equal(v.result, "fail");
  assert.equal(v.triage, "rebuild");
  assert.equal(v.lifecycle?.mempool, "gone");
  assert.ok((v.suggestedCommands ?? []).length > 0);
});

test("status: mempool query error (e.g. 401 bad key) → provider-error, never 'gone'", async () => {
  const v = await runStatus(
    {
      txInfo: async () => [],
      txStatus: async () => new Map(),
      mempoolPending: async () => {
        throw new Error("Provider /mempool/h6 -> HTTP 401: unauthorized");
      },
    },
    "h6",
    "mainnet",
  );
  assert.equal(v.result, "fail");
  assert.equal(v.lifecycle?.state, "not-on-chain");
  assert.equal(v.lifecycle?.mempool, "provider-error");
  assert.ok(v.lifecycle?.notes?.some((n) => /UNKNOWN/.test(n)));
  assert.ok(
    !v.lifecycle?.notes?.some((n) => /no longer holds/.test(n)),
    "must not claim 'gone' on a provider error",
  );
});

test("status: txInfo throwing is treated as not-found (defensive)", async () => {
  const v = await runStatus(
    { txInfo: async () => { throw new Error("boom"); }, txStatus: async () => new Map() },
    "h5",
    "mainnet",
  );
  assert.equal(v.result, "fail");
  assert.equal(v.lifecycle?.state, "not-on-chain");
});