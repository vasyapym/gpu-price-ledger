# Working on GPU Price Ledger

Start with this file and [STATE](docs/STATE.md). That is the entire routine start. Check the checkout and local changes first. Read further by question, not chronology.

Build a trustworthy daily GPU comparison, RF first, on a free budget. A small, honest comparison beats apparent coverage. Preserve provenance, exact identity, scoped completeness and the evidence/offer distinction. No bypassing source controls. Never commit credentials or private live evidence.

## Find the work

- Design and implementation: [architecture](docs/architecture.md). Choose one relevant section, then the actual code and tests.
- Local demo and setup: [README](README.md).
- Source admission and limitations: [register](docs/sources/register.md); owner policy: [0003](docs/decisions/0003-public-source-policy.md).
- Operating the ledger or judging a study: [operations](docs/operations.md). Backup, restore and retention: [recovery](docs/recovery.md). Read the applicable prerequisites before acting.
- Previous rounds: `git log --first-parent --grep='^round R[0-9]' --oneline`. For a decision, follow its subject link in architecture instead.

STATE is a dated summary, not telemetry. Tests and code establish implemented behavior; accepted policy establishes intended behavior. If they disagree, surface the discrepancy rather than quietly declaring either one correct.

## A round

1. Name one improvement, its boundary and how to judge it. A round is not a delivery step. Continue an open round or take the next R number from the last close.
2. In the owner's relay workflow, the creative thinker decides the direction and heads. Give a fresh chat the request, settled constraints, the precise question, and only the state, code or evidence it needs. Quote important interfaces and failures; label assumptions. Do not resend the previous round. Keep briefs, replies and derivations in the private workspace, not here.
3. Integrate coherent changes. Preserve unrelated edits. A head is a useful division of work, not a reporting obligation. The integrator owns STATE and reviews the combined result against the aim.
4. Replace Last round and changed facts in STATE. Run `npm run validate` and the checks the change actually needs. Report failures and unproved gates honestly. Routine validation never authorizes live traffic, operational writes or deployment.
5. Stage only your paths; commit and push. Closing subject: `round R<number>: <outcome>`. Body: why, significant trade-off, checks, remaining boundary. This can be the only commit.

## Leave less to relearn

On interruption leave the open aim, integrated point and next action in STATE. Keep the last completed round until the new one closes. Private handoffs add only what cannot live here.

Change a document only when its subject changes. Design in architecture, procedures in runbooks, source facts in `src/sources/KEY/source.ts`, source policy in the register. Replace obsolete prose. Git keeps history. A short new ADR is for an enduring choice needing a stable citation: decision, why, alternative, reopen condition. Never one per round by default.

## Improve the workflow

Refine this repo as you work without bloating the docs ([improve](docs/improve.md)). Record verified site, selector and transport findings in [technology-notes](docs/technology-notes.md) — append or fix in place. Small verified doc and note fixes: do without asking. Structural or process changes: ask the owner first.

`npm run records:check` reports reading budgets. A new round needs no new document. Do not evade or silently raise it. A budget increase must name the new information needed, its owner and its bounded entry point; another round is not justification.
