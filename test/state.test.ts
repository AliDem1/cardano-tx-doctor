/** Unit tests: chain-state resolution (the part that hid the /utxo_info semantics
 *  bug — spent refs returned as "present"). Fake clients, fully offline. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadState, refsInCurrentSet, refKey } from "../src/state.js";
import type { DecodedTx } from "../src/types.js";

const A = "a".repeat(64);
const B = "b".repeat(64);

interface Row {
  tx_hash?: string;
  tx_index?: number;
  value?: string;
  address?: string;
}

const fakeClient = (opts: {
  info?: Row[];
  current?: Row[];
  tipSlot?: bigint;
  failIfAddressUtxosCalled?: boolean;
}) => ({
  utxoInfo: async (_refs: string[]) => opts.info ?? [],
  addressUtxos: async (_addrs: string[]) => {
    if (opts.failIfAddressUtxosCalled) throw new Error("addressUtxos must not be called");
    return opts.current ?? [];
  },
  tip: async () => ({ abs_slot: opts.tipSlot ?? 100n, block_height: 5 }),
});

test("refKey builds hash#index", () => {
  assert.equal(refKey({ tx_hash: A, tx_index: 0 }), `${A}#0`);
});

test("spent refs (returned by utxo_info) are NOT current unless address_utxos lists them", async () => {
  const spent: Row = { tx_hash: A, tx_index: 0, address: "addr1x", value: "100" };
  const fresh: Row = { tx_hash: B, tx_index: 1, address: "addr1y", value: "200" };
  // Koios semantics (verified live): utxo_info returns info for ANY valid ref,
  // including spent ones — membership must come from address_utxos.
  const { current, infoByRef } = await refsInCurrentSet(
    [`${A}#0`, `${B}#1`],
    fakeClient({ info: [spent, fresh], current: [fresh] }) as never,
  );
  assert.equal(current.has(`${A}#0`), false, "spent ref must not be in the current set");
  assert.equal(current.has(`${B}#1`), true, "fresh ref must be in the current set");
  assert.equal(infoByRef.size, 2, "historical info kept for both refs");
});

test("empty refs → empty result without any calls", async () => {
  const { current, infoByRef } = await refsInCurrentSet([], fakeClient({ failIfAddressUtxosCalled: true }) as never);
  assert.equal(current.size, 0);
  assert.equal(infoByRef.size, 0);
});

test("no address info → current set stays empty (no address_utxos call)", async () => {
  const { current } = await refsInCurrentSet([`${A}#0`], fakeClient({ info: [], failIfAddressUtxosCalled: true }) as never);
  assert.equal(current.size, 0);
});

test("loadState: tip slot + membership + historical values wiring", async () => {
  const tx: DecodedTx = {
    hex: "", hash: "h", sizeBytes: 400, fee: 200000n,
    inputs: [{ txId: A, index: 0, ref: `${A}#0` }],
    referenceInputs: [],
    collateral: [{ txId: B, index: 1, ref: `${B}#1` }],
    outputs: [], hasComplexFields: false,
    plutusScriptVersions: [], hasNativeScripts: false,
    vkeyHashes: [], redeemers: [],
  };
  const state = await loadState(tx, fakeClient({
    info: [
      { tx_hash: A, tx_index: 0, address: "addr1x", value: "100" },
      { tx_hash: B, tx_index: 1, address: "addr1y", value: "200" },
    ],
    current: [], // both spent
    tipSlot: 42n,
  }) as never);
  assert.equal(state.tipSlot, 42n);
  assert.equal(state.inputExists(`${A}#0`), false);
  assert.equal(state.inputExists(`${B}#1`), false);
  assert.equal(state.refValue?.(`${A}#0`), 100n);
  assert.equal(state.refValue?.(`${B}#1`), 200n);
  assert.equal(state.refValue?.(`${A}#9`), undefined);
});