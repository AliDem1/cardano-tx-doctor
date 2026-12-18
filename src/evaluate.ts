/**
 * Phase-2, node-verified (SPEC §5.4): script evaluation through Koios → Ogmios
 * `evaluateTransaction` forwarding — keyless, real ledger stack (verified 2026-12-18:
 * malformed CBOR returns structured era-aware errors; well-formed script txs return
 * per-validator budgets).
 */
import type { ProtocolParams, Verdict } from "./types.js";

export interface OgmiosClient {
  ogmios(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface Phase2Result {
  phase2: NonNullable<Verdict["phase2"]>;
  result: "pass" | "fail" | "unknown";
}

type Phase2Error = NonNullable<NonNullable<Verdict["phase2"]>["errors"]>[number];

/** Map an Ogmios/transport error message onto a taxonomy code. */
export function classifyEvalError(message: string): string {
  if (/invalid transaction|well-formed|malformed/i.test(message)) return "STRUCTURAL_CBOR_INVALID";
  if (/UnknownInputs/i.test(message)) return "BAD_INPUTS_UTXO";
  if (/complexity|exceeds?( the)? (max|budget|limit)/i.test(message)) return "EX_UNITS_EXCEEDED";
  return "SCRIPT_EVALUATION_FAILED";
}

/**
 * Ogmios `additionalUtxoSet` — supplies UTxOs the ledger can't resolve from current
 * state (documented use: "scenarios where transactions are being prepared ahead of
 * UTXO" — and, for us, evaluating historical txs whose inputs are already spent).
 * Entry: [OutputReference, Output]; exact shapes verified live (see SPEC §7.6).
 */
export type AdditionalUtxoSet = [unknown, unknown][];

export interface RunPhase2Options {
  additionalUtxoSet?: AdditionalUtxoSet;
  /** The tx is already submitted (inputs spent); keyless reconstruction of its ledger
   *  context (inline datums etc.) is best-effort — see SPEC §7.6. Evaluation errors
   *  then mean "context unavailable", not "transaction invalid". */
  historical?: boolean;
}

export async function runPhase2(
  client: OgmiosClient,
  cborHex: string,
  params: ProtocolParams,
  opts: RunPhase2Options = {},
): Promise<Phase2Result> {
  const historical = opts.historical ?? false;
  const additionalUtxoSet = opts.additionalUtxoSet;
  let r: Record<string, unknown>;
  try {
    r = await client.ogmios("evaluateTransaction", {
      transaction: { cbor: cborHex },
      ...(additionalUtxoSet && additionalUtxoSet.length > 0 ? { additionalUtxoSet } : {}),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      phase2: {
        kind: "node-verified",
        evaluated: false,
        ...(historical ? { historical: true } : {}),
        errors: [{ message, kind: "TRANSPORT_ERROR" }],
      },
      result: "unknown",
    };
  }

  if (r.error) {
    const e = r.error as { code?: number; message?: string; data?: unknown };
    const message = String(e.message ?? JSON.stringify(e).slice(0, 300));
    const kind = classifyEvalError(message);
    // Historical txs: the ledger can't rebuild the full script context keylessly
    // (spent inputs + inline datums — Ogmios 3010/3110/3111 family). That's a tool
    // limitation, not a verdict on the transaction → unknown, never "fail".
    if (historical && kind !== "STRUCTURAL_CBOR_INVALID") {
      return {
        phase2: {
          kind: "node-verified",
          evaluated: false,
          historical: true,
          errors: [{ message: message.slice(0, 500), kind: "EVALUATION_CONTEXT_UNAVAILABLE" }],
        },
        result: "unknown",
      };
    }
    return {
      phase2: {
        kind: "node-verified",
        evaluated: false,
        ...(historical ? { historical: true } : {}),
        errors: [{ message: message.slice(0, 500), kind }],
      },
      result: "fail",
    };
  }

  const rows = (Array.isArray(r.result) ? r.result : []) as {
    validator?: string;
    budget?: { memory?: number | string; cpu?: number | string };
  }[];
  const budgets = rows.map((b) => ({
    validator: String(b.validator ?? "?"),
    mem: String(b.budget?.memory ?? "0"),
    cpu: String(b.budget?.cpu ?? "0"),
  }));
  let mem = 0n;
  let cpu = 0n;
  for (const b of budgets) {
    mem += BigInt(b.mem);
    cpu += BigInt(b.cpu);
  }
  const withinLimits = mem <= params.maxExUnitsPerTx.mem && cpu <= params.maxExUnitsPerTx.cpu;
  const errors: Phase2Error[] = withinLimits
    ? []
    : [
        {
          message: `total execution units exceed limits: mem ${mem}/${params.maxExUnitsPerTx.mem}, cpu ${cpu}/${params.maxExUnitsPerTx.cpu}`,
          kind: "EX_UNITS_EXCEEDED",
        },
      ];
  return {
    phase2: {
      kind: "node-verified",
      evaluated: true,
      budgets,
      totals: { mem: String(mem), cpu: String(cpu), withinLimits },
      ...(errors.length ? { errors } : {}),
    },
    result: withinLimits ? "pass" : "fail",
  };
}