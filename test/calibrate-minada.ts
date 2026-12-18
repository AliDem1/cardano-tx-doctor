/**
 * min-ADA calibration & verification against LIVE mainnet data (SPEC §7.7).
 *
 * Samples recent blocks → tx outputs → keeps plain ADA-only outputs (no assets, no
 * datum, no script — the case our encoder reproduces exactly) → encodes each via
 * transactionOutputPrototypeToCardano().toCbor() → asserts
 *     coin ≥ minUtxoDepositConstant + (160 + size) × minUtxoDepositCoefficient
 * for every sampled output. Zero violations on real chain data = encoder + formula
 * verified (a confirmed output can never violate the ledger's own rule).
 *
 * Run: npx tsx test/calibrate-minada.ts   (read-only, keyless, ~1-2 min)
 */
import * as cst from "@meshsdk/core-cst";
import { KoiosClient } from "../src/koios.js";
import { minUtxoLovelace } from "../src/minada.js";

interface TxUtxosRow {
  tx_hash?: string;
  inputs?: unknown[];
  outputs?: {
    tx_hash?: string;
    tx_index?: number;
    value?: string;
    asset_list?: unknown[];
    payment_addr?: { bech32?: string };
  }[];
}
interface UtxoInfoRow {
  tx_hash?: string;
  tx_index?: number;
  address?: string;
  value?: string;
  [k: string]: unknown;
}

const MAX_BLOCKS = 40;
const MAX_TXS_PER_BLOCK = 12;

async function main(): Promise<void> {
  const koios = new KoiosClient("mainnet");
  const params = await koios.protocolParams();
  console.log(
    `params: minUtxoConstant=${params.minUtxoConstant} minUtxoCoefficient=${params.minUtxoCoefficient} (mainnet, live)`,
  );

  const blocks = (await koios.blocks()).filter((b) => b.tx_count > 0).slice(0, MAX_BLOCKS);
  console.log(`sampling ${blocks.length} mainnet blocks with txs…`);

  // 1. collect candidate plain-output refs from tx_utxos (asset_list empty)
  const candidates: { ref: string }[] = [];
  for (const b of blocks) {
    const txs = (await koios.blockTxs(b.hash)) as { tx_hash: string }[];
    const hashes = txs.slice(0, MAX_TXS_PER_BLOCK).map((t) => t.tx_hash);
    if (hashes.length === 0) continue;
    const rows = (await koios["txUtxos"](hashes)) as TxUtxosRow[];
    for (const row of rows ?? []) {
      for (const o of row.outputs ?? []) {
        const plain = Array.isArray(o.asset_list) ? o.asset_list.length === 0 : true;
        if (plain && o.tx_hash && o.tx_index !== undefined && o.value) {
          candidates.push({ ref: `${o.tx_hash}#${o.tx_index}` });
        }
      }
    }
  }
  console.log(`plain-output candidates: ${candidates.length}`);

  // 2. batch utxo_info: keeps only rows that are still unspent AND carry no
  //    datum/script fields (our encoder reproduces the plain-output encoding exactly)
  const refs = candidates.map((c) => c.ref);
  const infoRows = (await koios.utxoInfo(refs)) as UtxoInfoRow[];
  const interesting = (infoRows ?? []).filter((row) => {
    if (!row.address || !row.value) return false;
    return !Object.keys(row).some((k) => /datum|script/i.test(k) && row[k] !== null && row[k] !== undefined && row[k] !== false);
  });
  console.log(`unspent plain outputs (no datum/script): ${interesting.length}`);

  // 3. encode + verify the formula on every sample
  let violations = 0;
  let minMargin = Infinity;
  let minMarginSample = "";
  const sizesSeen = new Set<number>();
  for (const row of interesting) {
    const coin = BigInt(String(row.value));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const csl = (cst.transactionOutputPrototypeToCardano as any)({
      address: row.address,
      amount: { coin: String(row.value) },
    });
    const size = BigInt(csl.toCbor().length / 2);
    sizesSeen.add(Number(size));
    const need = minUtxoLovelace(size, params);
    const margin = coin - need;
    if (margin < minMargin) {
      minMargin = margin;
      minMarginSample = `size=${size} coin=${coin} need=${need}`;
    }
    if (coin < need) {
      violations++;
      console.log(`VIOLATION ${row.tx_hash}#${row.tx_index}: coin=${coin} need=${need} (size=${size})`);
    }
  }

  console.log("");
  console.log(`samples verified:      ${interesting.length}`);
  console.log(`distinct output sizes: ${[...sizesSeen].sort((a, b) => a - b).join(", ")}`);
  console.log(`violations:            ${violations}`);
  console.log(`tightest margin:       ${minMargin} lovelace (${minMarginSample})`);
  console.log(
    violations === 0
      ? "RESULT: min-ADA formula + output encoder VERIFIED against live mainnet UTxO data"
      : "RESULT: FORMULA/ENCODER MISMATCH — investigate before shipping",
  );
  process.exit(violations === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("calibration failed:", e instanceof Error ? e.message : e);
  process.exit(2);
});