# Security policy

## Scope

`cardano-tx-doctor` is a **read-only diagnostic CLI**: it never submits transactions,
never handles keys/mnemonics, and never moves funds. This is verified by code audit
(only read/evaluation API methods are called — see SPEC.md §4) and re-checked in
review: any PR that breaks the read-only invariant is rejected on sight.

**In scope:**
- Any code path that could submit a transaction or access key material
- Verdict bugs that could cause real harm — e.g. falsely certifying a broken
  transaction as valid, or falsely telling users to discard a valid one
- Dependency / supply-chain concerns within this repo

**Out of scope:** vulnerabilities in upstream providers (Koios, Demeter, Ogmios,
Cardano itself) — please report those upstream.

## Reporting

Use GitHub **Security → Report a vulnerability** on this repository (private
vulnerability reporting). If that link is unavailable, open a minimal public issue
describing the class of problem **without** a working exploit, and we will move it
to a private channel.

## Response

We aim to acknowledge within a few days. Fixes ship with pinned regression tests —
this project's bar is: repro → fix → regression test → full battery green → release.