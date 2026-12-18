# cardano-tx-doctor — SPEC

Node-faithful transaction verdicts, lifecycle forensics & fix triage for Cardano.
CLI-first, keyless where possible, agent-ready JSON. **Diagnoses; never moves funds.**

**Status: planning complete.** All major technical bets verified live against Koios
(mainnet/preprod/preview) on 2026-12-18 — evidence in §4, open items in §7.
Awaiting GO for MVP scaffold.

## 1. Problem

Cardano transactions fail opaquely, and there is no keyless, node-faithful way to
answer "why?" and "what now?":

- [Intersect DX audit](https://github.com/IntersectMBO/developer-experience/issues/200) P0 gap #5: "Debugging on-chain failures has no coverage" — opaque errors, no diagnostic path.
- [2025 State of the Developer Ecosystem survey](https://cardano-foundation.github.io/state-of-the-developer-ecosystem/2025): "Smart contract debugging, testing, and verification tools are underdeveloped."
- [cardano-cli #1216](https://github.com/IntersectMBO/cardano-cli/issues/1216) (open since 2025): users request structured/JSON errors; the failure path still renders raw Haskell `Show` dumps (confirmed still open in a May 2026 maintainer-side comment).
- Forum/StackExchange threads: pool operators and dApp devs stuck for days on `BadInputsUTxO`, `PPViewHashesDontMatch`, `FeeTooSmallUTxO` — "the cryptic errors bother me the most" ([forum](https://forum.cardano.org/t/transaction-fails-with-cardano-node/50441), [SE](https://cardano.stackexchange.com/questions/9715/how-to-resolve-this-transaction-submission-error-of-minttoken-with-mesh)).
- "Where did my tx go?": a submitted-but-unconfirmed tx cannot be classified pending/dropped/rolled-back/already-included with any keyless tool. The [portal's retryable-vs-fatal triage table](https://developers.cardano.org/docs/developers/curriculum/start-building/transaction-failures) is documented but unimplemented by tooling.
- Cross-chain proof the category is real and used: Tenderly — 4B+ simulated txs, 10M+ debugged, 50% of top-100 DeFi protocols, ships an MCP server; Solana — native `simulateTransaction` RPC. Cardano has no open equivalent for humans/CI.

## 2. Prior art & positioning (verified Dec 2026)

| Tool | What it does | Gap it leaves |
|---|---|---|
| [cardano-debug-mcp](https://github.com/cardananium/cardano-debug-mcp) (cardananium) | MCP server: tx_load/inspect/validate (phase 1+2), CEK step-debugging, decompilation, replay bundles. TS; npm 206 dl/mo; 1★. Engine: [cquisitor-lib](https://github.com/cardananium/cquisitor-lib) (Rust→WASM reimplementation). Recommended by Cardano Foundation AI-skills docs **with caveats** | MCP/agent-only — no human CLI or CI exit codes; reimplemented rules with documented false positives ("fails a few things the node accepts"), own error names (`ScriptDataHashMismatch` vs node's `PPViewHashesDontMatch`); devnet/chained txs → incomplete context |
| Mesh 2.0 [TxEmulator](https://meshjs.dev/apis/txbuilder/testing) / TxTester / typed build errors (1k dl/mo) | Build-time typed errors, in-test emulation, snapshot seeding | Only covers txs **you build with Mesh, inside your tests** — not post-hoc diagnosis of real-world txs |
| [utxray](https://github.com/cauu/utxray) | Agent-first contract quality gate | Rust, 0★, stale (last push Jul 2026) |
| SwiftCardanoTxValidator | 15 phase-1 rules + hints, structured errors | Swift-only |
| Blockfrost/Demeter `/utils/txs/evaluate`, `/mempool/{hash}` | Hosted evaluation + mempool checks | Requires registered/paid key; raw API — no explanations, triage, or CLI |
| Ogmios (BYO node) | `evaluateTransaction`, node-accurate submit errors | Requires running a node |

**Our lane (complementary, not competing):** a human + CI **CLI** for **post-hoc diagnosis of
real transactions** (CBOR file/paste or hash), with **node-aligned error codes**, **node-faithful
phase-2 evaluation via Koios→Ogmios forwarding (keyless — verified §4)**, and **lifecycle
forensics + retryable/fatal triage** per the official portal table. Read-only safety posture
(§5.8). Deep script stepping/decompilation stays cquisitor's lane; build-time checks stay the
SDKs' lane. We can also serve as the node-faithful cross-check the CF skills docs say
cardano-debug-mcp lacks.

## 3. Goals / Non-goals

**Goals (MVP)**
1. `status <hash>` — included (block/epoch/time/confirmations) vs not-found; input-consumption forensics ("your inputs were spent by tx X" → already-included / replaced verdicts); recovery advice.
2. `explain <cbor|file|hash>` — phase-1 static suite with node-aligned codes, exact shortfalls (fee, min-ADA, value), plain-English hints, retryable/fatal triage.
3. `evaluate <cbor|hash>` — node-faithful phase-2 via Koios→Ogmios `evaluateTransaction`: per-validator budgets vs protocol limits, script errors.
4. `--json` everywhere + stable exit codes (CI/agents).
5. Keyless-first on mainnet/preprod/preview; optional Blockfrost key only for mempool + CBOR-by-hash fallback.
6. Zero wallet access, zero submission — the tool never sees keys.

**Non-goals (MVP)**
- CEK stepping / decompilation (cquisitor's lane), tx building/signing (SDKs' lane),
  submitting txs, dashboard/UI, mainnet-fork environments, multi-node/rollback scenarios.

## 4. Verified facts (probed live 2026-12-18 unless noted)

| Fact | Evidence |
|---|---|
| Koios keyless REST, 3 networks: `api.koios.rest` (mainnet), `preprod.koios.rest`, `preview.koios.rest`; `GET /api/v1/tip` → `[{hash, epoch_no, era:"Conway", abs_slot, block_height, block_time}]` | live probes ×3, HTTP 200 |
| Koios POST body shapes: `/block_txs`, `/block_tx_cbor` → `{"_block_hashes":[…]}`; `/tx_info`, `/tx_cbor`, `/tx_status`, `/tx_utxos` → `{"_tx_hashes":[…]}`; `/address_utxos` → `{"_addresses":[…]}`; `/epoch_params` GET (`?_epoch_no=`) | koiosapi.yaml requestBodies + live 200s |
| `/tx_info` → `tx_hash, block_hash, block_height, epoch_no, epoch_slot, absolute_slot, tx_timestamp, tx_block_index, tx_size, total_output, fee, …` | live: tx `402133b2…dc0ad`, mainnet height 14344648 |
| `/tx_status` → `num_confirmations` (0 for a tx in the tip block) | live |
| `/tx_utxos` → `inputs[{value, tx_hash, tx_index, asset_list, payment_addr.bech32}]` + outputs | live |
| `/address_utxos` → current UTxO set `{tx_hash, tx_index, address, value, payment_cred}` — enables input-resolution checks | live |
| `/epoch_params` → `min_fee_a=44, min_fee_b=155381, max_tx_size=16384`, era Conway, protocol 11.0.0 | live |
| `POST /api/v1/ogmios` forwards Ogmios v6 JSON-RPC **keyless**: `queryNetwork/tip` ✓; `queryLedgerState/protocolParameters` → Conway params: `minFeeCoefficient=44`, `minFeeConstant=155381` lovelace, `minUtxoDepositCoefficient=4310`, `minUtxoDepositConstant=0`, `maxTransactionSize=16384`, `minFeeReferenceScripts={base:15, range:25600, multiplier:1.2}`, `plutusCostModels` | live probes |
| `/ogmios evaluateTransaction` is forwarded keyless; malformed CBOR → structured era-aware error (per-era messages: conway/babbage/alonzo/dijkstra) — a real Ogmios v6 backend, i.e. **node-faithful evaluation without running a node** | live probe (junk CBOR `84a400808080f5f5`) |
| ⚠ `/tx_cbor` returned `200 []` for the probed mainnet tx — CBOR-by-hash availability unproven. Fallbacks: Blockfrost free-key `/txs/{hash}/cbor`, or user-provided CBOR (primary UX). Open item §7.5 | live probe |
| Koios has **no mempool endpoint** (yaml grep) → pending-vs-dropped classification needs a Blockfrost-compatible provider (free key; `/mempool/{hash}`: 200 = pending, 404 = gone — per Demeter docs) | koiosapi.yaml + demeter.run docs |
| Old Koios `.xyz` hostnames are dead (DNS failure) — use `.rest` | live DNS probes |
| npm name `cardano-tx-doctor` **available** (registry 404) | live probe |
| Dep versions (latest, 2026-12-18): `@meshsdk/core-cst` 2.0.1 (112k dl/mo; deps: scalus ^1.5.0, @cardano-sdk/core 0.47.1, @harmoniclabs/cbor+uplc+plutus-data, blakejs, bech32); `scalus` 64.8k dl/mo; `commander` 15.1.0; `tsx` 4.23.16; `typescript` latest 7.1.2 (we pin the proven ^5.5 combo — §6.6) | npm registry + api.npmjs.org |
| Mesh 2.0.1 (2026-12-02): typed build errors (`OUTPUT_BELOW_MIN_COIN`, `FEE_TOO_LOW`…), TxPlan recovery, TxEmulator w/ provider-snapshot seeding, offline Scalus evaluation, x402 | [GitHub release notes](https://github.com/MeshJS/mesh/releases/tag/v2.0.0) |
| cardano-debug-mcp: Node ≥20, `npm i -g @cardananium/cardano-debug-mcp`, MCP tools `tx_load/tx_inspect/tx_validate/tx_redeemer/tx_add_witnesses/bundle_export/debug_open/debug_run`; cquisitor-lib exports `cborToJson/validateCddl/decode`; CF docs caveats (reimplemented rules, false positives, own error names, experimental) | GitHub README + CF skills page |
| Portal failure taxonomy: two-phase model; submit-time codes `BadInputsUTxO`, `OutsideValidityIntervalUTxO`, `ValueNotConservedUTxO`, `FeeTooSmallUTxO`, script failure; retryable-vs-fatal table; "a resubmission returning BadInputsUTxO can mean it already succeeded" | [developers.cardano.org](https://developers.cardano.org/docs/developers/curriculum/start-building/transaction-failures) |
| Demand signals: cardano-cli #1216 (open; failure path = raw `Show` dump), audit P0 #5, 2025 survey, forum/SE threads (§1) | links above |
| Cross-chain proof: Tenderly 4B+ sims / 10M+ debugs / 50% of top-100 DeFi / MCP server; Solana native `simulateTransaction` | tenderly.co, docs.tenderly.co, solana.com |

## 5. Design

### 5.1 Commands & output contract

```
cardano-tx-doctor status   <txHash>  [--network mainnet|preprod|preview] [--json] [--blockfrost <key>]
cardano-tx-doctor explain  <cborHex|file.cbor|txHash> [--network …] [--json] [--blockfrost <key>]
cardano-tx-doctor evaluate <cborHex|file.cbor|txHash> [--network …] [--json] [--blockfrost <key>]
```

- Human-readable table by default; `--json` emits the verdict contract (§5.6) for agents/CI.
- Exit codes: `0` = pass/confirmed · `1` = findings / verdict fail · `2` = tool error.
- `--network` defaults to `mainnet`; per-network Koios base URL (§4).
- Optional `--blockfrost <key>` (free tier) enables: CBOR-by-hash fallback (§7.5) and mempool pending checks. Never required for core paths.

### 5.2 Files / architecture

```
src/cli.ts        commander entry: status | explain | evaluate; option parsing; exit codes
src/koios.ts      keyless client: tip, block_txs, tx_info, tx_cbor, tx_status, tx_utxos,
                  utxo_info, address_utxos, epoch_params, ogmios() forwarder;
                  429 exponential backoff (≤3), timeouts, per-run caching of tip+params
src/blockfrost.ts optional keyed client: /txs/{hash}/cbor, /mempool/{hash} (only when key given)
src/decode.ts     @meshsdk/core-cst: CBOR → tx model (inputs, outputs, fee, ttl, witnesses,
                  redeemers, datums, scripts, cost models, reference scripts), tx id, tx size
src/rules.ts      phase-1 static checks — pure functions: (tx, state, params) → findings[]
src/minada.ts     min-UTxO formula w/ calibrated constants (§7.7)
src/evaluate.ts   Koios→Ogmios evaluateTransaction; budget-vs-limit comparison; error mapping
src/forensics.ts  status verdicts: inclusion, input-consumption cross-reference, triage
src/taxonomy.ts   single source of truth: code ↔ node name ↔ plain English ↔ hint ↔ retryable
src/report.ts     human table + JSON rendering
test/             node:test unit tests (pure rules/taxonomy/minada/forensics) + live smoke script (read-only)
```

No Koios SDK dependency — hand-rolled fetch client (~150 lines), shapes pinned in §4.
KISS: one HTTP concern per module; rules are pure (testable offline); I/O at the edges.

### 5.3 Phase-1 rule suite (node-aligned codes)

Each check emits `{code, nodeCode, message, hint, retryable, fieldPath?}`:

| Check | Node code | Computation (params from §4, keyless) |
|---|---|---|
| Input resolution | `BadInputsUTxO` | every input present in current UTxO set (`/utxo_info` by ref; `/address_utxos` fallback); if spent → forensics: who consumed it (§5.5) |
| Value conservation | `ValueNotConservedUTxO` | Σinputs + Σwithdrawals == Σoutputs + fee + Σdeposits (Conway: stake/pool reg deposits, proposal deposits); report exact delta |
| Fee sufficiency | `FeeTooSmallUTxO` | fee ≥ minFeeConstant + minFeeCoefficient × txSize (+ reference-scripts surcharge when applicable — formula verification §7.12); report exact shortfall |
| Min-ADA per output | `OutputTooSmallUTxO` | minAda(output) vs lovelace — calibrated formula (§7.7); report per-output shortfall |
| Validity window | `OutsideValidityIntervalUTxO` | ttl vs tip `abs_slot`; report slots expired |
| Collateral (script txs) | `InsufficientCollateral` / `NoCollateralInputs` | collateral inputs present? Σcollateral ≥ fee × collateralPercentage (param verification §7.9) |
| Required signers | `MissingRequiredSigners` | Conway `required_signers` ⊆ vkey/script witnesses |
| Script data hash | `PPViewHashesDontMatch` | recompute Blake2b-256(redeemers ‖ datums ‖ cost-model views) via core-cst/@harmoniclabs/cbor vs body field — the #1 SE pain point |
| Tx size | `MaxTxSizeExceeded` | cbor size ≤ maxTransactionSize (16384) |
| Structure | `DuplicateInputs`, `NonCanonicalOrder` | unique inputs; canonical input ordering; collateral/input disjointness |

Findings are **static pre-checks** and are labelled as such; anything the node can verify
directly goes through §5.4 and is labelled **node-verified** (§6.4 — never confuse the two).

### 5.4 Phase-2 strategy (node-faithful, keyless)

Primary: `POST {koios}/api/v1/ogmios` → `evaluateTransaction` with the tx CBOR (verified
forwarding §4). Returns per-validator `{purpose, index, budget{mem, cpu}}` or structured
evaluation errors from the real Ogmios/ledger stack. We compare budgets against protocol
limits and map errors into the taxonomy.
Fallbacks (documented, ordered): BYO Ogmios URL (`--ogmios ws/http://…`) → Demeter/Blockfrost
`/utils/txs/evaluate` (keyed) → Yaci devnet Store (`/api/v1/utils/txs/evaluate`, contention-lab
pattern) for devnets.
Optional V2: offline cross-check via `scalus` (64.8k dl/mo, already a core-cst dependency) —
two independent engines agreeing raises verdict confidence.

### 5.5 Status forensics (`status`)

1. `/tx_info` — on-chain? block/height/epoch/slot/timestamp/size/fee.
2. `/tx_status` — `num_confirmations`.
3. Input-consumption cross-reference: for each input of the tx (from `/tx_utxos`), is it still
   in the UTxO set? Consumed **by this tx** → "included". Consumed **by another tx** →
   "replaced/contended — spent by `<hash>`" (the contention signature; links to
   contention-lab for measuring races). Best-effort reverse lookup via `/address_txs`.
4. Not found + optional Blockfrost key → `/mempool/{hash}`: 200 = **pending**, 404 = **gone**
   (dropped/never-arrived/expired). Without a key: report "not on-chain; mempool visibility
   requires a free Blockfrost key" + triage advice.
5. Triage verdict from §5.7 table (e.g., resubmitted tx returning `BadInputsUTxO` after a
   timeout → "check the chain first — it may have succeeded; your inputs were consumed").

### 5.6 Verdict JSON contract (agents/CI)

utxray-style `status`/`result` separation (tool broke vs verdict failed), but with
**node-aligned codes** (cquisitor's documented weakness):

```json
{
  "status": "ok",                      // ok = tool ran; error = tool broke (exit 2)
  "result": "fail",                    // pass | fail | unknown (exit 0/1)
  "network": "mainnet",
  "tx": { "hash": "…", "size": 720, "fee": "18728" },
  "phase1": { "kind": "static-precheck", "findings": [
    { "code": "BAD_INPUTS_UTXO", "nodeCode": "BadInputsUTxO",
      "message": "Input 402133b2…#1 is already spent",
      "hint": "Re-read fresh UTxOs and rebuild — a blind retry resubmits doomed bytes",
      "retryable": false, "fieldPath": "inputs[1]" } ] },
  "phase2": { "kind": "node-verified", "evaluated": true,
    "budgets": [ { "validator": "spend:0", "mem": 5236222, "cpu": 1212353 } ], "errors": [] },
  "lifecycle": { "state": "not-on-chain", "mempool": "unknown-no-key" },
  "triage": "rebuild",                 // retry | rebuild | fix-build | fix-script | already-included | unknown
  "suggestedCommands": [ "cardano-tx-doctor explain ./tx.cbor --json" ]
}
```

### 5.7 Triage table (from the official portal, implemented as data)

| Failure | Retry unchanged? | Verdict / action |
|---|---|---|
| Network timeout / provider error | Yes | `retry` — backoff, resubmit |
| Mempool full (congestion) | Yes | `retry` — wait blocks, resubmit |
| `BadInputsUTxO` (stale/contended) | No | `rebuild` — re-read fresh UTxOs; check chain first (may have succeeded) |
| `OutsideValidityIntervalUTxO` | No | `rebuild` — new validity window |
| `ValueNotConserved` / `FeeTooSmall` | No | `fix-build` |
| Below min-ADA / too large / insufficient funds | No | `fix-build` — fix inputs/consolidate |
| Script failure (phase 2) | No | `fix-script` — collateral already consumed; reproduce on devnet |

### 5.8 Safety posture

Read-only by construction: no submission endpoints, no key/mnemonic inputs (CBOR/hash only),
no wallet code paths. "The doctor diagnoses; it never operates on your wallet." This is a
deliberate differentiator for agent adoption (an agent can be pointed at it without custody risk).

## 6. Risk register

1. **`/tx_cbor` emptiness** (§4 ⚠) → explain-from-hash may need Blockfrost key; CBOR file/paste stays the primary UX. Resolve in §7.5 before MVP freeze.
2. **Koios public-tier rate limits** (429 documented; CF docs note "rate limited") → exponential backoff ≤3, per-run caching (tip/params), batch endpoints, document optional keys.
3. **min-ADA formula uncalibrated** → empirical fit against live UTxO sets (§7.7); both param sources keyless.
4. **Static-check false positives** (cquisitor's documented failure mode) → verdicts always labelled `static-precheck` vs `node-verified`; hints quote node codes; we never claim a node verdict without the node path.
5. **Taxonomy/era drift** → pin to Conway (current era on all 3 networks, §4); golden fixtures + CI; taxonomy module is single-source.
6. **Toolchain churn** (TypeScript latest is 7.1.2 native) → start with contention-lab's proven combo (`typescript ^5.5.0`, `tsx ^4.x`, Node ≥20.8; local Node v22.19.0 verified); TS-7 upgrade is a later, smoke-tested task.
7. **Scope creep / overlap** → hard non-goals (§3); README states complementary positioning; MVP discipline (3 commands).
8. **Single-provider dependency (Koios)** → provider abstraction in `koios.ts`; Blockfrost fallback path; devnet (Yaci) mode in V2.

## 7. Verification checklist

1. ✅ Koios keyless reachability, all 3 networks (tip probed) — 2026-12-18
2. ✅ Endpoint shapes + sample responses (§4) — 2026-12-18
3. ✅ Ogmios forwarding: protocolParameters, tip, evaluateTransaction (structured error on junk) — 2026-12-18
4. ✅ npm name availability + dependency versions/downloads (§4) — 2026-12-18
5. ⬜ `/tx_cbor` coverage: probe N txs (incl. script txs, preprod/preview); if persistently empty → lock CBOR-file UX + Blockfrost-key path, update README
6. ⬜ `evaluateTransaction` happy path: real script tx on preprod → budgets returned; error mapping validated
7. ⬜ min-ADA calibration: fetch live outputs, compute CBOR sizes via core-cst, fit constant/coefficient, cross-check known thresholds
8. ⬜ Scaffold smoke: `npm install`, `tsc --noEmit`, `tsx src/cli.ts --help`, exit codes 0/1/2
9. ⬜ Unit tests green (node:test): rules, taxonomy, minada, forensics, report (pure fns)
10. ⬜ Live smoke (read-only): status/explain/evaluate vs real mainnet+preprod+preview txs; golden JSON fixtures committed
11. ⬜ Yaci devnet E2E in CI (contention-lab workflow pattern: push → GH Actions → devkit up → run commands → publish results issue)
12. ⬜ Fee formula w/ reference scripts (`minFeeReferenceScripts` surcharge) validated against a reference-script tx
13. ⬜ Conway params for collateral checks (`collateralPercentage` etc.) confirmed in ogmios protocolParameters payload (probe was truncated at 900 chars)

## 8. Phase plan

- **MVP (next):** scaffold + `status` + `explain` + `evaluate`, keyless-first, JSON + exit codes, unit + live tests, README. One command at a time, verified against live networks (§7.5–10, 13).
- **V2:** mempool/pending via optional Blockfrost key; `watch` mode (poll until lifecycle terminal); offline scalus cross-check; devnet mode (Yaci/Ogmios direct); CI golden-fixture suite.
- **V3:** thin MCP wrapper reusing the same commands (verdicts/status — complements cardano-debug-mcp's deep debugging); agent-skill file for Cardano Dev Skills; submit listing to developers.cardano.org tools page.
- **Contribution paths (optional, separate):** error-taxonomy alignment PR to cardano-debug-mcp (node codes vs their own names); min-ADA helper upstream to Mesh if welcomed.

## 9. Ecosystem positioning & distribution

- Complements: cardano-debug-mcp/cquisitor (deep script debugging), Mesh 2.0 (build-time), Yaci (devnets), contention-lab (population-level contention measurement; we do single-tx verdicts + forensics).
- Differentiators: keyless node-faithful phase-2 (unique — verified), node-aligned codes, lifecycle forensics + triage, human/CI CLI + agent JSON, read-only safety.
- Distribution: npm (`cardano-tx-doctor`, name verified available), MCP registries (V3), Cardano portal tools listing, Dev Skills inclusion, dev.to/Reddit launch post, Mesh/Yaci docs cross-links.
- Honest expectations: Cardano dev audience ≈ 15–30k (Mesh 36k + Evolution 23k dl/mo, overlapping). This is ecosystem impact + portfolio, not a business. utxray's 0★ and cardano-debug-mcp's 206 dl/mo show distribution matters as much as quality.

## License

MIT (planned).