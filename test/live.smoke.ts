/**
 * Live smoke suite — end-to-end CLI checks against public Koios (keyless, read-only).
 * Complements the offline unit tests (which pin the rules with fixtures).
 *
 * Run: npm run smoke
 *
 * Expectations are derived from ledger semantics, not guesses:
 *  - the fixture tx (9dd985d0…, preprod) is confirmed and OLD → its inputs are spent
 *    and its TTL has passed → BAD_INPUTS_UTXO + OUTSIDE_VALIDITY_INTERVAL must fire,
 *    while the script-data-hash rule must verify clean (recompute matches on-chain).
 *  - a confirmed hash → status pass / exit 0; an unknown hash → not-on-chain / exit 1.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeTx } from "../src/decode.js";
import { KoiosClient } from "../src/koios.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const fix = (name: string): string =>
  fs.readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8").trim();

const scriptHash = fix("tx-preprod-script.hash");
const scriptFile = fileURLToPath(new URL("./fixtures/tx-preprod-script.hex", import.meta.url));
const scriptHex = fix("tx-preprod-script.hex");
const zeros = "0".repeat(64);

let failures = 0;
const results: string[] = [];

function check(name: string, cond: boolean, detail = ""): void {
  results.push(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
}

interface RunResult {
  code: number;
  out: string; // stdout only (verdict JSON lives here, even on non-zero exit)
  err: string;
}
function runOnce(args: string[]): RunResult {
  try {
    const out = execFileSync("npx", ["tsx", "src/cli.ts", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, out, err: "" };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string; message?: string };
    return { code: err.status ?? 1, out: err.stdout ?? "", err: `${err.stderr ?? ""}${err.message ?? ""}` };
  }
}

// Transient infrastructure failures (public-tier throttling, socket resets, timeouts)
// get ONE retry after a short pause. VERDICT results (fail/unknown with real content)
// and genuine tool errors are never retried — a red check must mean a real signal.
// (Motivation: observed once in a 5-run battery on 2026-12-20 — 1 transient Koios
// failure among 145 checks; every other run green.)
const TRANSIENT_INFRA =
  /HTTP 429|HTTP 5\d\d|fetch failed|socket|ECONNRESET|ETIMEDOUT|EAI_AGAIN|aborted|timed out/i;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function run(args: string[]): RunResult {
  const first = runOnce(args);
  const v = verdictOf(first.out);
  const isTransient =
    (v?.status === "error" && TRANSIENT_INFRA.test(String(v.error ?? ""))) ||
    (v === null && first.code !== 0 && TRANSIENT_INFRA.test(first.err));
  if (!isTransient) return first;
  sleepSync(3000);
  return runOnce(args);
}

// The suite's own data-gathering Koios calls (discovery) get the same transient-infra
// courtesy as run(): ONE retry on transport/5xx-style failures, never on a real
// signal. A persistent infra outage then surfaces as a clean red check carrying the
// error, instead of an unhandled rejection that discards every check result already
// collected (observed 2026-12-20: Koios /tx_cbor 503 outage killed the suite before
// the summary printed).
async function withInfraRetry<T>(fn: () => Promise<T>, what: string): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (!TRANSIENT_INFRA.test(m)) throw e;
    await sleep(3000);
    try {
      return await fn();
    } catch (e2) {
      const m2 = e2 instanceof Error ? e2.message : String(e2);
      throw new Error(`${what} unavailable: ${m2.slice(0, 160)}`);
    }
  }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function verdictOf(out: string): any {
  const start = out.indexOf("{");
  if (start < 0) return null;
  try {
    return JSON.parse(out.slice(start));
  } catch {
    return null;
  }
}

console.log(`live smoke — fixture tx ${scriptHash.slice(0, 12)}… (preprod)\n`);

// 1. status: confirmed fixture tx → exit 0, pass, lifecycle confirmed
{
  const r = run(["status", scriptHash, "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check(
    "status confirmed → exit 0 / pass / lifecycle confirmed",
    r.code === 0 && v?.result === "pass" && v?.lifecycle?.state === "confirmed",
    `code=${r.code} result=${v?.result} state=${v?.lifecycle?.state}`,
  );
  check("status confirmed → block height + confirmations present", Number(v?.lifecycle?.blockHeight) > 0 && v?.lifecycle?.confirmations !== undefined);
}

// 2. status: unknown hash → exit 1, not-on-chain, mempool unknown-no-key
{
  const r = run(["status", zeros, "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check(
    "status unknown hash → exit 1 / not-on-chain",
    r.code === 1 && v?.lifecycle?.state === "not-on-chain" && v?.lifecycle?.mempool === "unknown-no-key",
    `code=${r.code} state=${v?.lifecycle?.state}`,
  );
}

// 2b. provider error path: invalid key → honest provider-error, never "gone"
{
  const r = run(["status", zeros, "--network", "preprod", "--blockfrost", "invalid-key-smoke", "--json"]);
  const v = verdictOf(r.out);
  check(
    "status bad provider key → exit 1 / mempool provider-error (not 'gone')",
    r.code === 1 && v?.lifecycle?.state === "not-on-chain" && v?.lifecycle?.mempool === "provider-error",
    `code=${r.code} mempool=${v?.lifecycle?.mempool}`,
  );
}

// 3. explain (by hash): old script tx → spent inputs + expired TTL; sdh verifies clean
{
  const r = run(["explain", scriptHash, "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  const codes: string[] = (v?.phase1?.findings ?? []).map((f: { code: string }) => f.code);
  check(
    "explain old script tx → BAD_INPUTS_UTXO + OUTSIDE_VALIDITY_INTERVAL",
    codes.includes("BAD_INPUTS_UTXO") && codes.includes("OUTSIDE_VALIDITY_INTERVAL"),
    `codes=${codes.join(",")}`,
  );
  check(
    "explain old script tx → script-data-hash verified (no mismatch finding)",
    !codes.includes("SCRIPT_DATA_HASH_MISMATCH"),
    `codes=${codes.join(",")}`,
  );
  check("explain → on-chain note (lifecycle confirmed)", v?.lifecycle?.state === "confirmed");
  check("explain → exit 1 (findings present)", r.code === 1, `code=${r.code}`);
  check(
    "explain → BAD_INPUTS hint mentions 'already be included' guidance",
    (v?.phase1?.findings ?? []).some((f: { code: string; hint: string }) => f.code === "BAD_INPUTS_UTXO" && /already be included/i.test(f.hint)),
  );
}

// 4. explain via CBOR file path (same tx, file input route)
{
  const r = run(["explain", scriptFile, "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check(
    "explain via file → same tx hash + findings",
    v?.tx?.hash === scriptHash && (v?.phase1?.findings?.length ?? 0) >= 2,
    `hash=${v?.tx?.hash?.slice(0, 12)} findings=${v?.phase1?.findings?.length}`,
  );
}

// 5. evaluate: historical fixture tx → honest unknown verdict (SPEC §7.6 limitation)
{
  const r = run(["evaluate", scriptHash, "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check(
    "evaluate historical tx → exit 1 / unknown / EVALUATION_CONTEXT_UNAVAILABLE",
    r.code === 1 && v?.result === "unknown" && v?.phase2?.historical === true && v?.phase2?.errors?.[0]?.kind === "EVALUATION_CONTEXT_UNAVAILABLE",
    `code=${r.code} result=${v?.result} historical=${v?.phase2?.historical} kind=${v?.phase2?.errors?.[0]?.kind}`,
  );
  check(
    "evaluate historical → guidance points at devnet",
    (v?.suggestedCommands ?? []).some((s: string) => /devnet/.test(s)),
  );
}

// 6. evaluate: garbage CBOR → structural fail, exit 1
{
  const r = run(["evaluate", "de".repeat(64), "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check(
    "evaluate garbage → exit 1 / STRUCTURAL_CBOR_INVALID",
    r.code === 1 && v?.phase2?.errors?.[0]?.kind === "STRUCTURAL_CBOR_INVALID",
    `code=${r.code} kind=${v?.phase2?.errors?.[0]?.kind}`,
  );
}

// 7. explain garbage → STRUCTURAL finding, exit 1
{
  const r = run(["explain", "de".repeat(64), "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check(
    "explain garbage → STRUCTURAL_CBOR_INVALID exit 1",
    r.code === 1 && (v?.phase1?.findings?.[0]?.code === "STRUCTURAL_CBOR_INVALID"),
    `code=${r.code} code0=${v?.phase1?.findings?.[0]?.code}`,
  );
}

// 8. invalid hash argument → tool error, exit 2
{
  const r = run(["status", "xyz", "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check("status invalid arg → exit 2 / status error", r.code === 2 && v?.status === "error", `code=${r.code} status=${v?.status}`);
}

// 9. human rendering works (no --json)
{
  const r = run(["status", scriptHash, "--network", "preprod"]);
  check("human status output renders CONFIRMED", r.code === 0 && /CONFIRMED/.test(r.out), `code=${r.code}`);
}

// 10. mainnet live paths (discovered at runtime — read-only, keyless)
{
  const koios = new KoiosClient("mainnet");
  let plain: { hash: string; hex: string } | null = null;
  let script: { hash: string; hex: string } | null = null;
  let discoveryError: string | null = null;
  try {
    const blocks = await withInfraRetry(() => koios.blocks(), "koios /blocks");
    outer: for (const b of blocks.slice(0, 20)) {
      if (!b.hash || !b.tx_count) continue;
      const txs = (await withInfraRetry(() => koios.blockTxs(b.hash), "koios /block_txs")) as { tx_hash: string }[];
      const hashes = txs.slice(0, 6).map((t) => t.tx_hash);
      if (hashes.length === 0) continue;
      const cborMap = await withInfraRetry(() => koios.txCbor(hashes), "koios /tx_cbor");
      for (const [h, hex] of cborMap) {
        try {
          const t = decodeTx(hex);
          // "plain" for the evaluate success-path check must mean NO scripts of any kind:
          // no witnessed plutus/native scripts AND no reference inputs (Ogmios evaluates
          // reference-script contexts too — a tx with them can legitimately fail
          // re-evaluation, which is honest `unknown`, not a success-path failure).
          const scriptFree =
            t.plutusScriptVersions.length === 0 && !t.hasNativeScripts && t.referenceInputs.length === 0;
          if (scriptFree && !plain) plain = { hash: h, hex };
          else if (t.plutusScriptVersions.length > 0 && !script) script = { hash: h, hex };
        } catch {
          /* undecodable — skip */
        }
        if (plain && script) break outer;
      }
    }
  } catch (e) {
    discoveryError = e instanceof Error ? e.message : String(e);
  }
  check(
    "mainnet discovery: found txs with CBOR",
    discoveryError === null && (Boolean(plain) || Boolean(script)),
    discoveryError ?? "no decodable txs found in sample",
  );

  if (plain) {
    const r = run(["status", plain.hash, "--network", "mainnet", "--json"]);
    const v = verdictOf(r.out);
    check(
      "mainnet status → exit 0 / pass / confirmed",
      r.code === 0 && v?.result === "pass" && v?.lifecycle?.state === "confirmed",
      `code=${r.code} result=${v?.result}`,
    );
    let re = run(["evaluate", plain.hex, "--network", "mainnet", "--json"]);
    let ve = verdictOf(re.out);
    // one retry on transport-level throttling (Koios public tier under smoke burst)
    if (ve?.result === "unknown" && ve?.phase2?.errors?.[0]?.kind === "TRANSPORT_ERROR") {
      await sleep(4000);
      re = run(["evaluate", plain.hex, "--network", "mainnet", "--json"]);
      ve = verdictOf(re.out);
    }
    check(
      "mainnet evaluate plain tx → node-verified success path (pass, empty budgets)",
      re.code === 0 && ve?.result === "pass" && ve?.phase2?.evaluated === true && (ve?.phase2?.budgets?.length ?? -1) === 0,
      `tx=${plain.hash.slice(0, 12)} code=${re.code} result=${ve?.result} kind=${ve?.phase2?.errors?.[0]?.kind ?? "-"} msg=${String(ve?.phase2?.errors?.[0]?.message ?? "").slice(0, 100)}`,
    );
    const rx = run(["explain", plain.hash, "--network", "mainnet", "--json"]);
    const vx = verdictOf(rx.out);
    const xcodes: string[] = (vx?.phase1?.findings ?? []).map((f: { code: string }) => f.code);
    // A valid confirmed tx may ONLY show the expected spent-inputs/expiry findings —
    // any other code would be a false positive (rule miscalibration guard).
    const ALLOWED = new Set(["BAD_INPUTS_UTXO", "OUTSIDE_VALIDITY_INTERVAL"]);
    check(
      "mainnet explain valid tx → on-chain note + ONLY expected findings (no false positives)",
      vx?.lifecycle?.state === "confirmed" && xcodes.includes("BAD_INPUTS_UTXO") && xcodes.every((c) => ALLOWED.has(c)),
      `state=${vx?.lifecycle?.state} codes=${xcodes.join(",")} tx=${plain.hash.slice(0, 12)}`,
    );
  }

  if (script) {
    const r = run(["evaluate", script.hash, "--network", "mainnet", "--json"]);
    const v = verdictOf(r.out);
    check(
      "mainnet evaluate script tx → pass or honest unknown (historical)",
      (r.code === 0 && v?.result === "pass" && v?.phase2?.evaluated === true) ||
        (r.code === 1 && v?.result === "unknown" && v?.phase2?.errors?.[0]?.kind === "EVALUATION_CONTEXT_UNAVAILABLE"),
      `code=${r.code} result=${v?.result} kind=${v?.phase2?.errors?.[0]?.kind}`,
    );
  }
}

