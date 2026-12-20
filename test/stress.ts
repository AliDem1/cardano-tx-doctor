/**
 * Stress & robustness suite — read-only, keyless. (SPEC §8 verification rounds.)
 *
 *  A. concurrency: parallel CLI processes → graceful verdicts, no corrupt output, no hangs
 *  B. timing: single calls bounded (no event-loop retention — cf. contention-lab's Mesh WS lesson)
 *  C. fuzz: hostile inputs (empty, non-hex, truncated CBOR, 200KB junk, wrong network,
 *     cross-network hash, bad lengths) → exit 1/2 with parseable verdicts, never stack-trace crashes
 *  D. big tx: largest recent mainnet tx → explain/evaluate complete correctly within bounds
 *  E. determinism: same input → same finding codes + tx hash across runs
 *
 * Run: npm run stress
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { KoiosClient } from "../src/koios.js";

const pexec = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface RunResult {
  code: number;
  out: string;
  err: string;
  ms: number;
  killed: boolean;
}

async function cli(args: string[], timeoutMs = 60_000): Promise<RunResult> {
  const t0 = Date.now();
  try {
    const r = await pexec("npx", ["tsx", "src/cli.ts", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { code: 0, out: r.stdout, err: r.stderr, ms: Date.now() - t0, killed: false };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string; message?: string; killed?: boolean; signal?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      out: err.stdout ?? "",
      err: `${err.stderr ?? ""}${err.killed ? " [KILLED:timeout]" : ""}${err.signal ? ` [signal:${err.signal}]` : ""}`,
      ms: Date.now() - t0,
      killed: Boolean(err.killed),
    };
  }
}

const verdictOf = (out: string): Record<string, unknown> | null => {
  const i = out.indexOf("{");
  if (i < 0) return null;
  try {
    return JSON.parse(out.slice(i)) as Record<string, unknown>;
  } catch {
    return null;
  }
};

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail = ""): void => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail ? ` — ${detail}` : ""}`);
  if (cond) pass++;
  else fail++;
};

// Transient-infra courtesy for the suite's OWN Koios data-gathering (section D):
// ONE retry on transport/5xx-style failures, never on a real signal. A persistent
// outage then surfaces as a clean red check instead of an unhandled rejection that
// kills the run before sections E + the summary (observed 2026-12-20: Koios
// /tx_cbor 503 outage). Mirrors the smoke suite's withInfraRetry.
const TRANSIENT_INFRA =
  /HTTP 429|HTTP 5\d\d|fetch failed|socket|ECONNRESET|ETIMEDOUT|EAI_AGAIN|aborted|timed out/i;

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

const fixtureHex = fs.readFileSync(fileURLToPath(new URL("./fixtures/tx-preprod-script.hex", import.meta.url)), "utf8").trim();
const fixtureHash = fs.readFileSync(fileURLToPath(new URL("./fixtures/tx-preprod-script.hash", import.meta.url)), "utf8").trim();
const zeros = "0".repeat(64);

console.log("=== A. concurrency (12 parallel CLI processes) ===");
{
  const t0 = Date.now();
  const jobs: Promise<RunResult>[] = [];
  for (let i = 0; i < 8; i++) jobs.push(cli(["status", fixtureHash, "--network", "preprod", "--json"]));
  for (let i = 0; i < 4; i++) jobs.push(cli(["status", zeros, "--network", "preprod", "--json"]));
  const results = await Promise.all(jobs);
  const wall = Date.now() - t0;
  check("A1: all 12 parallel calls completed (no hang/crash)", results.every((r) => !r.killed && r.ms < 60_000), `wall=${wall}ms`);
  const parseable = results.every((r) => verdictOf(r.out) !== null);
  check("A2: every response is a parseable verdict JSON", parseable, results.map((r) => r.out.slice(0, 40)).join(" | "));
  const fixtureResults = results.slice(0, 8).map((r) => verdictOf(r.out));
  const passes = fixtureResults.filter((v) => v?.result === "pass").length;
  const errors = fixtureResults.filter((v) => v?.status === "error").length;
  check(
    "A3: fixture statuses → pass or graceful error verdict (throttle-tolerant)",
    passes + errors === 8 && passes >= 4,
    `pass=${passes} error=${errors}`,
  );
  const unknownResults = results.slice(8).map((r) => verdictOf(r.out));
  check(
    "A4: unknown-hash statuses → not-on-chain or graceful error",
    unknownResults.every((v) => (v?.result === "fail" && (v as { lifecycle?: { state?: string } }).lifecycle?.state === "not-on-chain") || v?.status === "error"),
  );
  console.log(`   (wall time for 12 parallel: ${wall}ms; passes=${passes}, graceful-errors=${errors})`);
}

console.log("=== B. timing / no event-loop retention ===");
{
  const r = await cli(["status", fixtureHash, "--network", "preprod", "--json"]);
  check("B1: single status call < 15s (process exits cleanly)", r.ms < 15_000 && !r.killed, `${r.ms}ms`);
}

console.log("=== C. fuzz / hostile inputs ===");
{
  interface FuzzCase {
    name: string;
    args: string[];
    expectJson: boolean;
    expectExit: number[];
    expectKind?: string;
    expectState?: string;
  }
  const cases: FuzzCase[] = [
    { name: "empty arg", args: ["explain", "", "--json"], expectJson: false, expectExit: [2] },
    { name: "non-hex garbage", args: ["status", "xyz", "--json"], expectJson: true, expectExit: [2] },
    { name: "64-char non-hex", args: ["status", "z".repeat(64), "--json"], expectJson: true, expectExit: [2] },
    { name: "63-char hash", args: ["status", "a".repeat(63), "--json"], expectJson: true, expectExit: [2] },
    { name: "truncated CBOR (50%)", args: ["explain", fixtureHex.slice(0, Math.floor(fixtureHex.length / 2)), "--network", "preprod", "--json"], expectJson: true, expectExit: [1], expectKind: "STRUCTURAL_CBOR_INVALID" },
    { name: "200KB random hex", args: ["explain", "ab".repeat(100_000), "--network", "preprod", "--json"], expectJson: true, expectExit: [1], expectKind: "STRUCTURAL_CBOR_INVALID" },
    { name: "invalid network", args: ["status", fixtureHash, "--network", "solana", "--json"], expectJson: true, expectExit: [2] },
    { name: "cross-network hash (preprod tx on mainnet)", args: ["explain", fixtureHash, "--network", "mainnet", "--json"], expectJson: true, expectExit: [2] },
    { name: "valid CBOR + garbage suffix", args: ["explain", fixtureHex + "deadbeef", "--network", "preprod", "--json"], expectJson: true, expectExit: [1, 2] },
  ];
  for (const c of cases) {
    const r = await cli(c.args);
    const v = verdictOf(r.out);
    let ok = c.expectExit.includes(r.code) && !r.killed;
    let detail = `code=${r.code} killed=${r.killed}`;
    if (c.expectJson) {
      ok = ok && v !== null;
      if (c.expectKind) ok = ok && JSON.stringify(v).includes(c.expectKind);
      if (c.expectState) ok = ok && JSON.stringify(v).includes(c.expectState);
    }
    if (/^\s*at\s.+\.ts:\d+:\d+/m.test(r.out)) {
      ok = false;
      detail += " stack-trace leaked to stdout";
    }
    check(`C: ${c.name} → graceful (exit ${c.expectExit.join("/")}${c.expectKind ? ` + ${c.expectKind}` : ""})`, ok, detail);
  }
}

console.log("=== D. big-tx handling (largest recent mainnet tx with CBOR) ===");
{
  const km = new KoiosClient("mainnet");
  let best: { hash: string; size: number } | null = null;
  let bestHex: string | null = null;
  let discoveryError: string | null = null;
  try {
    const blocks = await withInfraRetry(() => km.blocks(), "koios /blocks");
    for (const b of blocks.slice(0, 12)) {
      if (!b.hash || !b.tx_count) continue;
      const txs = (await withInfraRetry(() => km.blockTxs(b.hash), "koios /block_txs")) as { tx_hash: string }[];
      const hashes = txs.slice(0, 10).map((t) => t.tx_hash);
      if (!hashes.length) continue;
      const infos = (await withInfraRetry(() => km.txInfo(hashes), "koios /tx_info")) as { tx_hash: string; tx_size?: number }[];
      for (const info of infos ?? []) {
        if (typeof info.tx_size === "number" && (!best || info.tx_size > best.size)) {
          const m = await withInfraRetry(() => km.txCbor([info.tx_hash]), "koios /tx_cbor");
          const hex = m.get(info.tx_hash);
          if (hex) {
            best = { hash: info.tx_hash, size: info.tx_size };
            bestHex = hex;
          }
        }
      }
      if (best && best.size > 8000) break; // big enough to be a meaningful stress
    }
  } catch (e) {
    discoveryError = e instanceof Error ? e.message : String(e);
  }
  if (discoveryError) {
    // an infra outage is an honest red signal (big-tx path unverifiable) — unlike an
    // empty sample, which is a pass-skip.
    check("D: big-tx discovery (koios infra outage — could not verify)", false, discoveryError);
  } else if (!best || !bestHex) {
    check("D: found a big tx with CBOR (skipped — none in sample)", true);
  } else {
    console.log(`   biggest sampled tx: ${best.hash.slice(0, 16)} size=${best.size} cborBytes=${bestHex.length / 2}`);
    const t0 = Date.now();
    const ex = await cli(["explain", bestHex, "--network", "mainnet", "--json"], 90_000);
    const exMs = Date.now() - t0;
    const ev = verdictOf(ex.out);
    check("D1: explain big tx completes < 90s with parseable verdict", ex.code !== null && !ex.killed && exMs < 90_000 && ev !== null, `${exMs}ms code=${ex.code}`);
    const findings = ((ev as { phase1?: { findings?: unknown[] } })?.phase1?.findings ?? []).length;
    console.log(`   (explain ${exMs}ms, findings=${findings})`);
    const t1 = Date.now();
    const e2 = await cli(["evaluate", bestHex, "--network", "mainnet", "--json"], 90_000);
    const e2v = verdictOf(e2.out);
    check("D2: evaluate big tx completes < 90s with parseable verdict", !e2.killed && Date.now() - t1 < 90_000 && e2v !== null, `code=${e2.code}`);
    check("D3: big-tx verdicts structurally valid", ev?.status === "ok" && e2v?.status === "ok");
  }
}

console.log("=== E. determinism (same input twice) ===");
{
  const r1 = await cli(["explain", fixtureHex, "--network", "preprod", "--json"]);
  await sleep(500);
  const r2 = await cli(["explain", fixtureHex, "--network", "preprod", "--json"]);
  const v1 = verdictOf(r1.out) as { phase1?: { findings?: { code: string }[] }; tx?: { hash?: string } };
  const v2 = verdictOf(r2.out) as { phase1?: { findings?: { code: string }[] }; tx?: { hash?: string } };
  const c1 = (v1?.phase1?.findings ?? []).map((f) => f.code).join(",");
  const c2 = (v2?.phase1?.findings ?? []).map((f) => f.code).join(",");
  check("E1: identical finding codes across runs", c1 === c2 && c1.length > 0, `${c1} vs ${c2}`);
  check("E2: identical tx hash across runs", v1?.tx?.hash === v2?.tx?.hash && v1?.tx?.hash === fixtureHash);
}

console.log(`\n${pass}/${pass + fail} stress checks passed`);
process.exit(fail === 0 ? 0 : 1);