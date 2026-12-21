# cardano-tx-doctor — SPEC

Node-faithful transaction verdicts, lifecycle forensics & fix triage for Cardano.
CLI-first, keyless where possible, agent-ready JSON. **Diagnoses; never moves funds.**

**Status: MVP verified end-to-end (2026-12-18, full re-verification 2026-12-21)** — 67/67 offline unit tests,
29/29 live smoke checks (mainnet/preprod/preview), 19/19 stress/robustness checks,
a 14/14 real-world verification round (random fresh mainnet tx through all commands,
verdicts cross-checked against raw Koios via an independent HTTP stack, crafted
fee-manipulated tx firing FEE_TOO_SMALL/VALUE_NOT_CONSERVED with hand-verified exact
numbers), min-ADA formula verified against 660 live mainnet outputs across repeated
runs (0 violations). Evidence in §4; checklist results in §7.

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
| Demeter (Blockfrost-compatible) `/utils/txs/evaluate`, `/mempool/{hash}` | Hosted evaluation + mempool checks | Requires a provider account (Demeter free tier: 5 req/s, ~430k/day); raw API — no explanations, triage, or CLI. Note: blockfrost.io itself shuts down Jan 31 2027 |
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
5. Keyless-first on mainnet/preprod/preview; optional Blockfrost-compatible provider key (Demeter by default) only for mempool + CBOR-by-hash fallback.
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
| ⚠ `/tx_cbor` returned `200 []` for the probed mainnet tx — CBOR-by-hash availability unproven. Fallbacks: provider free-key `/txs/{hash}/cbor` (Demeter by default), or user-provided CBOR (primary UX). Open item §7.5 | live probe |
| Koios has **no mempool endpoint** (yaml grep) → pending-vs-dropped classification needs a Blockfrost-compatible provider (free key; `/mempool/{hash}`: 200 = pending, 404 = gone — per Demeter docs) | koiosapi.yaml + demeter.run docs |
| **blockfrost.io IS SHUTTING DOWN** (official announcement Dec 1 2026): maintenance mode since; Preview closed **Dec 15 2026** (live-verified: legacy preview host answers **410 Gone**); Preprod+IPFS close **Dec 30 2026** (live: 403, still up); Mainnet closes **Jan 31 2027**. Recommended successor: **Demeter by TxPipe** — Blockfrost-compatible API on Dolos (`https://cardano-{mainnet,preprod,preview}.blockfrost-m1.dmtr.host/api/v0`, `project_id` auth; all three hosts live-verified answering 401 without a key). Free tier 5 req/s ~430k/day. Official docs DO serve `/mempool/{hash}` + `/utils/txs/evaluate` (a press report claimed no mempool route — official docs win); caveats: just-submitted txs can 404 on mempool for seconds (poll); `/txs/{hash}` indexing lags up to 10 min; IPFS/webhooks/metrics not served. **Impact on this tool: none on core (Koios-keyless); optional paths re-pointed to Demeter with `--provider-base` legacy override.** | blog.blockfrost.io + demeter.run/docs/blockfrost (official) + live curl checks 2026-12-18 |
| Old Koios `.xyz` hostnames are dead (DNS failure) — use `.rest` | live DNS probes |
| npm name `cardano-tx-doctor` **available** (registry 404) | live probe |
| Dep versions (latest, 2026-12-18): `@meshsdk/core-cst` 2.0.1 (112k dl/mo; deps: scalus ^1.5.0, @cardano-sdk/core 0.47.1, @harmoniclabs/cbor+uplc+plutus-data, blakejs, bech32); `scalus` 64.8k dl/mo; `commander` 15.1.0; `tsx` 4.23.16; `typescript` latest 7.1.2 (we pin the proven ^5.5 combo — §6.6) | npm registry + api.npmjs.org |
| Mesh 2.0.1 (2026-12-02): typed build errors (`OUTPUT_BELOW_MIN_COIN`, `FEE_TOO_LOW`…), TxPlan recovery, TxEmulator w/ provider-snapshot seeding, offline Scalus evaluation, x402 | [GitHub release notes](https://github.com/MeshJS/mesh/releases/tag/v2.0.0) |
| cardano-debug-mcp: Node ≥20, `npm i -g @cardananium/cardano-debug-mcp`, MCP tools `tx_load/tx_inspect/tx_validate/tx_redeemer/tx_add_witnesses/bundle_export/debug_open/debug_run`; cquisitor-lib exports `cborToJson/validateCddl/decode`; CF docs caveats (reimplemented rules, false positives, own error names, experimental) | GitHub README + CF skills page |
| Portal failure taxonomy: two-phase model; submit-time codes `BadInputsUTxO`, `OutsideValidityIntervalUTxO`, `ValueNotConservedUTxO`, `FeeTooSmallUTxO`, script failure; retryable-vs-fatal table; "a resubmission returning BadInputsUTxO can mean it already succeeded" | [developers.cardano.org](https://developers.cardano.org/docs/developers/curriculum/start-building/transaction-failures) |
| Demand signals: cardano-cli #1216 (open; failure path = raw `Show` dump), audit P0 #5, 2025 survey, forum/SE threads (§1) | links above |
| Cross-chain proof: Tenderly 4B+ sims / 10M+ debugs / 50% of top-100 DeFi / MCP server; Solana native `simulateTransaction` | tenderly.co, docs.tenderly.co, solana.com |
| **Koios `/utxo_info` returns OUTPUT INFO for ANY valid ref — including already-spent ones.** It is NOT a current-UTxO-set filter; true membership must come from `/address_utxos`. (Using it as a membership filter silently disabled the BadInputsUTxO rule — caught by the live smoke suite, fixed.) | live probe + smoke failure 2026-12-18 |
| Koios `/ogmios` forwards Ogmios JSON-RPC **errors as HTTP 4xx with the JSON body** (evaluateTransaction failures arrive as HTTP 400 + `{"error":{"code":3010,…}}`) — client parses the body back into a JSON-RPC response | live probe |
| Koios public tier caps request bodies at ~5120 bytes (HTTP 413) → array endpoints chunked (40 hashes / 25 addresses) | live 413 + koiosapi.yaml |
| `GET /blocks` → up to 1000 summarised rows, latest first (hash, block_height, tx_count) | live probe |
| Ed25519 key hash = **BLAKE2b with 28-byte output (BLAKE2b-224) directly** — NOT blake2b-256 truncated (different digest; BLAKE2b mixes output length into init). Verified: blake2b-224(vkey) === the tx's on-chain required signer. @cardano-sdk's `Ed25519PublicKey.hash()` needs native sodium (crashes in plain Node) → blakejs used | live fixture verification |
| Canonical Plutus script hash = `PlutusV3Script.fromCbor(witnessHex).hash()` (CSL) === input address script credential (enterprise/script addresses) | live fixture verification |
| Prototype `collateral_return` is an **OUTPUT** (`{address, amount}`), not a ref; ledger relation `total_collateral = Σ(collateral) − Σ(collateral return coins)` verified exactly on the fixture (5698273 − 5221700 = 476573) | live fixture verification |
| Ogmios `additionalUtxoSet` = `[[{transaction:{id},output:{index}}, {address,value}]]` (schema-accepted); historical script-tx evaluation still fails 3110 ("extraneous redeemers") because inline datums need JSON-form representation (CBOR-hex datum variants rejected) → §7.6 resolution | live probes + ogmios.dev docs/changelog |
| Mesh wrapper quirks: `Transaction.fromCbor().body()/.witnessSet()` use camelCase accessors; output-wrapper `toCore()` returns a plain object — use `toCbor().length/2` for exact output bytes | live exploration |
| Koios `tx_size` (tx_info) vs `/tx_cbor` length: the CBOR length runs exactly **+1 byte** on **125/125** sampled confirmed mainnet txs (storage artifact). `tx_size` is the ledger's fee basis — exact-minimum-fee txs satisfy `fee == minFeeB + minFeeA×tx_size` precisely; the tx_size rule flagged **0/125** vs **8/125** false positives from CBOR length → fee/size rules use `tx_size` when available (CBOR length for drafts) | live scan 2026-12-20 |
| @meshsdk/core-cst `transactionBodyToPrototype` emits EXACTLY: fee, inputs, outputs, ttl, validity_start_interval, certs, withdrawals, auxiliary_data_hash, mint, script_data_hash, collateral, required_signers, network_id, collateral_return, total_collateral, reference_inputs, voting_procedures, voting_proposals, current_treasury_value, donation (and throws on `guards`). Balance-complexity detection is a WHITELIST of these minus balance-affecting ones — the old guessed blacklist had missed `voting_proposals` and `current_treasury_value` | source reading + 50-tx preprod/preview prototype survey 2026-12-20 |
| 50 confirmed preprod+preview txs through the FULL phase-1 rule set (whitelist build): 0 false positives, 0 errors; observed body keys all balance-safe; `network_id` absent on all 51 txs surveyed (fixture incl.) | live sweep 2026-12-20 |
| Byron-era (legacy base58) addresses break core-cst's prototype conversion (`address().toBech32()` throws) — txs touching them were mis-reported as `STRUCTURAL_CBOR_INVALID`. `decodeTx`/`outputSizes` now fall back to direct `@cardano-sdk/core` (CSL) decoding on prototype failure (base58 addresses, same ledger-exact sizes); Byron bootstrap witnesses don't feed `vkeyHashes`. 3 of 40 confirmed mainnet txs carried Byron addresses — all decode cleanly via the fallback | live 40-tx mainnet sweep 2026-12-21 (0 decode errors, 0 false positives) |

## 5. Design

### 5.1 Commands & output contract

```
cardano-tx-doctor status   <txHash>  [--network mainnet|preprod|preview] [--json] [--blockfrost <key>] [--provider-base <url>]
cardano-tx-doctor explain  <cborHex|file.cbor|txHash> [--network …] [--json] [--blockfrost <key>] [--provider-base <url>]
cardano-tx-doctor evaluate <cborHex|file.cbor|txHash> [--network …] [--json] [--blockfrost <key>] [--provider-base <url>]
```

- Human-readable table by default; `--json` emits the verdict contract (§5.6) for agents/CI.
- Exit codes: `0` = pass/confirmed · `1` = findings / verdict fail · `2` = tool error.
- `--network` defaults to `mainnet`; per-network Koios base URL (§4).
- Optional `--blockfrost <key>` (Blockfrost-compatible provider — **Demeter free tier by default**; blockfrost.io closes 2027-01-31) enables: CBOR-by-hash fallback (§7.5) and mempool pending checks. `--provider-base <url>` overrides the host (legacy blockfrost.io keys until Jan 31 2027). Env equivalents `BLOCKFROST_PROJECT_ID` / `TX_DOCTOR_PROVIDER_BASE` (verified live: env key → Demeter 401 → `provider-error`; env base → Koios 404 → `gone`). Never required for core paths.

### 5.2 Files / architecture

```
src/cli.ts        commander entry: status | explain | evaluate; option parsing; exit codes
src/koios.ts      keyless client: tip, blocks, block_txs, tx_info, tx_cbor, tx_status,
                  tx_utxos, utxo_info, address_utxos, address_txs, protocolParams (via
                  ogmios), ogmios() forwarder; 429/5xx backoff (≤3), timeouts, per-run caching
src/blockfrost.ts optional keyed client (Demeter bases by default, --provider-base override): /txs/{hash}/cbor, /mempool/{hash} (only when key given)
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

| Check (our code) | `nodeCode` emitted | Computation (params from §4, keyless) |
|---|---|---|
| Input resolution (`BAD_INPUTS_UTXO`) | `BadInputsUTxO` | every input present in current UTxO set (`/utxo_info` by ref; `/address_utxos` fallback); if spent → forensics: who consumed it (§5.5) |
| Value conservation (`VALUE_NOT_CONSERVED`) | `ValueNotConservedUTxO` | ADA-only: Σinputs + Σwithdrawals == Σoutputs + fee — exact delta. SKIPS with an honest note when the body carries unmodeled balance-affecting fields (certs/deposits, votes, proposals, treasury/donation — balance-safe whitelist, §4) |
| Fee sufficiency (`FEE_TOO_SMALL`) | `FeeTooSmallUTxO` | fee ≥ minFeeConstant + minFeeCoefficient × txSize on the NODE-measured size (Koios `tx_size`; CBOR length only for drafts — §4); reference-scripts surcharge not modeled — explicit note when reference inputs are present (§7.12); exact shortfall |
| Min-ADA per output (`OUTPUT_TOO_SMALL`) | — (ledger name `OutputTooSmallUTxO` not rejection-verified) | minAda(output) vs lovelace — calibrated formula (§7.7); per-output shortfall |
| Validity window (`OUTSIDE_VALIDITY_INTERVAL`) | `OutsideValidityIntervalUTxO` | expires at slot ≥ ttl vs tip `abs_slot`; validity-start vs tip |
| Collateral (script txs) | `NoCollateralInputs` / `InsufficientCollateral` / `IncorrectTotalCollateralField` (`COLLATERAL_INPUT_LIMIT` unverified) | presence; Σcollateral ≥ ⌈fee × collateralPercentage/100⌉ (§7.13); count limit; `total_collateral = Σcollateral − Σreturn` (fixture-verified) |
| Required signers (`MISSING_REQUIRED_SIGNERS`) | — (not rejection-verified) | Conway `required_signers` ⊆ vkey witnesses (BLAKE2b-224 key hashes) |
| Script data hash (`SCRIPT_DATA_HASH_MISMATCH`) | `PPViewHashesDontMatch` | recompute Blake2b-256(redeemers ‖ datums ‖ cost-model views) via core-cst vs body field — byte-verified on fixture; the #1 SE pain point |
| Tx size (`TX_TOO_LARGE`) | — (not rejection-verified) | node-measured size ≤ maxTransactionSize |
| Structure (`DUPLICATE_INPUTS`) | — (not rejection-verified) | unique inputs. NOTE: an input-ORDERING check was removed 2026-12-20 — the ledger does not enforce ordering (live fuzzing: 8/120 confirmed txs false-flagged) |

`nodeCode` is emitted **only** where verified against real rejections (taxonomy.ts is the
single source of truth); "—" means the check is ours and ships `nodeCode: null`.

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

**Historical-tx limitation (§7.6, resolved by investigation):** already-submitted txs
can't be fully re-evaluated keylessly — spent inputs need `additionalUtxoSet`, and
script inputs carry inline datums that Ogmios requires in JSON form (CBOR-hex datum
variants rejected; 3110 "extraneous redeemers" otherwise). The CLI therefore detects
historical txs (spent inputs via current-set membership), supplies a best-effort
`additionalUtxoSet`, and returns an honest `unknown` / `EVALUATION_CONTEXT_UNAVAILABLE`
verdict instead of a misleading one. Draft txs (the endpoint's documented use case)
evaluate normally; budget happy-path verification moves to the V2 devnet CI suite
(Yaci Store evaluate endpoint, contention-lab workflow pattern).

### 5.5 Status forensics (`status`)

1. `/tx_info` — on-chain? block/height/epoch/slot/timestamp/size/fee.
2. `/tx_status` — `num_confirmations`.
3. Input-consumption cross-reference: for each input of the tx (from `/tx_utxos`), is it still
   in the UTxO set? Consumed **by this tx** → "included". Consumed **by another tx** →
   "replaced/contended — spent by `<hash>`" (the contention signature; links to
   contention-lab for measuring races). Best-effort reverse lookup via `/address_txs`.
4. Not found + optional provider key (Demeter by default) → `/mempool/{hash}`: 200 = **pending**,
   404 = **gone** (dropped/never-arrived/expired; caveat: just-submitted txs can read 404 for a
   few seconds — the note says to poll). Any other provider failure (401/429/5xx/network) →
   **provider-error** — never misreported as "gone" (bug found & fixed in the real-world round:
   a rejected key used to surface as a dropped-tx verdict). Without a key: report "not on-chain;
   mempool visibility requires a provider key" + triage advice.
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
  "tx": { "hash": "…", "sizeBytes": 2790, "fee": "317715" },
  "phase1": { "kind": "static-precheck", "findings": [
    { "code": "BAD_INPUTS_UTXO", "nodeCode": "BadInputsUTxO",
      "message": "Input 402133b2…#1 is already spent",
      "hint": "Re-read fresh UTxOs and rebuild — a blind retry resubmits doomed bytes",
      "retryable": false, "fieldPath": "inputs[1]" } ] },
  "phase2": { "kind": "node-verified", "evaluated": true,
    "budgets": [ { "validator": "spend:0", "mem": 5236222, "cpu": 1212353 } ], "errors": [] },
  "lifecycle": { "state": "not-on-chain", "mempool": "unknown-no-key" },
  "triage": "rebuild",                 // retry | retry-wait | rebuild | fix-build | fix-script | none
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

1. **`/tx_cbor` emptiness** (§4 ⚠) → explain-from-hash may need a provider key (Demeter); CBOR file/paste stays the primary UX. Resolved in §7.5.
2. **Koios public-tier rate limits** (429 documented; CF docs note "rate limited") → exponential backoff ≤3, per-run caching (tip/params), batch endpoints, document optional keys.
3. **min-ADA formula uncalibrated** → empirical fit against live UTxO sets (§7.7); both param sources keyless.
4. **Static-check false positives** (cquisitor's documented failure mode) → verdicts always labelled `static-precheck` vs `node-verified`; hints quote node codes; we never claim a node verdict without the node path.
5. **Taxonomy/era drift** → pin to Conway (current era on all 3 networks, §4); golden fixtures + CI; taxonomy module is single-source.
6. **Toolchain churn** (TypeScript latest is 7.1.2 native) → started on the proven combo (`typescript ^5.5.0`, `tsx ^4.x`, Node ≥20.8); **TS-7 upgrade adopted 2026-12-20** (dependabot #3): tsc 7.0.2 typecheck-clean, 65/65 units on Node 20.20.2 + 22.19.0, built-CLI live-verified, CI green.
7. **Scope creep / overlap** → hard non-goals (§3); README states complementary positioning; MVP discipline (3 commands).
8. **Single-provider dependency (Koios)** → provider abstraction in `koios.ts`; provider fallback path (Demeter); devnet (Yaci) mode in V2. (Blockfrost's shutdown validates this concern — Koios remains community-run; watch for similar announcements.)
9. **Provider row caps** → membership via `/address_utxos` is the only keyless current-set source. Probe 2026-12-18: a hot mainnet address (consolidation target of a 100-input tx) returned **373 UTxO rows** — no 100/250-row cap observed (non-round, PostgREST-style caps would show exact limits). Caps at higher row counts remain unprobed; if a BAD_INPUTS verdict looks implausible for a very busy address (exchange/pool wallets), verify on an explorer before acting.

## 7. Verification checklist

1. ✅ Koios keyless reachability, all 3 networks (tip probed) — 2026-12-18
2. ✅ Endpoint shapes + sample responses (§4) — 2026-12-18
3. ✅ Ogmios forwarding: protocolParameters, tip, evaluateTransaction (structured error on junk) — 2026-12-18
4. ✅ npm name availability + dependency versions/downloads (§4) — 2026-12-18
5. ✅ `/tx_cbor` coverage: works on all 3 networks but **partial** (some txs return no row) → CBOR-file/hex is the primary UX; provider-key fallback wired (`--blockfrost`, Demeter by default)
6. ✅/⚠ `evaluateTransaction`: forwarding verified keyless (structured errors, budgets schema); **historical-tx happy path NOT achievable keylessly** (inline-datum context, 3110) → honest `unknown` verdict shipped; budget happy-path deferred to V2 devnet CI (see §5.4)
7. ✅ min-ADA calibrated: CIP-55 formula `(160+size)×4310` verified on **660 live mainnet outputs across repeated runs (353 + 307), 0 violations** (sizes 37–88 B; tightest margin across runs: 930 lovelace at size 37 — a true boundary case) + worked-example vector (67 B → 978,370) + datum-aware encoding check (213 B with datum vs 74 B stripped)
8. ✅ Scaffold smoke: install, `tsc --noEmit` green, `--help`, exit codes 0/1/2 verified live
9. ✅ Unit tests: **67/67 green** (rules incl. TTL boundary + reference-inputs surcharge note, taxonomy, minada, decode, forensics incl. provider-error honesty, evaluate, state-membership, fee-manipulation regressions with exact hand-verified numbers + zero-findings positive control, provider-client encoding/hints via stubbed fetch, balance-whitelist regressions (voting_proposals/current_treasury_value/unknown-key ⇒ complex), Byron-era CSL-fallback decode regressions — offline, fixture-pinned)
10. ✅ Live smoke: **29/29 green** — status/explain/evaluate on **mainnet + preprod + preview**; phase-2 **success path verified live** (plain mainnet tx → evaluated, empty budgets, pass); bad-provider-key → `provider-error`; `--provider-base` wiring differential (Koios 404 → `gone` vs Demeter 401 → `provider-error`); invalid `--network` → parseable error verdict; human rendering (status/explain/evaluate); `--version`; JSON + human; failure codes; exit codes 0/1/2; inline-hex + file + hash sources; missing-file tool error
11. ⬜ Yaci devnet E2E in CI (contention-lab workflow pattern) — V2, carries the §7.6 budget happy-path
12. ⬜ Fee formula w/ reference-scripts surcharge (`minFeeReferenceScripts`) — not modeled; explain adds an explicit note when reference inputs are present
13. ✅ Conway collateral params confirmed keyless (`collateralPercentage=150`, `maxCollateralInputs=3`, ex-unit limits) + `total_collateral = Σcollateral − Σreturn` relation verified on fixture
14. ✅ Stress suite (`npm run stress`): **19/19 green** — 12-way concurrency (graceful under burst), fuzz/hostile inputs (empty, non-hex, truncated CBOR, 200KB junk, invalid network, cross-network hash, bad lengths), biggest-sampled mainnet tx explain+evaluate, determinism (identical codes/hash across runs), timing/hang bounds. Differential probe proves `--provider-base` wiring (Demeter 401 → `provider-error` vs Koios 404 → `gone`)
15. ✅ Repo thoroughness: MIT LICENSE file; package metadata (repository, keywords, `bin` → `dist/cli.js`, `build`, `prepublishOnly`, `files`); built CLI verified live (`node dist/cli.js status …` → pass); GitHub Actions CI (offline suites); `.gitignore` (+`*.tgz`); tag `v0.1.0`

## 8. Phase plan

- **MVP (DONE 2026-12-18):** scaffold + `status` + `explain` + `evaluate`, keyless-first, JSON + exit codes, 51 unit + 23 live-smoke tests green across all 3 networks, README/SPEC current. Bugs found-and-fixed by the verification loop: blake2b-224 vs truncated-256 key hash; `/utxo_info` historical semantics (BadInputs rule); `collateral_return` output shape (false TOTAL_COLLATERAL_MISMATCH); Ogmios HTTP-400 error forwarding; Koios 5120-byte body cap (chunking); sodium-dependent hash path (blakejs); TTL boundary off-by-one (`<` → `<=`, ledger expires at slot ≥ ttl). Hardening round: state-membership logic extracted to `src/state.ts` with fake-client unit tests; datum-aware output-size encoding verified (213 B with datum vs 74 B stripped); phase-2 success path verified live on a plain mainnet tx.
- **V2:** mempool/pending via optional provider key (Demeter default — done in the shutdown migration); `watch` mode (poll until lifecycle terminal, respecting provider mempool lag); offline scalus cross-check; devnet mode (Yaci/Ogmios direct); CI golden-fixture suite; provider-resilience abstraction (Koios ↔ Demeter ↔ direct Ogmios) after the Blockfrost shutdown underlined single-provider risk.
- **Stress & repo round (2026-12-18):** 19/19 stress checks. Found & fixed: (a) `--provider-base` was a **dead option** — CLI actions never passed it through (proven fixed by the differential probe above); (b) invalid `--network` broke the `--json` contract (raw `fatal:` on stderr instead of an error verdict — `networkOf()` moved inside the action try-blocks). Smoke extended to 25 (JSON-contract check). Repo: LICENSE, package metadata + build/bin (built CLI verified live), CI workflow, tag v0.1.0.
- **Post-shutdown assurance (2026-12-19):** verified the suites never touch blockfrost.io — preprod/preview checks run against **Koios** endpoints (`*.koios.rest`, separate infrastructure, unaffected by the closure); the optional provider path defaults to **Demeter**; a dead-host probe (`--provider-base` → unreachable) degrades to an honest `provider-error` verdict, never a crash or a false "gone". Full battery re-run green (55 unit / 25 smoke / 19 stress / calibration 0 violations). Added weekly scheduled CI (`Live smoke (scheduled)`) so the suite re-verifies itself after the closure dates (Preprod Dec 30 2026, Mainnet Jan 31 2027) and beyond.
- **Shutdown migration (2026-12-18):** blockfrost.io closure verified against official announcement + live probes (legacy preview already 410 Gone; preprod 403 until Dec 30; all three Demeter hosts live, 401 without key). Changes: provider default → Demeter (official host pattern), `--provider-base` legacy override, mempool feature kept (official Demeter docs serve it; press claim contradicted), 401 errors carry a migration hint, docs updated. Core (Koios-keyless) untouched.
- **Verification rounds (2026-12-18):** (1) build loop — 7 bugs found & fixed (blake2b-224 key hash, `/utxo_info` historical semantics, `collateral_return` output shape, Ogmios HTTP-400 forwarding, Koios 5120-byte body cap, sodium→blakejs, TTL boundary off-by-one); (2) hardening — state-membership extraction + tests, datum-aware size check (213 B vs 74 B), phase-2 success path live; (3) real-world — 13/13: random fresh mainnet tx, raw-Koios cross-checks (curl, independent stack), zero false positives on a valid tx, crafted fee=req−1 tx → exact shortfalls, fresh tip-block status. Regression pinned in test/fee-manipulation.test.ts (Mesh wrapper quirk: `body()` returns a copy — `setBody()` persists).
- **V3:** thin MCP wrapper reusing the same commands (verdicts/status — complements cardano-debug-mcp's deep debugging); agent-skill file for Cardano Dev Skills; submit listing to developers.cardano.org tools page.
- **Contribution paths (optional, separate):** error-taxonomy alignment PR to cardano-debug-mcp (node codes vs their own names); min-ADA helper upstream to Mesh if welcomed.

## 9. Ecosystem positioning & distribution

- Complements: cardano-debug-mcp/cquisitor (deep script debugging), Mesh 2.0 (build-time), Yaci (devnets), contention-lab (population-level contention measurement; we do single-tx verdicts + forensics).
- Differentiators: keyless node-faithful phase-2 (unique — verified), node-aligned codes, lifecycle forensics + triage, human/CI CLI + agent JSON, read-only safety.
- Distribution: npm (`cardano-tx-doctor`, name verified available), MCP registries (V3), Cardano portal tools listing, Dev Skills inclusion, dev.to/Reddit launch post, Mesh/Yaci docs cross-links.
- Honest expectations: Cardano dev audience ≈ 15–30k (Mesh 36k + Evolution 23k dl/mo, overlapping). This is ecosystem impact + portfolio, not a business. utxray's 0★ and cardano-debug-mcp's 206 dl/mo show distribution matters as much as quality.

## License

MIT (planned).