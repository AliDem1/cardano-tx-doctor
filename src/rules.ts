/**
 * Phase-1 static pre-checks (SPEC §5.3). Pure functions: tx model + injected state
 * lookups + params → findings. No network, no CSL, no clock reads — fully unit-testable.
 *
 * Findings are labelled "static-precheck" in the verdict; anything the node can verify
 * directly goes through evaluate.ts (node-verified). We never present a static verdict
 * as a node verdict.
 */
import type { DecodedTx, Finding, ProtocolParams } from "./types.js";
import { finding } from "./taxonomy.js";
import { minUtxoLovelace } from "./minada.js";

export interface RuleState {
  /** Current chain tip slot (abs_slot). */
  tipSlot: bigint;
  /** true when the ref is in the current UTxO set. */
  inputExists: (ref: string) => boolean;
  /** Lovelace value of a ref when known (inputs/collateral); undefined = unresolved. */
  refValue?: (ref: string) => bigint | undefined;
}

export interface Phase1Result {
  findings: Finding[];
  notes: string[];
}

const MAX_LISTED = 5;
const list = (xs: string[]): string =>
  xs.slice(0, MAX_LISTED).join(", ") + (xs.length > MAX_LISTED ? `, …(+${xs.length - MAX_LISTED})` : "");

export function runPhase1(
  tx: DecodedTx,
  state: RuleState,
  params: ProtocolParams,
  outputSizesBytes: bigint[],
  recomputeSdh?: () => string | undefined,
  nodeSizeBytes?: number,
): Phase1Result {
  const findings: Finding[] = [];
  const notes: string[] = [];
  // Node-measured size when known (Koios tx_size — the ledger's fee basis; see the
  // fee note below). Drafts / unknown-size cases fall back to the CBOR length.
  const measuredSize = BigInt(nodeSizeBytes ?? tx.sizeBytes);

  // ---- structure ----
  const seen = new Set<string>();
  let duplicate = false;
  for (const i of tx.inputs) {
    if (seen.has(i.ref)) {
      duplicate = true;
      break;
    }
    seen.add(i.ref);
  }
  if (duplicate) findings.push(finding("DUPLICATE_INPUTS", "the input set contains duplicate references", "inputs"));

  if (measuredSize > BigInt(params.maxTxSize)) {
    findings.push(
      finding("TX_TOO_LARGE", `transaction is ${measuredSize} bytes; max_transaction_size is ${params.maxTxSize}`, "tx"),
    );
  }

  // ---- input resolution ----
  const missing = tx.inputs.filter((i) => !state.inputExists(i.ref));
  if (missing.length > 0) {
    findings.push(
      finding(
        "BAD_INPUTS_UTXO",
        `${missing.length}/${tx.inputs.length} input(s) are not in the current UTxO set (already spent): ${list(missing.map((m) => m.ref))}`,
        "inputs",
      ),
    );
  }

  // ---- fee ----
  // The ledger measures the SUBMITTED tx size. Koios tx_size matches its fee math
  // exactly (verified over 125 confirmed mainnet txs: exact-minimum-fee txs satisfy
  // fee == minFeeB + minFeeA×tx_size precisely; the /tx_cbor length runs exactly
  // 1 byte larger — a storage artifact — and false-positived 8 of 125). Drafts
  // fall back to the CBOR length.
  const requiredFee = params.minFeeB + params.minFeeA * measuredSize;
  if (tx.fee < requiredFee) {
    findings.push(
      finding(
        "FEE_TOO_SMALL",
        `fee ${tx.fee} < required ${requiredFee} (minFeeConstant ${params.minFeeB} + minFeeCoefficient ${params.minFeeA} × ${measuredSize} bytes) — short by ${requiredFee - tx.fee} lovelace`,
        "fee",
      ),
    );
  }
  if (tx.referenceInputs.length > 0 && params.refScriptFee) {
    notes.push(
      "reference inputs present: the node's fee minimum may include a reference-scripts surcharge (minFeeReferenceScripts) not modeled here — passing the base fee check does not rule it out",
    );
  }

  // ---- balance ----
  if (tx.hasComplexFields) {
    notes.push(
      "balance check skipped: transaction carries fields we don't model (certificates/votes/proposals/unmodeled withdrawals)",
    );
  } else {
    const values = state.refValue;
    const unresolved = values ? tx.inputs.filter((i) => values(i.ref) === undefined) : tx.inputs;
    if (!values || unresolved.length > 0) {
      notes.push(
        values
          ? `balance check skipped: ${unresolved.length} input value(s) unresolved (see BAD_INPUTS_UTXO when present)`
          : "balance check skipped: no input value resolver provided",
      );
    } else {
      let inSum = 0n;
      for (const i of tx.inputs) inSum += values!(i.ref)!;
      let withdrawSum = 0n;
      for (const w of Object.values(tx.withdrawals ?? {})) withdrawSum += w;
      let outSum = tx.fee;
      for (const o of tx.outputs) outSum += o.amount.coin;
      const delta = inSum + withdrawSum - outSum;
      if (delta !== 0n) {
        findings.push(
          finding(
            "VALUE_NOT_CONSERVED",
            delta > 0n
              ? `inputs+withdrawals exceed outputs+fee by ${delta} lovelace`
              : `inputs+withdrawals fall short of outputs+fee by ${-delta} lovelace`,
            "outputs",
          ),
        );
      }
    }
  }

  // ---- min-ADA per output ----
  if (outputSizesBytes.length !== tx.outputs.length) {
    notes.push("min-ADA check skipped: output size list does not match output count");
  } else {
    tx.outputs.forEach((o, i) => {
      const need = minUtxoLovelace(outputSizesBytes[i], params);
      if (o.amount.coin < need) {
        findings.push(
          finding(
            "OUTPUT_TOO_SMALL",
            `output #${i} carries ${o.amount.coin} lovelace but needs ≥ ${need} (serialized size ${outputSizesBytes[i]} bytes; CIP-55 formula) — short by ${need - o.amount.coin}`,
            `outputs[${i}]`,
          ),
        );
      }
    });
  }

  // ---- validity ----
  // Ledger: a tx is valid while slot < ttl → expired once currentSlot >= ttl.
  // Boundary: ttl == tip already counts as passed (no future block can be < ttl).
  if (tx.ttl !== undefined && tx.ttl <= state.tipSlot) {
    const behind = state.tipSlot - tx.ttl;
    findings.push(
      finding(
        "OUTSIDE_VALIDITY_INTERVAL",
        behind > 0n
          ? `TTL slot ${tx.ttl} is ${behind} slot(s) behind the tip (${state.tipSlot})`
          : `TTL slot ${tx.ttl} is at the tip (${state.tipSlot}) — the validity window has closed`,
        "ttl",
      ),
    );
  }
  if (tx.validityStart !== undefined && tx.validityStart > state.tipSlot) {
    findings.push(
      finding(
        "OUTSIDE_VALIDITY_INTERVAL",
        `validity starts at slot ${tx.validityStart}, ${tx.validityStart - state.tipSlot} slot(s) after the tip (${state.tipSlot})`,
        "validity_start_interval",
      ),
    );
  }

  // ---- collateral (directly-witnessed Plutus scripts only) ----
  if (tx.plutusScriptVersions.length > 0) {
    if (tx.collateral.length === 0) {
      findings.push(
        finding("NO_COLLATERAL_INPUTS", "transaction witnesses Plutus scripts but has no collateral inputs", "collateral"),
      );
    } else {
      if (tx.collateral.length > params.maxCollateralInputs) {
        findings.push(
          finding(
            "COLLATERAL_INPUT_LIMIT",
            `${tx.collateral.length} collateral inputs exceed max_collateral_inputs (${params.maxCollateralInputs})`,
            "collateral",
          ),
        );
      }
      const vals = tx.collateral.map((c) => state.refValue?.(c.ref));
      if (vals.every((v) => v !== undefined)) {
        const sum = vals.reduce((a, v) => a + (v ?? 0n), 0n);
        const need = (tx.fee * BigInt(params.collateralPercentage) + 99n) / 100n;
        if (sum < need) {
          findings.push(
            finding(
              "INSUFFICIENT_COLLATERAL",
              `collateral sums to ${sum} lovelace; ${params.collateralPercentage}% of fee ${tx.fee} requires ≥ ${need}`,
              "collateral",
            ),
          );
        }
        // Ledger relation (verified empirically against confirmed fixture 9dd985d0…):
        // total_collateral = Σ(collateral inputs) − Σ(collateral return coins).
        if (tx.totalCollateral !== undefined) {
          const returnCoin = tx.collateralReturn?.amount.coin ?? 0n;
          const expected = sum - returnCoin;
          if (tx.totalCollateral !== expected) {
            findings.push(
              finding(
                "TOTAL_COLLATERAL_MISMATCH",
                `total_collateral field is ${tx.totalCollateral} but expected ${expected} (Σcollateral ${sum} − collateral return ${returnCoin})`,
                "total_collateral",
              ),
            );
          }
        }
      } else {
        notes.push("collateral sum check skipped: collateral UTxO value(s) unresolved");
      }
    }
  }

  // ---- required signers ----
  if (tx.requiredSigners && tx.requiredSigners.length > 0) {
    const have = new Set(tx.vkeyHashes);
    const missingSigners = tx.requiredSigners.filter((s) => !have.has(s));
    if (missingSigners.length > 0) {
      findings.push(
        finding(
          "MISSING_REQUIRED_SIGNERS",
          `${missingSigners.length} required signer(s) have no witness: ${list(missingSigners)}`,
          "required_signers",
        ),
      );
    }
  }

  // ---- script data hash ----
  if (tx.scriptDataHash && recomputeSdh) {
    const computed = recomputeSdh();
    if (computed === undefined) {
      notes.push("script-data-hash not verified (cost model or witness data unavailable)");
    } else if (computed !== tx.scriptDataHash) {
      findings.push(
        finding(
          "SCRIPT_DATA_HASH_MISMATCH",
          `body script_data_hash ${tx.scriptDataHash} ≠ recomputed ${computed} from redeemers/datums/cost-models`,
          "script_data_hash",
        ),
      );
    }
  }

  return { findings, notes };
}