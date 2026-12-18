/** Shared types for cardano-tx-doctor. */

export type Network = "mainnet" | "preprod" | "preview";

export const NETWORKS: readonly Network[] = ["mainnet", "preprod", "preview"];

export type Triage =
  | "retry"
  | "retry-wait"
  | "rebuild"
  | "fix-build"
  | "fix-script"
  | "none";

/** A single phase-1 (static pre-check) finding. */
export interface Finding {
  /** Our stable code (agents/CI branch on this). */
  code: string;
  /** The ledger/node error name this maps to, or null for structural checks the node
   *  reports differently or that we could not verify against a live rejection yet. */
  nodeCode: string | null;
  message: string;
  hint: string;
  retryable: boolean;
  triage: Triage;
  fieldPath?: string;
}

export interface Amount {
  coin: bigint;
  multiasset?: Record<string, Record<string, bigint>>;
}

export interface TxRef {
  txId: string;
  index: number;
  /** "txId#index" — the Koios/Blockfrost UTxO reference form. */
  ref: string;
}

export interface TxOutput {
  address: string;
  amount: Amount;
}

export interface RedeemerInfo {
  tag: string;
  index: number;
  mem: bigint;
  steps: bigint;
}

/** Normalized transaction model (plain data — rules run on this, offline). */
export interface DecodedTx {
  hex: string;
  hash: string;
  sizeBytes: number;
  fee: bigint;
  ttl?: bigint;
  validityStart?: bigint;
  inputs: TxRef[];
  referenceInputs: TxRef[];
  collateral: TxRef[];
  /** The collateral-return OUTPUT as the prototype models it ({address, amount}) — not a ref.
   *  Ledger relation (verified live against confirmed fixture 9dd985d0…):
   *  total_collateral = Σ(collateral inputs) − Σ(collateral return coins). */
  collateralReturn?: TxOutput;
  totalCollateral?: bigint;
  outputs: TxOutput[];
  mint?: Record<string, Record<string, bigint>>;
  withdrawals?: Record<string, bigint>;
  /** True when body fields we don't model (certificates, votes, proposals, …) are
   *  present; the balance rule then skips itself and reports a note. */
  hasComplexFields: boolean;
  requiredSigners?: string[];
  scriptDataHash?: string;
  /** Plutus script versions directly witnessed (e.g. [3]). */
  plutusScriptVersions: number[];
  hasNativeScripts: boolean;
  /** Key hashes derived from the witness set's vkeys. */
  vkeyHashes: string[];
  redeemers: RedeemerInfo[];
  isPrototypeValid?: boolean;
}

export interface ProtocolParams {
  minFeeA: bigint;
  minFeeB: bigint;
  maxTxSize: number;
  minUtxoConstant: bigint;
  minUtxoCoefficient: bigint;
  collateralPercentage: number;
  maxCollateralInputs: number;
  maxExUnitsPerTx: { mem: bigint; cpu: bigint };
  costModels: {
    plutusV1?: number[];
    plutusV2?: number[];
    plutusV3?: number[];
  };
  refScriptFee?: { base: number; range: number; multiplier: number };
}

export interface TxInfoRow {
  tx_hash: string;
  block_hash?: string;
  block_height?: number;
  epoch_no?: number;
  absolute_slot?: number;
  tx_timestamp?: number;
  tx_size?: number;
  fee?: string;
  [k: string]: unknown;
}

/** The verdict contract (§5.6 of SPEC.md) — stable JSON for agents/CI. */
export interface Verdict {
  /** "ok" = the tool ran; "error" = the tool itself broke (exit 2). */
  status: "ok" | "error";
  command: "status" | "explain" | "evaluate";
  network: Network;
  /** "pass" | "fail" | "unknown" (exit 0 / 1 / 1). */
  result: "pass" | "fail" | "unknown";
  tx?: { hash?: string; sizeBytes?: number; fee?: string };
  phase1?: {
    kind: "static-precheck";
    checked: boolean;
    findings: Finding[];
    notes?: string[];
  };
  phase2?: {
    kind: "node-verified";
    evaluated: boolean;
    /** True when the tx is already submitted (spent inputs) and Ogmios needed a
     *  reconstructed additionalUtxoSet — budget checks may be unavailable (§7.6). */
    historical?: boolean;
    budgets?: { validator: string; mem: string; cpu: string }[];
    totals?: { mem: string; cpu: string; withinLimits: boolean };
    errors?: { message: string; kind?: string }[];
  };
  lifecycle?: {
    state: "confirmed" | "not-on-chain" | "pending-mempool" | "unknown";
    blockHeight?: number;
    epoch?: number;
    time?: string;
    confirmations?: number;
    mempool?: "pending" | "gone" | "unknown-no-key" | "provider-error";
    notes?: string[];
  };
  triage: Triage;
  suggestedCommands?: string[];
  error?: string;
}