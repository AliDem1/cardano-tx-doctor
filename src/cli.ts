#!/usr/bin/env node
/**
 * cardano-tx-doctor CLI (SPEC §5.1): status | explain | evaluate.
 * Read-only by design: no submission endpoints, no key/mnemonic inputs (CBOR/hash only).
 * Exit codes: 0 = pass/confirmed · 1 = findings/verdict fail/unknown · 2 = tool error.
 */
import { Command } from "commander";
import * as fs from "node:fs";
import { BlockfrostClient } from "./blockfrost.js";
import { DecodeError, decodeTx, outputSizes, recomputeScriptDataHash } from "./decode.js";
import { runPhase2, type AdditionalUtxoSet } from "./evaluate.js";
import { runStatus } from "./forensics.js";
import { KoiosClient } from "./koios.js";
import { renderHuman, renderJson, exitCode } from "./report.js";
import { runPhase1 } from "./rules.js";
import { loadState, refsInCurrentSet } from "./state.js";
import { finding } from "./taxonomy.js";
import { NETWORKS, type DecodedTx, type Network, type TxInfoRow, type Verdict } from "./types.js";

const HEX64 = /^[0-9a-fA-F]{64}$/;
const HEX = /^[0-9a-fA-F]+$/;

class ToolError extends Error {}

interface Source {
  hex: string;
  hash?: string;
}

function makeBlockfrost(network: Network, keyOpt?: string, baseOpt?: string): BlockfrostClient | undefined {
  const key = keyOpt ?? process.env.BLOCKFROST_PROJECT_ID;
  const base = baseOpt ?? process.env.TX_DOCTOR_PROVIDER_BASE;
  return key ? new BlockfrostClient(network, key, base) : undefined;
}

async function resolveSource(
  arg: string,
  koios: KoiosClient,
  bf?: BlockfrostClient,
): Promise<Source> {
  if (fs.existsSync(arg) && fs.statSync(arg).isFile()) {
    const hex = fs.readFileSync(arg, "utf8").trim();
    if (!HEX.test(hex) || hex.length < 64) {
      throw new ToolError(`file ${arg} does not contain plausible transaction hex`);
    }
    return { hex: hex.toLowerCase() };
  }
  if (HEX64.test(arg)) {
    const hash = arg.toLowerCase();
    const m = await koios.txCbor([hash]);
    let hex = m.get(hash);
    if (!hex && bf) {
      try {
        hex = (await bf.txCbor(hash)) ?? undefined;
      } catch {
        /* fall through to the error below */
      }
    }
    if (!hex) {
      throw new ToolError(
        `CBOR not available for ${hash} — Koios /tx_cbor coverage is partial` +
          `${bf ? " and the provider had no record either" : "; pass --blockfrost <key> (Demeter free tier by default) for the provider fallback"}` +
          ". Pass the CBOR hex or a file containing it instead.",
      );
    }
    return { hex: hex.toLowerCase(), hash };
  }
  if (HEX.test(arg) && arg.length >= 64) return { hex: arg.toLowerCase() };
  throw new ToolError("unrecognized source: expected a 64-char tx hash, CBOR hex, or a path to a hex file");
}

function errorVerdict(command: Verdict["command"], network: Network, message: string): Verdict {
  return { status: "error", command, network, result: "unknown", triage: "none", error: message };
}

async function cmdStatus(hash: string, opts: { network: Network; json?: boolean; blockfrost?: string; providerBase?: string }): Promise<Verdict> {
  if (!HEX64.test(hash)) throw new ToolError("status expects a 64-char transaction hash");
  const koios = new KoiosClient(opts.network);
  const bf = makeBlockfrost(opts.network, opts.blockfrost, opts.providerBase);
  return runStatus(
    {
      txInfo: (hs) => koios.txInfo(hs),
      txStatus: (hs) => koios.txStatus(hs),
      mempoolPending: bf ? (h) => bf.mempoolPending(h) : undefined,
    },
    hash.toLowerCase(),
    opts.network,
  );
}

