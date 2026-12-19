/**
 * Optional Blockfrost-compatible provider client (key required) — used only for:
 *  - CBOR-by-hash fallback when Koios /tx_cbor coverage is empty
 *  - mempool pending checks in `status` (Koios has no mempool endpoint)
 *
 * ⚠ blockfrost.io IS SHUTTING DOWN (official announcement, Dec 1 2026): maintenance
 * mode since then; Preview closed Dec 15 2026; Preprod+IPFS close Dec 30 2026;
 * Mainnet closes Jan 31 2027. Recommended successor: **Demeter by TxPipe** — a
 * Blockfrost-compatible REST API (same paths/params/response bodies, `project_id`
 * auth) served by Dolos, with a free tier (5 req/s, ~430k req/day):
 *   https://{cardano-mainnet|cardano-preprod|cardano-preview}.blockfrost-m1.dmtr.host/api/v0
 * Demeter's official docs DO serve /mempool/{hash} and /utils/txs/evaluate (some
 * press claims said otherwise — official docs win). Documented Demeter caveats:
 * just-submitted txs can answer 404 on /mempool/{hash} for a few seconds (poll,
 * don't trust one read); /txs/{hash} indexing can lag up to ten minutes; IPFS,
 * webhooks and /metrics are not served.
 *
 * Default base = Demeter. Legacy blockfrost.io keys (valid until Jan 31 2027) or any
 * other Blockfrost-compatible host: pass --provider-base / TX_DOCTOR_PROVIDER_BASE.
 * Key via --blockfrost or BLOCKFROST_PROJECT_ID. Never required for core paths.
 */
import type { Network } from "./types.js";

// Host pattern per official Demeter docs: https://{cardano-mainnet|cardano-preprod|cardano-preview}.blockfrost-m1.dmtr.host/api/v0
const DEMETER_BASES: Record<Network, string> = {
  mainnet: "https://cardano-mainnet.blockfrost-m1.dmtr.host/api/v0",
  preprod: "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0",
  preview: "https://cardano-preview.blockfrost-m1.dmtr.host/api/v0",
};

export const LEGACY_BLOCKFROST_BASES: Record<Network, string> = {
  mainnet: "https://cardano-mainnet.blockfrost.io/api/v0",
  preprod: "https://cardano-preprod.blockfrost.io/api/v0",
  preview: "https://cardano-preview.blockfrost.io/api/v0",
};

const TIMEOUT_MS = 20_000;
const HEX = /^[0-9a-fA-F]+$/;

/** Official Blockfrost shutdown dates (announcement, 2026-12-01). */
const CLOSED_ON: Record<Network, string> = {
  preview: "2026-12-15",
  preprod: "2026-12-30",
  mainnet: "2027-01-31",
};

export class BlockfrostClient {
  constructor(
    private readonly network: Network,
    private readonly key: string,
    private readonly base: string = DEMETER_BASES[network],
  ) {}

  private async get(path: string): Promise<Response> {
    try {
      return await fetch(this.base + path, {
        headers: { project_id: this.key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new Error(
        `Provider request failed: ${e instanceof Error ? e.message : String(e)}. ` +
          `If pointing at a legacy blockfrost.io base: note blockfrost.io ${this.network} closed ` +
          `${CLOSED_ON[this.network]} (announcement 2026-12-01); the default provider is Demeter and ` +
          `keyless paths never contact either host.`,
      );
    }
  }

  /** Shutdown-aware hint for HTTP 410 Gone (closed networks answer this). */
  private shutdownHint(status: number): string {
    if (status === 410) {
      return (
        ` — blockfrost.io ${this.network} closed on ${CLOSED_ON[this.network]} (HTTP 410 Gone; ` +
        "announcement 2026-12-01). Use the default Demeter provider (no flag) or a live " +
        "Blockfrost-compatible --provider-base; keyless paths never contact either host."
      );
    }
    return "";
  }

  private authHint(status: number): string {
    if (status === 401 || status === 403) {
      return (
        " — key rejected: this client defaults to Demeter (the Blockfrost successor, " +
        "console.demeter.run). A legacy blockfrost.io key works only until 2027-01-31 and " +
        `needs --provider-base ${LEGACY_BLOCKFROST_BASES[this.network]}`
      );
    }
    return "";
  }

  /** Raw CBOR hex for a tx hash; null when the provider has no record (404).
   *  Defends against both hex-text and raw-bytes response encodings. */
  async txCbor(hash: string): Promise<string | null> {
    const r = await this.get(`/txs/${hash}/cbor`);
    if (r.status === 404) return null;
    if (!r.ok) {
      throw new Error(
        `Provider /txs/${hash}/cbor -> HTTP ${r.status}${this.authHint(r.status)}${this.shutdownHint(r.status)}`,
      );
    }
    // The response is either a hex string (Blockfrost convention) or raw CBOR
    // bytes. Read as bytes FIRST: if they decode as clean UTF-8 that is pure
    // hex, that IS the hex payload; otherwise the bytes are binary and get
    // hex-encoded. (The previous text()-then-latin1 approach corrupted real
    // binary payloads — UTF-8 decoding is lossy for bytes > 0x7F.)
    const bytes = Buffer.from(await r.arrayBuffer());
    const asText = bytes.toString("utf8").trim();
    if (HEX.test(asText) && asText.length % 2 === 0) return asText.toLowerCase();
    return bytes.length > 0 ? bytes.toString("hex") : null;
  }

  /** true while the tx is in the provider's mempool view (HTTP 200); false once it
   *  left the view (HTTP 404). Caveat (Demeter docs): just-submitted txs can answer
   *  404 for a few seconds — poll rather than trusting a single read. */
  async mempoolPending(hash: string): Promise<boolean> {
    const r = await this.get(`/mempool/${hash}`);
    if (r.status === 404) return false;
    if (!r.ok) {
      throw new Error(
        `Provider /mempool/${hash} -> HTTP ${r.status}${this.authHint(r.status)}${this.shutdownHint(r.status)}`,
      );
    }
    return true;
  }
}