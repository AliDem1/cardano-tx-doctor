/**
 * Koios client — keyless REST + Ogmios JSON-RPC forwarding (SPEC §4, verified 2026-12-18).
 * Endpoint shapes pinned from koiosapi.yaml + live probes:
 *   POST /block_txs        {"_block_hashes": [...]}
 *   POST /tx_info          {"_tx_hashes": [...]}
 *   POST /tx_cbor          {"_tx_hashes": [...]}      -> partial coverage (rows only when CBOR stored)
 *   POST /tx_status        {"_tx_hashes": [...]}      -> num_confirmations
 *   POST /tx_utxos         {"_tx_hashes": [...]}      -> inputs/outputs of txs
 *   POST /utxo_info        {"_utxo_refs": ["hash#index", ...]}
 *   POST /address_utxos    {"_addresses": [...]}
 *   POST /address_txs      {"_addresses": [...]}
 *   GET  /epoch_params
 *   GET  /blocks           summarised recent blocks, latest first (verified: 1000 rows)
 *   POST /ogmios           {"jsonrpc":"2.0","method":"...","params":{...}}
 * Public tier is rate limited (HTTP 429) -> exponential backoff, per-run caching.
 * Public tier also caps request bodies at ~5120 bytes (HTTP 413 above it, verified
 * live 2026-12-18) -> array endpoints are chunked well below the cap.
 */
import type { Network, ProtocolParams, TxInfoRow } from "./types.js";

const BASES: Record<Network, string> = {
  mainnet: "https://api.koios.rest/api/v1",
  preprod: "https://preprod.koios.rest/api/v1",
  preview: "https://preview.koios.rest/api/v1",
};

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const BACKOFF_MS = [500, 1500, 4000];
const TIMEOUT_MS = 20_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** HTTP-level failure carrying the response body (Koios forwards Ogmios JSON-RPC
 *  errors as HTTP 4xx with the JSON body — callers need the full body to parse). */
export class KoiosHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = "KoiosHttpError";
  }
}

export class KoiosClient {
  readonly network: Network;
  private readonly base: string;
  private paramsCache?: ProtocolParams;
  private tipCache?: { abs_slot: bigint; block_height: number };

  constructor(network: Network, base?: string) {
    this.network = network;
    this.base = base ?? BASES[network];
  }

  private async request(path: string, body?: unknown): Promise<unknown> {
    let lastErr: unknown = "unknown";
    for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
      let res: Response;
      try {
        res = await fetch(this.base + path, {
          method: body === undefined ? "GET" : "POST",
          headers: body === undefined ? {} : { "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        lastErr = msg(e);
        if (attempt < BACKOFF_MS.length) {
          await sleep(BACKOFF_MS[attempt]);
          continue;
        }
        throw new Error(`Koios ${path} failed: ${lastErr}`);
      }
      if (res.ok) return await res.json();
      const text = (await res.text().catch(() => "")).slice(0, 2000);
      if (RETRY_STATUSES.has(res.status) && attempt < BACKOFF_MS.length) {
        lastErr = `HTTP ${res.status}: ${text.slice(0, 200)}`;
        await sleep(BACKOFF_MS[attempt]);
        continue;
      }
      throw new KoiosHttpError(`Koios ${path} -> HTTP ${res.status}: ${text.slice(0, 200)}`, res.status, text);
    }
    throw new Error(`Koios ${path} failed: ${lastErr}`);
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    return this.request(path, body);
  }

  /** POST an array field in chunks that stay under Koios's ~5120-byte body cap. */
  private async postChunked<T>(path: string, key: string, items: string[], chunkSize: number): Promise<T[]> {
    const out: T[] = [];
    for (let i = 0; i < items.length; i += chunkSize) {
      const part = (await this.post(path, { [key]: items.slice(i, i + chunkSize) })) as T[];
      if (Array.isArray(part)) out.push(...part);
    }
    return out;
  }

  /** Ogmios JSON-RPC forwarding. This tool ONLY calls read/evaluation methods
   *  (queryNetwork/*, queryLedgerState/*, evaluateTransaction) — it never calls
   *  submitTransaction or any state-changing method (read-only by design).
   *  Koios forwards Ogmios JSON-RPC ERRORS as HTTP 4xx with the JSON body (verified live:
   *  evaluateTransaction failures arrive as HTTP 400 + {"error":{…}}) — those are parsed
   *  back into normal JSON-RPC responses so callers can classify them. */
  async ogmios(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      return (await this.request("/ogmios", {
        jsonrpc: "2.0",
        method,
        ...(params ? { params } : {}),
      })) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof KoiosHttpError && e.body) {
        try {
          const parsed = JSON.parse(e.body) as Record<string, unknown>;
          if (parsed && parsed.jsonrpc === "2.0") return parsed;
        } catch {
          /* not JSON-RPC — rethrow */
        }
      }
      throw e;
    }
  }

  async tip(): Promise<{ abs_slot: bigint; block_height: number }> {
    if (this.tipCache) return this.tipCache;
    const rows = (await this.request("/tip")) as { abs_slot: number; block_height: number }[];
    if (!Array.isArray(rows) || rows.length === 0) throw new Error("Koios /tip returned no rows");
    this.tipCache = { abs_slot: BigInt(rows[0].abs_slot), block_height: rows[0].block_height };
    return this.tipCache;
  }

