/**
 * Error taxonomy — single source of truth (SPEC §5.3/§5.7).
 *
 * `nodeCode` is set only where we verified the real ledger/node error name:
 *  - the five portal-documented codes (developers.cardano.org "Submitting transactions")
 *  - collateral codes observed in real cardano-cli rejection dumps (cardano-cli #1216)
 *  - PPViewHashesDontMatch (StackExchange + cardano-cli dumps)
 * Codes left null are our own structural checks — never presented as node codes.
 * Triages follow the portal's retryable-vs-fatal table.
 */
import type { Triage } from "./types.js";

export interface TaxonomyEntry {
  nodeCode: string | null;
  triage: Triage;
  retryable: boolean;
  hint: string;
}

export const TAXONOMY: Record<string, TaxonomyEntry> = {
  BAD_INPUTS_UTXO: {
    nodeCode: "BadInputsUTxO",
    triage: "rebuild",
    retryable: false,
    hint:
      "One or more inputs are already spent (stale reads or a race). Re-read fresh UTxOs and rebuild — resubmitting the same bytes will fail again. If this transaction was submitted earlier and timed out, check the chain first: it may already be included, and an included transaction's own inputs are now spent.",
  },
  VALUE_NOT_CONSERVED: {
    nodeCode: "ValueNotConservedUTxO",
    triage: "fix-build",
    retryable: false,
    hint:
      "Inputs + withdrawals must equal outputs + fee (+ deposits). Fix the transaction build; a retry cannot help.",
  },
  FEE_TOO_SMALL: {
    nodeCode: "FeeTooSmallUTxO",
    triage: "fix-build",
    retryable: false,
    hint:
      "Raise the fee to at least minFeeConstant + minFeeCoefficient × txSize (exact shortfall reported). Rebuild with the corrected fee.",
  },
  OUTPUT_TOO_SMALL: {
    nodeCode: null,
    triage: "fix-build",
    retryable: false,
    hint:
      "Every output must carry min-ADA: (160 + serialized output bytes) × coinsPerUTxOByte + constant (CIP-55). Add ADA to the flagged output(s) or shrink them (fewer assets, no inline datum), then rebuild.",
  },
  OUTSIDE_VALIDITY_INTERVAL: {
    nodeCode: "OutsideValidityIntervalUTxO",
    triage: "rebuild",
    retryable: false,
    hint:
      "The validity window does not cover the current slot. Rebuild with a fresh TTL / validity-start.",
  },
  NO_COLLATERAL_INPUTS: {
    nodeCode: "NoCollateralInputs",
    triage: "fix-build",
    retryable: false,
    hint:
      "A transaction with directly-witnessed Plutus scripts must include collateral inputs. Add UTxOs (not script-locked) as collateral.",
  },
  INSUFFICIENT_COLLATERAL: {
    nodeCode: "InsufficientCollateral",
    triage: "fix-build",
    retryable: false,
    hint:
      "Collateral must total at least fee × collateralPercentage / 100. Add or replace collateral inputs.",
  },
  TOTAL_COLLATERAL_MISMATCH: {
    nodeCode: "IncorrectTotalCollateralField",
    triage: "fix-build",
    retryable: false,
    hint: "The total_collateral field must equal the sum of the collateral inputs.",
  },
  COLLATERAL_INPUT_LIMIT: {
    nodeCode: null,
    triage: "fix-build",
    retryable: false,
    hint: "Too many collateral inputs (max_collateral_inputs). Consolidate collateral.",
  },
  MISSING_REQUIRED_SIGNERS: {
    nodeCode: null,
    triage: "fix-build",
    retryable: false,
    hint:
      "Every required signer must be present in the witness set. Add the missing signature(s) — or remove the requirement if unintended.",
  },
  SCRIPT_DATA_HASH_MISMATCH: {
    nodeCode: "PPViewHashesDontMatch",
    triage: "fix-build",
    retryable: false,
    hint:
      "The body's script_data_hash does not match the redeemers/datums/cost-models. Rebuild so the hash is recomputed against current protocol parameters — a stale cost model is the classic cause.",
  },
  TX_TOO_LARGE: {
    nodeCode: null,
    triage: "fix-build",
    retryable: false,
    hint: "The transaction exceeds max_transaction_size. Split it or drop reference scripts/inputs.",
  },
  DUPLICATE_INPUTS: {
    nodeCode: null,
    triage: "fix-build",
    retryable: false,
    hint: "Inputs must be unique.",
  },
  INPUT_ORDER: {
    nodeCode: null,
    triage: "fix-build",
    retryable: false,
    hint: "Inputs must be in canonical order (by transaction id, then index).",
  },
  EX_UNITS_EXCEEDED: {
    nodeCode: null,
    triage: "fix-script",
    retryable: false,
    hint:
      "Total execution units exceed the protocol limit for one transaction. Optimize the validator or split the work.",
  },
  SCRIPT_EVALUATION_FAILED: {
    nodeCode: null,
    triage: "fix-script",
    retryable: false,
    hint:
      "The ledger refused the transaction during script evaluation. Debug the validator (datum/redeemer/logic) — step-through debugging: cardano-debug-mcp; deterministic reproduction: a local devnet.",
  },
  STRUCTURAL_CBOR_INVALID: {
    nodeCode: null,
    triage: "fix-build",
    retryable: false,
    hint: "The bytes are not a decodable Cardano transaction. Check the CBOR/hex you passed.",
  },
  /** Phase-2 only: historical tx whose ledger context can't be rebuilt keylessly. */
  EVALUATION_CONTEXT_UNAVAILABLE: {
    nodeCode: null,
    triage: "none",
    retryable: false,
    hint:
      "The transaction was already submitted: keyless APIs can't reconstruct its full ledger context (spent inputs + inline datums — Ogmios 3010/3110/3111 family). Execution-unit checks need a devnet (yaci-devkit up) or a full-node/Ogmios evaluator; phase-1 static checks still apply via `explain`.",
  },
};

export function tax(code: string): TaxonomyEntry {
  const entry = TAXONOMY[code];
  if (!entry) throw new Error(`unknown finding code: ${code}`);
  return entry;
}

/** Build a Finding from a taxonomy code + a concrete message. */
export function finding(
  code: string,
  message: string,
  fieldPath?: string,
): import("./types.js").Finding {
  const t = tax(code);
  return {
    code,
    nodeCode: t.nodeCode,
    message,
    hint: t.hint,
    retryable: t.retryable,
    triage: t.triage,
    ...(fieldPath ? { fieldPath } : {}),
  };
}