async function cmdExplain(sourceArg: string, opts: { network: Network; json?: boolean; blockfrost?: string; providerBase?: string }): Promise<Verdict> {
  const koios = new KoiosClient(opts.network);
  const bf = makeBlockfrost(opts.network, opts.blockfrost, opts.providerBase);
  const src = await resolveSource(sourceArg, koios, bf);

  let tx: DecodedTx;
  try {
    tx = decodeTx(src.hex);
  } catch (e) {
    if (e instanceof DecodeError) {
      const f = finding("STRUCTURAL_CBOR_INVALID", e.message.replace(/^not a decodable Cardano transaction:\s*/, ""));
      return {
        status: "ok",
        command: "explain",
        network: opts.network,
        result: "fail",
        triage: f.triage,
        phase1: { kind: "static-precheck", checked: false, findings: [f] },
      };
    }
    throw e;
  }

  const [params, state] = await Promise.all([koios.protocolParams(), loadState(tx, koios)]);
  const sizes = outputSizes(src.hex);

  // Inclusion cross-reference + node-measured size. Koios tx_size is the ledger's
  // fee basis (the /tx_cbor length runs exactly 1 byte larger — a storage artifact
  // that false-positived exact-minimum-fee txs; verified over 125 confirmed txs).
  const hash = src.hash ?? tx.hash;
  let infoRow: TxInfoRow | undefined;
  if (hash && HEX64.test(hash)) {
    try {
      infoRow = (await koios.txInfo([hash]))?.[0];
    } catch {
      /* inclusion check is best-effort */
    }
  }
  const nodeSizeBytes = infoRow && typeof infoRow.tx_size === "number" ? infoRow.tx_size : undefined;

  const { findings, notes } = runPhase1(
    tx,
    state,
    params,
    sizes,
    () => recomputeScriptDataHash(src.hex, params),
    nodeSizeBytes,
  );

  let lifecycle: Verdict["lifecycle"];
  const allNotes = [...notes];
  if (infoRow && infoRow.block_height !== undefined) {
    lifecycle = {
      state: "confirmed",
      blockHeight: infoRow.block_height,
      epoch: infoRow.epoch_no,
      time: infoRow.tx_timestamp ? new Date(Number(infoRow.tx_timestamp) * 1000).toISOString() : undefined,
    };
    allNotes.push(
      "this transaction is ALREADY ON-CHAIN — 'spent input' / expiry findings are expected for confirmed transactions (its own inputs are consumed by it). Explain answers: 'would this submit cleanly right now?'",
    );
  }

  const result = findings.length === 0 ? "pass" : "fail";
  const triage = findings[0]?.triage ?? "none";
  const suggested: string[] = [];
  if (tx.plutusScriptVersions.length > 0 || tx.redeemers.length > 0) {
    suggested.push(`cardano-tx-doctor evaluate ${sourceArg} --network ${opts.network}  (node-verified phase-2)`);
  }
  if (findings.some((f) => f.code === "BAD_INPUTS_UTXO") && !lifecycle) {
    suggested.push("re-read fresh UTxOs and rebuild with your SDK, then re-run explain");
  }
  return {
    status: "ok",
    command: "explain",
    network: opts.network,
    result,
    tx: { hash: hash || undefined, sizeBytes: nodeSizeBytes ?? tx.sizeBytes, fee: String(tx.fee) },
    phase1: { kind: "static-precheck", checked: true, findings, ...(allNotes.length ? { notes: allNotes } : {}) },
    ...(lifecycle ? { lifecycle } : {}),
    triage,
    suggestedCommands: suggested,
  };
}

async function cmdEvaluate(sourceArg: string, opts: { network: Network; json?: boolean; blockfrost?: string; providerBase?: string }): Promise<Verdict> {
  const koios = new KoiosClient(opts.network);
  const bf = makeBlockfrost(opts.network, opts.blockfrost, opts.providerBase);
  const src = await resolveSource(sourceArg, koios, bf);
  const params = await koios.protocolParams();

  let txMeta: Verdict["tx"];
  let tx: DecodedTx | undefined;
  try {
    tx = decodeTx(src.hex);
    txMeta = { hash: src.hash ?? tx.hash ?? undefined, sizeBytes: tx.sizeBytes, fee: String(tx.fee) };
  } catch {
    /* evaluate works on raw CBOR even if our decoder struggles; the node decides */
  }

  // Historical detection (SPEC §7.6): when the tx's inputs are already spent, the
  // keyless ledger context can't be fully reconstructed (inline datums etc.).
  // Provide a best-effort additionalUtxoSet and mark the verdict historical.
  let additionalUtxoSet: AdditionalUtxoSet | undefined;
  let historical = false;
  if (tx && tx.inputs.length > 0) {
    const { current } = await refsInCurrentSet(tx.inputs.map((i) => i.ref), koios);
    if (tx.inputs.some((i) => !current.has(i.ref))) {
      historical = true;
      try {
        const txHash = tx.hash || src.hash;
        if (txHash) {
          interface CreatorInput {
            tx_hash?: string;
            tx_index?: number;
            value?: string;
            asset_list?: { policy_id: string; asset_name: string; quantity: string | number }[];
            payment_addr?: { bech32?: string };
          }
          const txRows = (await koios.txUtxos([txHash])) as { inputs?: CreatorInput[] }[];
          const byRef = new Map<string, CreatorInput>();
          for (const row of txRows?.[0]?.inputs ?? []) {
            if (row.tx_hash && row.tx_index !== undefined) byRef.set(`${row.tx_hash}#${row.tx_index}`, row);
          }
          const set: AdditionalUtxoSet = [];
          for (const i of tx.inputs) {
            const s = byRef.get(i.ref);
            if (!s?.payment_addr?.bech32 || s.value === undefined) continue;
            const value: Record<string, unknown> = { lovelace: Number(s.value) };
            const assets = s.asset_list ?? [];
            if (assets.length > 0) value.unit = assets.map((a) => [[a.policy_id, a.asset_name], Number(a.quantity)]);
            set.push([
              { transaction: { id: i.txId }, output: { index: i.index } },
              { address: s.payment_addr.bech32, value },
            ]);
          }
          if (set.length > 0) additionalUtxoSet = set;
        }
      } catch {
        /* best-effort */
      }
    }
  }

  const { phase2, result } = await runPhase2(koios, src.hex, params, { additionalUtxoSet, historical });
  const firstKind = phase2.errors?.[0]?.kind;
  const triage =
    result === "pass" || result === "unknown"
      ? ("none" as const)
      : firstKind === "BAD_INPUTS_UTXO"
        ? ("rebuild" as const)
        : firstKind === "STRUCTURAL_CBOR_INVALID"
          ? ("fix-build" as const)
          : ("fix-script" as const);
  const suggested: string[] = [];
  if (result === "fail" && firstKind === "BAD_INPUTS_UTXO") {
    suggested.push("re-read fresh UTxOs and rebuild, then re-run evaluate");
  }
  if (result === "unknown") {
    suggested.push(
      "budget checks for already-submitted txs need a devnet (yaci-devkit up) or a full-node/Ogmios evaluator — phase-1 static checks still apply via `explain`",
    );
  }
  return {
    status: "ok",
    command: "evaluate",
    network: opts.network,
    result,
    ...(txMeta ? { tx: txMeta } : {}),
    phase2,
    triage,
    suggestedCommands: suggested,
  };
}

