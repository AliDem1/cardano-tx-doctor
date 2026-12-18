# cardano-tx-doctor

Node-faithful transaction verdicts, lifecycle forensics & fix triage for Cardano.
CLI-first, keyless where possible, agent-ready JSON. **Diagnoses; never moves funds.**

> **Status: MVP verified** — 54/54 unit tests + 23/23 live smoke checks against
> preprod/mainnet/preview + a 13/13 real-world verification round (2026-12-18).
> Design, evidence, and verified API facts: [SPEC.md](SPEC.md)

Answers the two questions Cardano devs ask most, in one tool:

- **"Where did my transaction go?"** → `status`
- **"Why won't/wouldn't this submit — and what do I fix?"** → `explain` + `evaluate`

## Run

```bash
npm install
npx tsx src/cli.ts --help
```

Node ≥ 20.8. **No API keys required** (an optional free Blockfrost key adds mempool
checks + a CBOR-by-hash fallback).

## Commands

```bash
cardano-tx-doctor status   <txHash>                    # confirmed / pending / dropped + recovery advice
cardano-tx-doctor explain  <tx.cbor|file|txHash>       # phase-1 static checks: node-aligned codes, exact shortfalls, fix hints
cardano-tx-doctor evaluate <tx.cbor|file|txHash>       # node-verified phase-2 (Koios → Ogmios): script budgets + errors
```

Options: `--network mainnet|preprod|preview` (default mainnet) · `--json` (stable
verdict contract for agents/CI) · `--blockfrost <key>` (free tier).

Exit codes: `0` pass/confirmed · `1` findings / verdict fail/unknown · `2` tool error.

### Example (real output, preprod)

```
cardano-tx-doctor — explain 9dd985d020…d699f90b (preprod)

  Tx:         2791 bytes, fee 317715 lovelace
  State:      CONFIRMED — block 5543608, epoch 332, 2026-12-18T11:08:40.000Z
  Phase-1:    2 finding(s) (static pre-check)

  ✗ BAD_INPUTS_UTXO (node: BadInputsUTxO) — 2/2 input(s) are not in the current UTxO
    set (already spent): d3912d13…#0, d3912d13…#1
      hint: …Re-read fresh UTxOs and rebuild — resubmitting the same bytes will fail
      again. If this transaction was submitted earlier and timed out, check the chain
      first: it may already be included…
  ✗ OUTSIDE_VALIDITY_INTERVAL (node: OutsideValidityIntervalUTxO) — TTL slot 141908998
    is 27528 slot(s) behind the tip (141936526)
      hint: The validity window does not cover the current slot. Rebuild with a fresh TTL.
  note: this transaction is ALREADY ON-CHAIN — 'spent input' / expiry findings are
    expected for confirmed transactions. Explain answers: 'would this submit cleanly
    right now?'

  Verdict:      FAIL — triage: rebuild
```

## What it checks

**Phase 1 (static pre-checks, node-aligned codes):** spent/raced inputs (with
on-chain cross-reference) · fee sufficiency (exact shortfall) · value conservation
(exact delta) · min-ADA per output (CIP-55 formula — calibrated against 272 live
mainnet outputs, 0 violations) · validity window · collateral presence/amount/limits
/total (`total_collateral = Σcollateral − Σreturn`, verified) · required signers vs
witnesses (BLAKE2b-224 key-hash derivation, verified) · script_data_hash recomputation
(`PPViewHashesDontMatch` — byte-verified against an on-chain value) · tx size ·
duplicate/canonical ordering. Node error names appear **only where verified against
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

## Safety

Read-only by construction: no submission endpoints, no key/mnemonic inputs (CBOR/hash
only), no wallet code paths. The doctor diagnoses; it never operates on your wallet.

## Development

```bash
npm test                                # 54 offline unit tests (fixtures: real preprod script tx + captured params)
npm run smoke                           # 23 live end-to-end CLI checks across mainnet/preprod/preview (read-only, keyless)
npx tsx test/calibrate-minada.ts        # min-ADA formula verification vs live mainnet UTxOs
npm run typecheck
```

## Positioning

Complements, doesn't compete: cardano-debug-mcp/cquisitor (deep agent-driven script
step-debugging), Mesh 2.0 (build-time typed errors), Yaci (devnets), contention-lab
(sibling project — population-level contention measurement). cardano-tx-doctor is the
human/CI CLI + agent JSON layer for **post-hoc verdicts on real transactions**:
node-aligned codes, lifecycle forensics, fix triage.

## License

MIT