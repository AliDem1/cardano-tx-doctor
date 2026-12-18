/**
 * Optional Blockfrost client (free-tier key) — only used for:
 *  - CBOR-by-hash fallback when Koios coverage is empty (Koios /tx_cbor is partial)
 *  - mempool pending checks in `status` (Koios has no mempool endpoint)
 * Endpoints: GET /txs/{hash}/cbor, GET /mempool/{hash} (200 = pending, 404 = gone).
 * Key via --blockfrost or BLOCKFROST_PROJECT_ID. Never required for core paths.
 */
import type { Network } from "./types.js";

const BASES: Record<Network, string> = {
  mainnet: "https://cardano-mainnet.blockfrost.io/api/v0",
  preprod: "https://cardano-preprod.blockfrost.io/api/v0",
  preview: "https://cardano-preview.blockfrost.io/api/v0",
};

const TIMEOUT_MS = 20_000;
const HEX = /^[0-9a-fA-F]+$/;

export class BlockfrostClient {
  constructor(
    private readonly network: Network,
    private readonly key: string,
    private readonly base: string = BASES[network],
  ) {}

  private async get(path: string): Promise<Response> {
    return fetch(this.base + path, {
      headers: { project_id: this.key },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  /** Raw CBOR hex for a tx hash; null when Blockfrost has no record (404).
   *  Defends against both hex-text and raw-bytes response encodings. */
  async txCbor(hash: string): Promise<string | null> {
    const r = await this.get(`/txs/${hash}/cbor`);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Blockfrost /txs/${hash}/cbor -> HTTP ${r.status}`);
    const text = (await r.text()).trim();
    if (HEX.test(text) && text.length % 2 === 0) return text.toLowerCase();
    // Raw bytes response: convert to hex.
    const buf = Buffer.from(text, "binary");
    return buf.length > 0 ? buf.toString("hex") : null;
  }

  /** true while the tx is in the mempool (HTTP 200); false once it left (HTTP 404). */
  async mempoolPending(hash: string): Promise<boolean> {
    const r = await this.get(`/mempool/${hash}`);
    if (r.status === 404) return false;
    if (!r.ok) throw new Error(`Blockfrost /mempool/${hash} -> HTTP ${r.status}`);
    return true;
  }
}