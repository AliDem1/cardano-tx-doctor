# Changelog

All notable changes to this project are documented here.
Loosely follows [Keep a Changelog](https://keepachangelog.com/); versioning: semver.

## [Unreleased]

### Fixed
- Byron-era (legacy base58) addresses no longer mis-report as undecodable:
  core-cst's prototype conversion throws on legacy addresses, so confirmed
  mainnet txs touching them (3 of 40 in a live sweep) were reported as
  `STRUCTURAL_CBOR_INVALID`. `decodeTx`/`outputSizes` now fall back to direct
  `@cardano-sdk/core` (CSL) decoding (base58 addresses, ledger-exact output
  sizes) when the prototype path fails. Pinned by 2 regression tests against a
  real mainnet Byron fixture.
- Smoke + stress suites now survive provider outages: the suites' own Koios
  data-gathering calls (mainnet/preview discovery, big-tx discovery) got the same
  transient-infra courtesy as the CLI-invocation wrapper (one retry on 5xx/transport
  failures) plus section-level catches, so a Koios outage degrades to a clean red
  check carrying the error instead of an unhandled rejection that discarded every
  result already collected (observed live 2026-12-20: mainnet `/tx_cbor` 503 outage
  killed both suites mid-run; both now complete and report honestly).
- Hardened the balance rule's complex-field detection from blacklist to whitelist:
  `decode.ts` now marks a tx complex when its body carries ANY non-empty field
  outside a verified balance-safe key set (the exact key names
  @meshsdk/core-cst `transactionBodyToPrototype` emits, verified against its source
  and live prototype dumps). The previous blacklist of guessed field names missed
  `voting_proposals` and `current_treasury_value` — a governance/treasury tx could
  have run the balance check on an incomplete model (false-`VALUE_NOT_CONSERVED`
  risk). Pinned by two regression tests (whitelist semantics + fixture key
  containment); balance-safe extras (`auxiliary_data_hash`, `network_id`) verified
  conservation-neutral.
- Removed the `INPUT_ORDER` static check: the ledger does not enforce input
  ordering (sorting is a client-side convention). Live fuzzing caught it flagging
  8 of 120 confirmed mainnet transactions — every flag a false positive. The smoke
  suite's false-positive whitelist guard is what caught it; pinned by a regression
  test asserting unsorted inputs stay silent.
- Fee/size rules now use the node-measured tx size (Koios `tx_size`) when available:
  the `/tx_cbor` length runs exactly 1 byte larger (storage artifact, 125/125 txs),
  false-positiving `FEE_TOO_SMALL` on exact-minimum-fee confirmed txs (8 of 125 in a
  live scan; 0 with `tx_size`). Caught by live fuzzing via the smoke false-positive
  guard; pinned by a unit test using a real example tx.
- `txCbor` raw-binary response handling: the previous `text()`→latin1 path corrupted
  CBOR payloads containing bytes > 0x7F (lossy UTF-8 decoding); now reads bytes
  first and detects hex-string vs binary responses correctly. Pinned by
  stubbed-fetch unit tests.

### Changed
- Toolchain: TypeScript 5.9 → 7.1.2 + @types/node 22 → 26 (dependabot #3, then
  #1: 7.0.2 → 7.1.2 —
  verified: tsc clean, 65/65 units on Node 20.20.2 + 22.19.0, built-CLI live
  check, CI green). CI actions checkout + setup-node v4 → v7 (resolves the
  Node.js-20-deprecation annotations; the v4 actions were being force-run on
  Node 24).
- Production repo setup: branch protection on `main` (offline CI check
  required; admin bypass kept for direct pushes), dependabot (weekly grouped
  npm + actions updates incl. security fixes), PR template (test-battery +
  read-only-invariant checklist).

### Added
- Shutdown-aware provider errors (blockfrost.io): HTTP 410 responses and fetch
  failures now name the network's closure date and point to Demeter/keyless paths.
- Provider-client unit suite (6 tests: hex/binary encoding, 404/401/410 hints,
  mempool semantics) + reference-inputs surcharge-note rule test.
- Smoke suite extended to 29 checks: `--provider-base` wiring differential,
  human rendering (explain/evaluate), `--version`.
- Weekly scheduled CI ("Live smoke (scheduled)") re-verifying against live
  networks after provider/network changes (blockfrost.io closure Dec 2026–Jan 2027).
- Discoverability: search-optimized repository description, 17 topics, README
  hook with common search terms.

## [0.1.0] — 2026-12-18

First verified release.

### Added
- `status <txHash>` — lifecycle forensics: confirmed / pending (optional provider key) / not-on-chain, with recovery triage (incl. the "it may already be included" signature)
- `explain <cbor|file|hash>` — phase-1 static pre-checks with node-aligned codes (`BadInputsUTxO`, `FeeTooSmallUTxO`, `ValueNotConservedUTxO`, min-ADA/output-too-small, `OutsideValidityIntervalUTxO`, collateral rules, required signers, `PPViewHashesDontMatch` via script-data-hash recomputation, size/ordering), exact shortfalls, actionable hints, retryable/fatal triage, on-chain inclusion cross-reference
- `evaluate <cbor|file|hash>` — node-verified phase-2 script evaluation via Koios→Ogmios forwarding (keyless), ExUnits limits check, honest historical-tx handling (`unknown` instead of misleading verdicts)
- `--json` verdict contract + stable exit codes (0 pass / 1 fail-unknown / 2 tool error) for CI and agents
- Optional Blockfrost-compatible provider — **Demeter by default** (blockfrost.io shuts down Jan 31 2027), `--provider-base` legacy override
- Test suites: 55 unit (offline, fixture-pinned) · 25 live smoke (3 networks) · 19 stress (concurrency/fuzz/big-tx/determinism/hang-bounds) · min-ADA calibration harness
- GitHub Actions CI (offline suites), MIT license, tagged release

### Verified
- min-ADA (CIP-55): 0 violations across 660 live mainnet outputs (tightest margin 930 lovelace — a true boundary case)
- Real-world round: fresh random mainnet txs through all commands; verdicts cross-checked against raw Koios via an independent HTTP stack; crafted fee-manipulated txs fired FEE_TOO_SMALL/VALUE_NOT_CONSERVED with hand-verified exact numbers; zero false positives on valid txs
- Fresh-clone verification (clone → npm ci → build → live → full smoke) and green CI

### Known limitations
- Historical script-tx budget re-evaluation isn't achievable keylessly (Ogmios inline-datum context) → honest `unknown`; devnet CI planned (V2)
- Reference-scripts fee surcharge not modeled (explicit note emitted when reference inputs are present)
- Mempool pending/dropped classification requires an optional provider key

[0.1.0]: https://github.com/AliDem1/cardano-tx-doctor/releases/tag/v0.1.0