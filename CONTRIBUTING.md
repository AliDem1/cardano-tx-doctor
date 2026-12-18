# Contributing to cardano-tx-doctor

Thanks for helping improve Cardano developer tooling!

## Ground rules (non-negotiable)

1. **Read-only by construction.** This tool diagnoses transactions; it must never gain
   the ability to submit them, touch keys/mnemonics, or move funds. PRs that add
   state-changing code paths will be rejected. (Code-audited: only read/evaluation
   API methods are ever called — see SPEC §4.)
2. **Honest verdicts.** When the tool cannot know something, it says `unknown` — never
   a misleading guess. Evidence is labelled `static-precheck` vs `node-verified`.
3. **Node-aligned codes.** Error codes map to real ledger rejection names only where
   verified against real rejections (SPEC §4 evidence table). Unverified structural
   checks carry `nodeCode: null`.
4. **KISS & DRY.** Small modules, pure rules, I/O at the edges.

## Development

Requires Node ≥ 20.8.

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm test            # 55 offline unit tests (fixture-pinned, no network)
npm run smoke       # 25 live CLI checks (mainnet/preprod/preview, read-only, keyless)
npm run stress      # 19 stress/robustness checks (concurrency, fuzz, big txs, determinism)
npm run build       # tsc → dist/ (bin: dist/cli.js)
```

- The **live suites** (smoke/stress/calibrate) hit public Koios/Demeter endpoints and
  are rate-limited by design — run them locally. CI runs the offline suites
  (typecheck, unit tests, build, built-CLI sanity).
- **Fixtures** (`test/fixtures/`) contain only public on-chain data (a real preprod tx
  + captured protocol params). Never commit keys, seeds, or private data.
- Provider keys: pass via `--blockfrost` / `BLOCKFROST_PROJECT_ID`; never hardcode.

## Adding a rule or code

1. Add the code to `src/taxonomy.ts` — `nodeCode` only if verified against a real
   rejection; the hint must be actionable.
2. Implement the check as a pure function (`src/rules.ts` or the relevant module).
3. Unit-test it — including the false-positive guard: a *valid* transaction must stay silent.
4. If it can misfire on real data, add a live check to `test/live.smoke.ts`.

## Reporting bugs

Open an issue with: the command you ran, the `--json` verdict output, network, Node
version, and (if tx-related) the CBOR or hash. Public data only — never keys or seeds.
Minimal repros are gold.

## License

By contributing, you agree your contributions are licensed under the MIT License.