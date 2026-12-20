# GPU Price Ledger

A GPU price comparison you can trace back to the source. Two independently pinned live editions share one static price sheet: United States (`us-online`, USD) and Moscow (`ru-moscow`, RUB), each with a curated exact-board watchlist and its own historical publication clock.

Suppose one store returns three prices today and another returns a broken page. A naïve importer can make the second store disappear, turn a missing listing into an apparent sale or silently compare today's price with last week's. This project keeps the evidence, the interpretation and the decision to publish separate. It can explain both the prices it shows and the gaps it cannot fill.

**Available now:** reproducible local comparison, daily collection tooling, operator coverage views and a combined US/Moscow static sheet. Live editions are manually published; commissioning, later-day collection, restore and reliability gates remain open. The demo is not a live price feed. [Current gates](docs/STATE.md)

## Try it locally

Use Node.js 24 and npm. From a checkout with the lockfile:

    npm ci
    npm run watchlist
    npm run serve

Open <http://127.0.0.1:3000/> for the comparison or <http://127.0.0.1:3000/coverage> for the operator view. The watchlist command also writes local HTML under `.local/`.

These are **saved or synthetic examples, not today's prices**. The default server, fixture commands and tests use disposable embedded PostgreSQL, ignore an external `DATABASE_URL` and need no store traffic or external database. The fixture view has no live collection schedule.

Other local entry points:

| Command | Purpose |
| --- | --- |
| `npm run demo` | Synthetic end-to-end example |
| `npm run regard` | Single-source saved example with provenance |
| `npm run watchlist` | Regard and Citilink comparison |
| `npm run page:manual` | Render the manual empty notice to `.local/public-page/manual.html` |
| `npm run page:public` | Render the paired live document locally to `.local/public-page/index.html` (requires explicit `DATABASE_URL` and `GPU_LEDGER_OTHER_DATABASE_URL`) |
| `npm run page:sync` | Explicit no-store-traffic paired resync of the sibling portfolio sheet |
| `npm run validate` | Typecheck, tests and documentation budgets |

`GPU_LEDGER_MARKET` selects `ru-moscow` (default when absent) or `us-online`; `DATABASE_URL` and `GPU_LEDGER_EVIDENCE_DIR` name that selected target. Publication-producing commands refresh the sibling portfolio sheet automatically when present (`GPU_LEDGER_PORTFOLIO_SHEET` overrides its path); run publication writers and portfolio sync sequentially.

## How it fits together

    Capture evidence → interpret claims → publish a complete snapshot
           │                   │                       │
           └───────────────────┴───────────────────────┘
                         PostgreSQL ledger
                          ↙             ↘
                 Shopping offers     Coverage and review

Raw live bodies stay in a separate private evidence store per deployment. A snapshot is complete within its declared collection boundary, not necessarily the entire store.

Strict TypeScript, SQL-first PostgreSQL migrations, Kysely and NestJS. Collection runs as a job; HTTP is read-only except explicit operator commands. The design works without an always-on application server. The [architecture map](docs/architecture.md) explains the boundaries and where to change them.

## Real operation

Live operation is separate from the demo. It requires explicit configuration, a persistent direct-session database, private evidence storage and, for paired export, the counterpart database URL. Retrieved pages are not automatically approved offers. Do not use a fixture result, a successful status command or a backup manifest as proof of live reliability or recovery.

- [Current state and outstanding commissioning gates](docs/STATE.md)
- [Daily operation, command reference and study reporting](docs/operations.md)
- [Backup, restore rehearsal and retention](docs/recovery.md)
- [Source register and evidence](docs/sources/register.md)

## Development

Improvements ship in focused rounds. [Working instructions](AGENTS.md) describe the workflow; Git records the outcomes. The current architecture links to the original decision records by subject.
