/**
 * Unit tests: Blockfrost-compatible provider client — response-encoding defense
 * (hex-string vs raw-binary CBOR), 404/401/410 handling, shutdown-aware hints.
 * fetch is stubbed; no network, no key.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BlockfrostClient, LEGACY_BLOCKFROST_BASES } from "../src/blockfrost.js";

const withFetch = async (resp: Response, fn: () => Promise<void>): Promise<void> => {
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => resp) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = orig;
  }
};

test("txCbor: hex-text response passes through (lowercased)", async () => {
  const c = new BlockfrostClient("preprod", "k");
  await withFetch(new Response("84A40080", { status: 200 }), async () => {
    assert.equal(await c.txCbor("h"), "84a40080");
  });
});

test("txCbor: raw binary CBOR response is hex-encoded, not corrupted", async () => {
  const c = new BlockfrostClient("preprod", "k");
  // Bytes > 0x7F are the corruption case: lossy UTF-8 decoding would destroy them.
  const bin = new Uint8Array([0x84, 0xa4, 0x00, 0xf5, 0xff, 0x1a, 0x00, 0x01, 0x02, 0x03]).buffer;
  await withFetch(new Response(bin, { status: 200 }), async () => {
    assert.equal(await c.txCbor("h"), "84a400f5ff1a00010203");
  });
});

test("txCbor: 404 -> null (provider has no record)", async () => {
  const c = new BlockfrostClient("preprod", "k");
  await withFetch(new Response("", { status: 404 }), async () => {
    assert.equal(await c.txCbor("h"), null);
  });
});

test("txCbor: 401 -> throws with Demeter migration hint", async () => {
  const c = new BlockfrostClient("preprod", "bad");
  await withFetch(new Response("", { status: 401 }), async () => {
    await assert.rejects(() => c.txCbor("h"), /key rejected.*Demeter/);
  });
});

test("txCbor: 410 -> throws naming the closure date (shutdown-aware)", async () => {
  const c = new BlockfrostClient("preview", "k", LEGACY_BLOCKFROST_BASES.preview);
  await withFetch(new Response("", { status: 410 }), async () => {
    await assert.rejects(() => c.txCbor("h"), /preview closed on 2026-12-15/);
  });
});

test("mempoolPending: 200 -> true, 404 -> false, 401 -> throws", async () => {
  const c = new BlockfrostClient("preprod", "k");
  await withFetch(new Response("", { status: 200 }), async () => {
    assert.equal(await c.mempoolPending("h"), true);
  });
  await withFetch(new Response("", { status: 404 }), async () => {
    assert.equal(await c.mempoolPending("h"), false);
  });
  await withFetch(new Response("", { status: 401 }), async () => {
    await assert.rejects(() => c.mempoolPending("h"), /key rejected/);
  });
});