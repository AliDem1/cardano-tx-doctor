/**
 * Chain-state resolution for the rules (SPEC §5.3).
 *
 * Verified live 2026-12-18: Koios /utxo_info returns OUTPUT INFO for ANY valid ref —
 * including already-spent ones — so it is NOT a current-UTxO-set filter. Using it as
 * one silently disabled the BadInputsUTxO rule (caught by the live smoke suite).
 * True membership comes from /address_utxos (the real UTxO endpoint): resolve the
 * refs' addresses via utxo_info, then intersect with each address's current set.
 *
 * Extracted from cli.ts so the membership logic — the most bug-prone part of the
 * state wiring — is unit-testable with a fake client (test/state.test.ts).
 */
import type { KoiosClient } from "./koios.js";
import type { RuleState } from "./rules.js";
import type { DecodedTx } from "./types.js";

export interface UtxoRow {
  tx_hash?: string;
  tx_index?: number;
  value?: string | number;
  address?: string;
}

export function refKey(r: { tx_hash?: string; tx_index?: number | string }): string {
  return `${r.tx_hash}#${r.tx_index}`;
}

type StateClient = Pick<KoiosClient, "utxoInfo" | "addressUtxos">;
type LoadStateClient = StateClient & Pick<KoiosClient, "tip">;

/** Current-set membership + historical output info (address/value) for refs. */
export async function refsInCurrentSet(
  refs: string[],
  koios: StateClient,
): Promise<{ current: Set<string>; infoByRef: Map<string, UtxoRow> }> {
  if (refs.length === 0) return { current: new Set<string>(), infoByRef: new Map<string, UtxoRow>() };
  const infoRows = (await koios.utxoInfo(refs)) as UtxoRow[];
  const infoByRef = new Map<string, UtxoRow>();
  for (const r of infoRows) infoByRef.set(refKey(r), r);
  const addresses = [...new Set(infoRows.map((r) => r.address).filter((a): a is string => Boolean(a)))];
  if (addresses.length === 0) return { current: new Set<string>(), infoByRef };
  const currentRows = (await koios.addressUtxos(addresses)) as UtxoRow[];
  return { current: new Set(currentRows.map(refKey)), infoByRef };
}

/** Rule state: tip slot + current-set membership + (historical) ref values. */
export async function loadState(tx: DecodedTx, koios: LoadStateClient): Promise<RuleState> {
  const tip = await koios.tip();
  const refs = [...new Set([...tx.inputs.map((i) => i.ref), ...tx.collateral.map((c) => c.ref)])];
  const { current, infoByRef } = await refsInCurrentSet(refs, koios);
  const values = new Map<string, bigint>();
  for (const [ref, r] of infoByRef) {
    if (r.value !== undefined) values.set(ref, BigInt(String(r.value)));
  }
  return {
    tipSlot: tip.abs_slot,
    inputExists: (ref) => current.has(ref),
    refValue: (ref) => values.get(ref),
  };
}