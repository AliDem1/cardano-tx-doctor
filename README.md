# cardano-tx-doctor

[![CI](https://github.com/AliDem1/cardano-tx-doctor/actions/workflows/ci.yml/badge.svg)](https://github.com/AliDem1/cardano-tx-doctor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Release v0.1.0](https://img.shields.io/badge/release-v0.1.0-blue.svg)](https://github.com/AliDem1/cardano-tx-doctor/releases/tag/v0.1.0)

Node-faithful transaction verdicts, lifecycle forensics & fix triage for Cardano.
CLI-first, keyless where possible, agent-ready JSON. **Diagnoses; never moves funds.**

> **Status: MVP verified** — 65/65 unit tests · 29/29 live smoke checks (mainnet/preprod/preview)
> · 19/19 stress/robustness checks · 14/14 real-world verification round (2026-12-18; full re-verification 2026-12-19).
> Design, evidence, and verified API facts: [SPEC.md](SPEC.md)

Answers the two questions Cardano devs ask most, in one tool:

- **"Where did my transaction go?"** → `status` — confirmed, pending, dropped, or already included
- **"Why won't/wouldn't this submit — and what do I fix?"** → `explain` + `evaluate`

If you've ever pasted a `ShelleyTxValidationError` dump into a search engine, wondered
whether a *failed* transaction actually landed on chain, or wanted to *simulate* a
tx against live chain state before signing — this is that tool: debug Cardano
transactions and smart-contract (Plutus) script errors without running a node.

## Run

```bash
npm install
npx tsx src/cli.ts --help
```

Node ≥ 20.8. **No API keys required** (an optional provider key — Demeter free tier by
default — adds mempool checks + a CBOR-by-hash fallback).

## Commands

```bash
cardano-tx-doctor status   <txHash>                    # confirmed / pending / dropped + recovery advice
cardano-tx-doctor explain  <tx.cbor|file|txHash>       # phase-1 static checks: node-aligned codes, exact shortfalls, fix hints
cardano-tx-doctor evaluate <tx.cbor|file|txHash>       # node-verified phase-2 (Koios → Ogmios): script budgets + errors
```

Options: `--network mainnet|preprod|preview` (default mainnet) · `--json` (stable
verdict contract for agents/CI) · `--blockfrost <key>` (Blockfrost-compatible provider —
**Demeter free tier by default**; env equivalent `BLOCKFROST_PROJECT_ID`) ·
`--provider-base <url>` (provider host override, e.g. legacy blockfrost.io until
2027-01-31; env equivalent `TX_DOCTOR_PROVIDER_BASE`).

Exit codes: `0` pass/confirmed · `1` findings / verdict fail/unknown · `2` tool error.

### Example (real output, preprod)

```
cardano-tx-doctor — explain 9dd985d020…d699f90b (preprod)

  Tx:         2790 bytes, fee 317715 lovelace
  State:      CONFIRMED — block 5543608, epoch 332, 2026-12-18T11:08:40.000Z
  Phase-1:    2 finding(s) (static pre-check)

  ✗ BAD_INPUTS_UTXO (node: BadInputsUTxO) — 2/2 input(s) are not in the current UTxO
    set (already spent): d3912d13…#0, d3912d13…#1
      hint: …Re-read fresh UTxOs and rebuild — resubmitting the same bytes will fail
      again. If this transaction was submitted earlier and timed out, check the chain
      first: it may already be included…
  ✗ OUTSIDE_VALIDITY_INTERVAL (node: OutsideValidityIntervalUTxO) — TTL slot 141908998
    is 167248 slot(s) behind the tip (142076246)
      hint: The validity window does not cover the current slot. Rebuild with a fresh TTL.
  note: this transaction is ALREADY ON-CHAIN — 'spent input' / expiry findings are
    expected for confirmed transactions (its own inputs are consumed by it). Explain
    answers: 'would this submit cleanly right now?'

  Verdict:      FAIL — triage: rebuild
  Next:       cardano-tx-doctor evaluate 9dd985d0…99f90b --network preprod  (node-verified phase-2)
```

## For AI agents & scripts

Every command supports `--json` — a stable machine-readable verdict contract
(SPEC.md §5.6) — and exit codes make it gateable in CI or agent loops:

| Exit | Meaning |
|----|---------|
| `0`  | pass / confirmed |
| `1`  | findings / verdict fail or unknown |
| `2`  | tool error |

```bash
cardano-tx-doctor status   <txHash> --json           # lifecycle + triage
cardano-tx-doctor explain  <cbor|file|hash> --json   # findings[]: code, nodeCode, message, hint, retryable, triage
cardano-tx-doctor evaluate <cbor|file|hash> --json   # node-verified script budgets / errors
```

Read-only by design — no transaction submission, no wallet keys or mnemonics (the
optional provider key is read-API only) — so it is safe to give an agent shell
access for diagnosis without custody risk. Verdicts label their evidence
(`static-precheck` vs `node-verified`) and say `unknown` when they cannot know —
never a misleading guess. An MCP wrapper for direct agent tool-calling is on the
roadmap (SPEC §8, V3).

## What it checks

**Phase 1 (static pre-checks, node-aligned codes):** spent/raced inputs (with
on-chain cross-reference) · fee sufficiency (exact shortfall) · value conservation
(exact delta) · min-ADA per output (CIP-55 formula — calibrated against 660 live
mainnet outputs across repeated runs, 0 violations) · validity window · collateral presence/amount/limits
/total (`total_collateral = Σcollateral − Σreturn`, verified) · required signers vs
witnesses (BLAKE2b-224 key-hash derivation, verified) · script_data_hash recomputation
(`PPViewHashesDontMatch` — byte-verified against an on-chain value) · tx size ·
duplicate inputs. Node error names appear **only where verified against
real rejections**; structural checks are labelled as such. Findings carry `retryable`
+ triage per the [official portal table](https://developers.cardano.org/docs/developers/curriculum/start-building/transaction-failures).

**Phase 2 (node-verified):** script execution via Koios's Ogmios forwarding
(`evaluateTransaction`) — keyless, real ledger stack. **Known limitation (SPEC §7.6):**
already-submitted (historical) transactions can't have their full ledger context
reconstructed keylessly (spent inputs + inline datums — Ogmios 3010/3110/3111); the
tool then returns an honest `unknown` verdict instead of a misleading one. Budget
checks for historical txs need a devnet (`yaci-devkit`) or a full-node evaluator —
planned for the V2 CI suite. Draft transactions (the endpoint's documented use case)
evaluate normally.

## Provider & infrastructure note (Dec 2026)

**blockfrost.io is shutting down** (official announcement, Dec 1 2026): Preview closed
Dec 15 (live-verified: the legacy host already answers `410 Gone`), Preprod+IPFS close
Dec 30 2026, Mainnet closes Jan 31 2027. The official successor is **Demeter by TxPipe**
— a Blockfrost-compatible API (same paths/params/bodies, `project_id` auth) with a free
tier (5 req/s, ~430k req/day). This tool therefore defaults its optional key paths to
Demeter; `--provider-base` still accepts legacy blockfrost.io hosts until Jan 31 2027.

**The core never depended on Blockfrost**: everything keyless runs on Koios (verified
current). Carried-over caveats: provider mempool views can lag seconds for
just-submitted txs (poll, don't trust one read), and Demeter's `/txs/{hash}` indexing
can lag up to ten minutes.

## Safety

Read-only by construction: no submission endpoints, no key/mnemonic inputs (CBOR/hash
only), no wallet code paths. The doctor diagnoses; it never operates on your wallet.

## Development

```bash
npm run typecheck                       # tsc --noEmit
npm test                                # 65 offline unit tests (fixtures: real preprod script tx + captured params)
npm run smoke                           # 29 live end-to-end CLI checks across mainnet/preprod/preview (read-only, keyless)
npm run stress                          # 19 stress/robustness checks (12-way concurrency, fuzz, big txs, determinism)
npm run build                           # tsc → dist/ (bin: dist/cli.js — required before npm publish)
npx tsx test/calibrate-minada.ts        # min-ADA formula verification vs live mainnet UTxOs
```

CI (GitHub Actions) runs the offline suites — typecheck, unit tests, build, built-CLI
sanity — on every push. A **weekly scheduled run** additionally re-executes the live
smoke suite automatically, so provider drift or network shutdowns (e.g. blockfrost.io's
staged closure, Dec 2026 – Jan 2027) get caught without anyone remembering to check.
The live suites are keyless and read-only (Koios endpoints + one invalid-key Demeter
probe); run them locally any time with `npm run smoke` / `npm run stress`.

## Project

- [CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md)
- [SPEC.md](SPEC.md) — design, verified API evidence, risk register, verification checklist
- [Release v0.1.0](https://github.com/AliDem1/cardano-tx-doctor/releases/tag/v0.1.0)

## License

MIT — see [LICENSE](LICENSE).

## Positioning

Complements, doesn't compete: cardano-debug-mcp/cquisitor (deep agent-driven script
step-debugging), Mesh 2.0 (build-time typed errors), Yaci (devnets), contention-lab
(sibling project — population-level contention measurement). cardano-tx-doctor is the
human/CI CLI + agent JSON layer for **post-hoc verdicts on real transactions**:
node-aligned codes, lifecycle forensics, fix triage.