function output(v: Verdict, json?: boolean): void {
  process.stdout.write((json ? renderJson(v) : renderHuman(v)) + "\n");
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("cardano-tx-doctor")
    .description(
      "Node-faithful Cardano transaction verdicts, lifecycle forensics & fix triage. Diagnoses; never moves funds.",
    )
    .version("0.1.0")
    .option("-n, --network <network>", `one of: ${NETWORKS.join(", ")}`, "mainnet")
    .option("--json", "machine-readable verdict JSON")
    .option(
      "--blockfrost <key>",
      "Blockfrost-compatible provider key (Demeter free tier by default — blockfrost.io closes 2027-01-31): enables mempool checks + CBOR-by-hash fallback",
    )
    .option(
      "--provider-base <url>",
      "Base URL override for the provider (default: Demeter; e.g. a legacy blockfrost.io host until 2027-01-31)",
    );

  const networkOf = (opts: { network: string }): Network => {
    if (!NETWORKS.includes(opts.network as Network)) {
      throw new ToolError(`--network must be one of: ${NETWORKS.join(", ")}`);
    }
    return opts.network as Network;
  };

  program
    .command("status <txHash>")
    .description("Where did this transaction go? confirmed / pending / dropped + recovery advice")
    .action(async (hash: string, _opts, cmd) => {
      const opts = cmd.optsWithGlobals();
      let network: Network = "mainnet";
      try {
        network = networkOf(opts); // inside try: invalid --network must yield a verdict JSON, not a raw fatal
        const v = await cmdStatus(hash, { network, json: opts.json, blockfrost: opts.blockfrost, providerBase: opts.providerBase });
        output(v, opts.json);
        process.exitCode = exitCode(v);
      } catch (e) {
        fail("status", network, e, opts.json);
      }
    });

  program
    .command("explain <source>")
    .description("Why would/won't this transaction submit? phase-1 static checks with node-aligned codes + fix hints")
    .action(async (source: string, _opts, cmd) => {
      const opts = cmd.optsWithGlobals();
      let network: Network = "mainnet";
      try {
        network = networkOf(opts);
        const v = await cmdExplain(source, { network, json: opts.json, blockfrost: opts.blockfrost, providerBase: opts.providerBase });
        output(v, opts.json);
        process.exitCode = exitCode(v);
      } catch (e) {
        fail("explain", network, e, opts.json);
      }
    });

  program
    .command("evaluate <source>")
    .description("Node-verified phase-2: script execution budgets + errors via Koios → Ogmios (keyless)")
    .action(async (source: string, _opts, cmd) => {
      const opts = cmd.optsWithGlobals();
      let network: Network = "mainnet";
      try {
        network = networkOf(opts);
        const v = await cmdEvaluate(source, { network, json: opts.json, blockfrost: opts.blockfrost, providerBase: opts.providerBase });
        output(v, opts.json);
        process.exitCode = exitCode(v);
      } catch (e) {
        fail("evaluate", network, e, opts.json);
      }
    });

  function fail(command: Verdict["command"], network: Network, e: unknown, json: boolean | undefined): void {
    const message = e instanceof Error ? e.message : String(e);
    const v = errorVerdict(command, network, message);
    output(v, json);
    process.exitCode = 2;
  }

  await program.parseAsync(process.argv);
}

main().catch((e) => {
  process.stderr.write(`cardano-tx-doctor: fatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(2);
});