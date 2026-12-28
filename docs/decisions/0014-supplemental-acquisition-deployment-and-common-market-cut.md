# ADR 0014 — Supplemental deployment and common market cut

- **Status:** Superseded by [ADR 0015](0015-source-releases-one-ledger-per-market.md) (2026-12-28; accepted 2026-12-21)

## Decision

- Keep `GPU_LEDGER_MARKET` and originals unchanged. Closed `GPU_LEDGER_DEPLOYMENT` selects the market original when absent or a matching admitted supplement; unknown, mismatched or `us-online-r5` fails config drift. Pins resolve by deployment, never market alone.
- `ru-moscow-r5` is a supplemental acquisition deployment of market `ru-moscow`: disjoint source `kns`, one exact route, literals `ru-r5`, own database/evidence root/binding/enrollment; no migration or replay from original Moscow; no US supplement.
- Connections: `DATABASE_URL` selected; `GPU_LEDGER_OTHER_DATABASE_URL` opposite original; `GPU_LEDGER_PRIMARY_DATABASE_URL` selected supplement's market original; `GPU_LEDGER_RU_SUPPLEMENT_DATABASE_URL` active non-selected Moscow supplement. No fourth connection; original-only composition needs no supplement variable.
- Public contributors stay originals-only pending activation; a supplemental writer reports delivery deferred and leaves the sheet alone. One market cut at its latest accepted contributing publication evaluates each contributor at that cut using existing visibility/eligibility/freshness semantics; expired positions stay gaps. Offers merge on original catalog identity and classify once, not concatenated sheets. No cross-db transaction or membership schema.

## Why, alternative and reopen

Supersedes only ADR 0013's one-deployment-per-market assumption. Rejected: mutating pinned `ru-moscow` or one database per product. Reopen if activation, membership or cut semantics change.
