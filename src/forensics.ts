/**
 * Lifecycle forensics for `status` (SPEC §5.5). Verdicts:
 *  - confirmed (block/epoch/time/confirmations) → pass
 *  - not on-chain + mempool pending (needs Blockfrost key) → unknown / retry-wait
 *  - not on-chain + mempool gone → fail / rebuild
 *  - not on-chain, no key → fail / rebuild + guidance (mempool visibility is optional)
 * Triage guidance follows the portal's retryable-vs-fatal table, including the subtle
 * case: a resubmission returning BadInputsUTxO may mean the original was included.
 */
import type { Network, TxInfoRow, Verdict } from "./types.js";

export interface StatusDeps {
  txInfo(hashes: string[]): Promise<TxInfoRow[]>;
  txStatus(hashes: string[]): Promise<Map<string, number>>;
  /** Present only when a Blockfrost key was supplied. */
  mempoolPending?: (hash: string) => Promise<boolean>;
}

const RESUBMIT_NOTE =
  "If this was a resubmission after a timeout, check the chain/explorer first: the original submission may already be included — an included transaction's own inputs are spent, which surfaces as BadInputsUTxO on retry.";

export async function runStatus(
  deps: StatusDeps,
  hash: string,
  network: Network,
): Promise<Verdict> {
  const base: Omit<Verdict, "lifecycle" | "result" | "triage" | "tx"> = {
    status: "ok",
    command: "status",
    network,
  };

  let rows: TxInfoRow[] = [];
  try {
    rows = (await deps.txInfo([hash])) ?? [];
  } catch {
    rows = [];
  }
  const row = rows[0];
  if (row && row.block_height !== undefined) {
    let confirmations: number | undefined;
    try {
      confirmations = (await deps.txStatus([hash])).get(hash);
    } catch {
      /* confirmations optional */
    }
    return {
      ...base,
      result: "pass",
      triage: "none",
      tx: { hash, sizeBytes: row.tx_size, fee: row.fee },
      lifecycle: {
        state: "confirmed",
        blockHeight: row.block_height,
        epoch: row.epoch_no,
        time: row.tx_timestamp ? new Date(Number(row.tx_timestamp) * 1000).toISOString() : undefined,
        confirmations,
      },
      suggestedCommands: [],
    };
  }

  if (deps.mempoolPending) {
    let pending = false;
    let providerError: string | undefined;
    try {
      pending = await deps.mempoolPending(hash);
    } catch (e) {
      // A rejected/failed mempool query (401/429/5xx/network) is NOT a 404 —
      // reporting "gone" would be a misleading verdict. Surface it honestly.
      pending = false;
      providerError = e instanceof Error ? e.message : String(e);
    }
    if (providerError) {
      return {
        ...base,
        result: "fail",
        triage: "rebuild",
        lifecycle: {
          state: "not-on-chain",
          mempool: "provider-error",
          notes: [
            RESUBMIT_NOTE,
            `Mempool state UNKNOWN — the provider rejected the query (${providerError.slice(0, 160)}). A 401 means the key is invalid or belongs to another provider: the default is Demeter (console.demeter.run); a legacy blockfrost.io key needs --provider-base until 2027-01-31. Re-run without --blockfrost for the keyless verdict.`,
          ],
        },
        suggestedCommands: [],
      };
    }
    if (pending) {
      return {
        ...base,
        result: "unknown",
        triage: "retry-wait",
        lifecycle: {
          state: "pending-mempool",
          mempool: "pending",
          notes: [RESUBMIT_NOTE, "Transaction is in the mempool — wait for inclusion; resubmitting identical bytes is unnecessary."],
        },
        suggestedCommands: [],
      };
    }
    return {
      ...base,
      result: "fail",
      triage: "rebuild",
      lifecycle: {
        state: "not-on-chain",
        mempool: "gone",
        notes: [
          RESUBMIT_NOTE,
          "The provider's mempool no longer holds this transaction (404): it was dropped, expired, or never propagated. Caveat: a tx submitted moments ago can read 404 for a few seconds (provider mempool views lag) — poll again if it was just submitted.",
        ],
      },
      suggestedCommands: ["Re-read fresh UTxOs and rebuild — do not resubmit unchanged bytes."],
    };
  }

  return {
    ...base,
    result: "fail",
    triage: "rebuild",
    lifecycle: {
      state: "not-on-chain",
      mempool: "unknown-no-key",
      notes: [
        RESUBMIT_NOTE,
        "Mempool visibility (pending vs dropped) requires a Blockfrost-compatible provider key — Demeter by default (blockfrost.io shuts down 2027-01-31): pass --blockfrost <key> or set BLOCKFROST_PROJECT_ID.",
      ],
    },
    suggestedCommands: [],
  };
}