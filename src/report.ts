/** Verdict rendering (human table + stable JSON) and exit-code mapping (SPEC §5.1). */
import type { Verdict } from "./types.js";

/** bigint-safe JSON (bigint → string). */
export function renderJson(v: Verdict): string {
  return JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() : val), 2);
}

export function exitCode(v: Verdict): number {
  if (v.status === "error") return 2;
  return v.result === "pass" ? 0 : 1;
}

const short = (s?: string): string =>
  s && s.length > 20 ? `${s.slice(0, 10)}…${s.slice(-8)}` : (s ?? "-");

export function renderHuman(v: Verdict): string {
  const L: string[] = [];
  const head = v.tx?.hash ? `${v.command} ${short(v.tx.hash)}` : v.command;
  L.push(`cardano-tx-doctor — ${head} (${v.network})`);
  L.push("");

  if (v.status === "error") {
    L.push(`  TOOL ERROR: ${v.error ?? "unknown"}`);
    return L.join("\n");
  }

  if (v.tx && (v.tx.sizeBytes !== undefined || v.tx.fee !== undefined)) {
    L.push(`  Tx:         ${v.tx.sizeBytes ?? "?"} bytes, fee ${v.tx.fee ?? "?"} lovelace`);
  }

  if (v.lifecycle) {
    const lc = v.lifecycle;
    if (lc.state === "confirmed") {
      L.push(
        `  State:      CONFIRMED — block ${lc.blockHeight}, epoch ${lc.epoch}, ${lc.time}` +
          (lc.confirmations !== undefined ? `, ${lc.confirmations} confirmation(s)` : ""),
      );
    } else if (lc.state === "pending-mempool") {
      L.push("  State:      PENDING (in mempool)");
    } else if (lc.state === "not-on-chain") {
      L.push(`  State:      NOT ON-CHAIN (mempool: ${lc.mempool})`);
    }
    for (const n of lc.notes ?? []) L.push(`  note:       ${n}`);
  }

  if (v.phase1) {
    const p1 = v.phase1;
    L.push(
      `  Phase-1:    ${p1.checked ? (p1.findings.length === 0 ? "no findings (static pre-check)" : `${p1.findings.length} finding(s) (static pre-check)`) : "not checked"}`,
    );
    for (const f of p1.findings) {
      L.push("");
      L.push(`  ✗ ${f.code}${f.nodeCode ? ` (node: ${f.nodeCode})` : ""} — ${f.message}`);
      L.push(`      hint: ${f.hint}`);
    }
    for (const n of p1.notes ?? []) L.push(`  note: ${n}`);
  }

  if (v.phase2) {
    const p2 = v.phase2;
    L.push(`  Phase-2:    ${p2.evaluated ? "node-verified (Koios → Ogmios evaluateTransaction)" : "not evaluated"}`);
    if (p2.historical) {
      L.push("    note:       historical tx — keyless APIs can't fully reconstruct its ledger context (spent inputs / inline datums)");
    }
    for (const b of p2.budgets ?? []) L.push(`    ${b.validator}: mem ${b.mem}, cpu ${b.cpu}`);
    if (p2.totals) {
      L.push(
        `    totals: mem ${p2.totals.mem} / limit ${p2.totals.withinLimits ? "OK" : "EXCEEDED"}, cpu ${p2.totals.cpu}`,
      );
    }
    for (const e of p2.errors ?? []) L.push(`    ✗ [${e.kind ?? "error"}] ${e.message}`);
  }

  L.push("");
  L.push(`  Verdict:      ${v.result.toUpperCase()} — triage: ${v.triage}`);
  for (const s of v.suggestedCommands ?? []) L.push(`  Next:       ${s}`);
  return L.join("\n");
}