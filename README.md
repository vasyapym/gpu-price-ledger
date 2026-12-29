# GPU Price Ledger
Compare GPU prices and trace each one to its source. Five editions share one static price sheet: US (`us-online`, USD), Moscow (`ru-moscow`, RUB), Taiwan (`tw-online`, TWD), Korea (`kr-online`, KRW) and Japan (`jp-online`, JPY). Each is a curated list of exact boards with its own ledger and publication clock. A naive importer overwrites yesterday's price; this project keeps the evidence, its interpretation and the decision to publish separate, so it can explain both a price and a gap.
## Available now
Seventeen registered sources (ten US, three Moscow, one Taiwan, one Korea, two Japan), a local demo, daily collection commands, operator coverage views and the combined sheet. The daily `daily tick` (13:05 MSK) and its LaunchAgent runner were installed at cutover on 2026-12-28; the public v2 sheet refreshes daily while the Mac is awake. Restore and reliability are unproven. [Current state](docs/STATE.md)
## Try it locally
You need Node.js 24 and npm. Run `npm ci`, then `npm run demo` for a synthetic end-to-end run, or `npm run serve` and open <http://127.0.0.1:3000/> or `/coverage`. These are saved and synthetic examples, not today's prices. The demo, default server and tests use a disposable embedded PostgreSQL, ignore `DATABASE_URL` and never contact a store.
- `npm run page:manual` writes an empty notice to `.local/public-page/manual.html`.
- `npm run page:public` writes the sheet from accepted publications to `.local/public-page/index.html`; `npm run page:sync` updates the sibling portfolio. Neither contacts a store, and both need all market database URLs.
- `npm run manual:offer -- <add|list|remove>` edits `data/manual-offers.json`; run `page:sync` afterwards.
- `npm run validate` runs the type check, tests and document budgets.
## How it fits
Capture evidence → interpret claims → publish a complete snapshot → PostgreSQL ledger → shopping offers and coverage. "Complete" means within the declared collection boundary, not the whole store. Each store is one file, `src/sources/KEY/source.ts`, listed in `src/sources/registry.ts` and pinned by release; ordinary US product pages share the `productPage` reader. The code is strict TypeScript with SQL-first PostgreSQL migrations, Kysely and NestJS. Collection runs as a job, HTTP is read-only, and no application server has to stay up. [Architecture map](docs/architecture.md)
## Real operation
Each market has a persistent direct-session database and a private evidence store: `GPU_LEDGER_US_DATABASE_URL`/`_EVIDENCE_DIR`, `GPU_LEDGER_RU_…`, `GPU_LEDGER_TW_…`, `GPU_LEDGER_KR_…` and `GPU_LEDGER_JP_…`.
- `npm run daily -- tick` needs every market's database URL and evidence directory. The sheet commands need all market database URLs.
- Single-market commands choose with `GPU_LEDGER_MARKET` (default `ru-moscow`) and use `GPU_LEDGER_EVIDENCE_DIR`; `DATABASE_URL` is their fallback when the market's own URL is unset.

Collection, approval and public delivery are separate steps: a local sheet file is not a deployment, and fixtures, status reads and backup manifests do not prove reliability or recovery. See [operations](docs/operations.md), [recovery](docs/recovery.md) and the [source register](docs/sources/register.md).
## Development
Work runs in focused rounds: [working instructions](AGENTS.md). Git records outcomes, and the architecture page links decisions by subject.
