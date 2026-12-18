# cardano-tx-doctor

Node-faithful transaction verdicts, lifecycle forensics & fix triage for Cardano.
CLI-first, keyless where possible, agent-ready JSON. **Diagnoses; never moves funds.**

> **Status: planning.** See [SPEC.md](SPEC.md) for the full design, verified API evidence
> (live probes against Koios mainnet/preprod/preview, 2026-12-18), risk register, and
> verification checklist. MVP implementation starts after SPEC review.

Planned MVP:

```bash
cardano-tx-doctor status   <txHash>            # included / pending / dropped / replaced + recovery advice
cardano-tx-doctor explain  <tx.cbor|txHash>    # phase-1 static checks, node-aligned codes, exact shortfalls, fix hints
cardano-tx-doctor evaluate <tx.cbor|txHash>    # node-faithful phase-2 via Koios→Ogmios (keyless): budgets + script errors
```

## License

MIT (planned)