<!-- Keep PRs small and focused. Thanks for contributing! -->

## What & why

<!-- One paragraph: the problem and the fix/feature. -->

## Checklist

- [ ] `npm run typecheck` green
- [ ] `npm test` green — behavior changes carry unit tests (incl. the false-positive guard: a *valid* tx stays silent)
- [ ] `npm run smoke` / `npm run stress` green when live behavior changed (needs Koios/Demeter reachable)
- [ ] Docs synced — README/SPEC/CHANGELOG (counts, verified facts, changelog entry)
- [ ] **Read-only invariant intact** — no submission paths, no key/mnemonic inputs (CONTRIBUTING ground rule #1)
- [ ] No secrets, keys, or personal data committed (public repo)