  /** Current protocol parameters via Ogmios forwarding, normalized (SPEC §5.2). */
  async protocolParams(): Promise<ProtocolParams> {
    if (this.paramsCache) return this.paramsCache;
    const r = (await this.ogmios("queryLedgerState/protocolParameters")) as {
      result?: Record<string, any>;
      error?: unknown;
    };
    if (r.error) throw new Error(`ogmios protocolParameters error: ${JSON.stringify(r.error).slice(0, 200)}`);
    this.paramsCache = normalizeParams(r.result ?? {});
    return this.paramsCache;
  }

  txInfo(hashes: string[]): Promise<TxInfoRow[]> {
    return this.postChunked<TxInfoRow>("/tx_info", "_tx_hashes", hashes, 40);
  }

  /** Raw CBOR by hash — partial coverage by design; empty result = not stored. */
  async txCbor(hashes: string[]): Promise<Map<string, string>> {
    const rows = await this.postChunked<{ tx_hash: string; cbor?: string }>("/tx_cbor", "_tx_hashes", hashes, 40);
    const map = new Map<string, string>();
    for (const row of rows ?? []) if (row?.tx_hash && row.cbor) map.set(row.tx_hash, row.cbor);
    return map;
  }

  async txStatus(hashes: string[]): Promise<Map<string, number>> {
    const rows = await this.postChunked<{ tx_hash: string; num_confirmations?: number }>("/tx_status", "_tx_hashes", hashes, 40);
    const map = new Map<string, number>();
    for (const row of rows ?? []) if (row?.tx_hash) map.set(row.tx_hash, Number(row.num_confirmations ?? 0));
    return map;
  }

  txUtxos(hashes: string[]): Promise<unknown[]> {
    return this.postChunked<unknown>("/tx_utxos", "_tx_hashes", hashes, 25);
  }

  /** UTxO set for references ("hash#index"). Missing refs = not in the current UTxO set. */
  utxoInfo(refs: string[]): Promise<unknown[]> {
    if (refs.length === 0) return Promise.resolve([]);
    return this.postChunked<unknown>("/utxo_info", "_utxo_refs", refs, 40);
  }

  addressUtxos(addresses: string[]): Promise<unknown[]> {
    return this.postChunked<unknown>("/address_utxos", "_addresses", addresses, 25);
  }

  addressTxs(addresses: string[]): Promise<unknown[]> {
    return this.postChunked<unknown>("/address_txs", "_addresses", addresses, 25);
  }

  /** GET /blocks — summarised recent blocks, latest first (verified: 1000 rows). */
  blocks(): Promise<{ hash: string; block_height: number; tx_count: number }[]> {
    return this.request("/blocks") as Promise<{
      hash: string;
      block_height: number;
      tx_count: number;
    }[]>;
  }

  blockTxs(blockHash: string): Promise<unknown[]> {
    return this.post("/block_txs", { _block_hashes: [blockHash] }) as Promise<unknown[]>;
  }
}

/** Normalize the Ogmios Conway protocolParameters payload into our ProtocolParams. */
export function normalizeParams(r: Record<string, any>): ProtocolParams {
  const need = (v: unknown, name: string): any => {
    if (v === undefined || v === null) throw new Error(`protocolParameters: missing field ${name}`);
    return v;
  };
  const lovelace = (v: any, name: string): bigint => BigInt(String(need(v?.ada?.lovelace ?? v, name)));
  const cm = r.plutusCostModels ?? {};
  return {
    minFeeA: BigInt(String(need(r.minFeeCoefficient, "minFeeCoefficient"))),
    minFeeB: lovelace(r.minFeeConstant, "minFeeConstant"),
    maxTxSize: Number(need(r.maxTransactionSize?.bytes ?? r.maxTransactionSize, "maxTransactionSize")),
    minUtxoConstant: lovelace(r.minUtxoDepositConstant, "minUtxoDepositConstant"),
    minUtxoCoefficient: BigInt(String(need(r.minUtxoDepositCoefficient, "minUtxoDepositCoefficient"))),
    collateralPercentage: Number(need(r.collateralPercentage, "collateralPercentage")),
    maxCollateralInputs: Number(need(r.maxCollateralInputs, "maxCollateralInputs")),
    maxExUnitsPerTx: {
      mem: BigInt(String(need(r.maxExecutionUnitsPerTransaction?.memory, "maxExecutionUnitsPerTransaction.memory"))),
      cpu: BigInt(String(need(r.maxExecutionUnitsPerTransaction?.cpu, "maxExecutionUnitsPerTransaction.cpu"))),
    },
    costModels: {
      plutusV1: Array.isArray(cm["plutus:v1"]) ? cm["plutus:v1"].map(Number) : undefined,
      plutusV2: Array.isArray(cm["plutus:v2"]) ? cm["plutus:v2"].map(Number) : undefined,
      plutusV3: Array.isArray(cm["plutus:v3"]) ? cm["plutus:v3"].map(Number) : undefined,
    },
    refScriptFee: r.minFeeReferenceScripts
      ? {
          base: Number(r.minFeeReferenceScripts.base),
          range: Number(r.minFeeReferenceScripts.range),
          multiplier: Number(r.minFeeReferenceScripts.multiplier),
        }
      : undefined,
  };
}