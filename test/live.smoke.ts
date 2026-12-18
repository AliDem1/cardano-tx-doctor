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

const root = fileURLToPath(new URL("..", import.meta.url));
const fix = (name: string): string =>
  fs.readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8").trim();

const scriptHash = fix("tx-preprod-script.hash");
const scriptFile = fileURLToPath(new URL("./fixtures/tx-preprod-script.hex", import.meta.url));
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
function run(args: string[]): RunResult {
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

console.log(results.join("\n"));
console.log(`\n${results.length - failures}/${results.length} checks passed`);
process.exit(failures === 0 ? 0 : 1);