// 11. preview network live path
{
  const koios = new KoiosClient("preview");
  let h: string | null = null;
  let discoveryError: string | null = null;
  try {
    const blocks = await withInfraRetry(() => koios.blocks(), "koios /blocks");
    for (const b of blocks.slice(0, 20)) {
      if (!b.hash || !b.tx_count) continue;
      const txs = (await withInfraRetry(() => koios.blockTxs(b.hash), "koios /block_txs")) as { tx_hash: string }[];
      if (txs.length > 0) {
        h = txs[0].tx_hash;
        break;
      }
    }
  } catch (e) {
    discoveryError = e instanceof Error ? e.message : String(e);
  }
  if (h) {
    const r = run(["status", h, "--network", "preview", "--json"]);
    const v = verdictOf(r.out);
    check("preview status → exit 0 / pass", r.code === 0 && v?.result === "pass", `code=${r.code} result=${v?.result}`);
  } else {
    // an infra failure is a red signal; an empty sample is an honest skip (pass).
    check("preview status → skipped (no tx found in sample)", discoveryError === null, discoveryError ?? "");
  }
}

// 12. explain with an inline CBOR-hex argument (same verdict as the file path)
{
  const r = run(["explain", scriptHex, "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check(
    "explain inline CBOR hex → same tx hash + findings as file",
    v?.tx?.hash === scriptHash && (v?.phase1?.findings?.length ?? 0) >= 2,
    `hash=${String(v?.tx?.hash).slice(0, 12)} findings=${v?.phase1?.findings?.length}`,
  );
}

// 13. missing file → tool error, exit 2
{
  const r = run(["explain", "/nonexistent/cardano-tx-doctor/tx.hex", "--network", "preprod", "--json"]);
  const v = verdictOf(r.out);
  check("explain missing file → exit 2 / status error", r.code === 2 && v?.status === "error", `code=${r.code} status=${v?.status}`);
}

// 14. invalid --network → exit 2 AND a parseable error verdict (stress-found: used to
// leak a raw "fatal:" stderr line instead of honoring the --json contract)
{
  const r = run(["status", scriptHash, "--network", "solana", "--json"]);
  const v = verdictOf(r.out);
  check(
    "invalid --network → exit 2 / parseable error verdict",
    r.code === 2 && v?.status === "error" && typeof v?.error === "string",
    `code=${r.code} status=${v?.status} out=${r.out.slice(0, 60)}`,
  );
}

// 15. --provider-base override reaches the client (differential: Koios answers 404 on
// that path → "gone", vs the Demeter default → provider-error in check 2b)
{
  const r = run(["status", zeros, "--network", "preprod", "--blockfrost", "fake-key", "--provider-base", "https://api.koios.rest/api/v0", "--json"]);
  const v = verdictOf(r.out);
  check(
    "--provider-base override reaches client (Koios 404 → gone, not provider-error)",
    r.code === 1 && v?.lifecycle?.mempool === "gone",
    `code=${r.code} mempool=${v?.lifecycle?.mempool}`,
  );
}

// 16. human rendering for explain/evaluate + --version
{
  const re = run(["explain", scriptFile, "--network", "preprod"]);
  check("explain human output renders findings", re.code === 1 && /Phase-1/.test(re.out) && /BAD_INPUTS_UTXO/.test(re.out), `code=${re.code}`);
  const ra = run(["evaluate", scriptFile, "--network", "preprod"]);
  check("evaluate human output renders phase-2", ra.code === 1 && /Phase-2/.test(ra.out), `code=${ra.code}`);
  const rv = run(["--version"]);
  check("--version prints 0.1.0", rv.code === 0 && /0\.1\.0/.test(rv.out), `out=${rv.out.slice(0, 20)}`);
}

console.log(results.join("\n"));
console.log(`\n${results.length - failures}/${results.length} checks passed`);
process.exit(failures === 0 ? 0 : 1);