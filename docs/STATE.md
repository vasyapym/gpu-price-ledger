# State

## Product

Daily, provenance-backed GPU comparisons in two independently pinned live editions: United States (`us-online`, USD) and Moscow (`ru-moscow`, RUB). Curated exact-board watchlists, not a census of either market.

## Now

**Step 5 OPEN — live operation.** Ledger, collector, review, paired sheet, projection and recovery tooling are implemented. One operator runs foreground commands sequentially; no scheduler, reliability certification or restore proof is established.

Open round: none.

## Last round

**R4 · US online edition** — added four US source contracts, sparse `us-1` catalog/watchlist, separate US live database/evidence binding, currency/market selector, typed projections, combined US-first/Moscow second static sheet and paired portfolio sync. [ADR 0013](decisions/0013-us-online-market-and-sparse-coverage.md) records the deployment, uncommissioned ASUS gap and the commissioning exception: the live US ledger was bound before the literal pin freeze/PCNation opportunity and ratified post-binding with zero digest change (authoritative commit `ba56e1b`). No scheduler, Step 6 acceptance or reliability claim.

## Last observed

As of 2026-12-20 ~22:07 MSK (operator observation):

- **US (`us-online`):** ledger `547a0244-9aea-41e5-94f7-fa23bbbeb5ee`, enrollment `[2026-12-20, 2026-12-27)` Eastern. Dec 20 collect: three captured/held baselines approved by literal digest (decisions 7–9, publications 1–3): Beach Audio MSI `G506T-16V2CBP` **$962.02** (tax excluded), HSSL same MSI **$967.88** (tax excluded), both shipping unknown — one same-lane comparison; Staples PNY `VCG50608DFXPB1-O` **$461.29** (tax unknown, shipping unknown). ASUS eShop failed `CONNECT` before HTTP; ordinary retry ineligible, retained unpriced gap. PCNation untested (no traffic).
- **RF (`ru-moscow`):** publication 1 unchanged — Regard 3 boards (51,990 / 119,990 / 219,990 ₽; checked 16:25 МСК, edition 16:42 МСК); Citilink remains a tracked gap with its stop/cooldown. RF enrollment and golden identity unchanged.
- **Public:** deployed `https://vasyapym.github.io/gpu-price-ledger/` renders the combined static sheet (6 amount links: 3 US + 3 RF; independent datelines; no JS) from accepted publications; paired sync sheet commits `2c8a74c`, `659e39a`, `bae9360`; final resync `unchanged`.

## Owed

- **US acquisition:** next ordinary enrolled Eastern slot (ordinarily Dec 21 from 09:00 ET, `[09:00, next midnight)` America/New_York) after Moscow-date allowance/stop checks; include ASUS eShop USA and inspect its first successful baseline separately. No same-slot retry, backfill or automatic extension; later enrolled days are manual operator work.
- **RF acquisition:** continue Regard daily and establish Citilink retained captures after resumption checks; Citilink 429/stop and two-source sign-off remain open. One `collect --live` per authorized day; no backfill. [Operations](operations.md)
- **Sources:** PCNation remains an untested expansion lead (missed pre-freeze opportunity); any positive needs supplemental admission and deployment-evolution path. Quill non-independent; Staples TUF excluded. [Register](sources/register.md)
- **Delivery/commissioning:** paired export needs explicit `GPU_LEDGER_OTHER_DATABASE_URL`; run publication writers and portfolio sync sequentially; repair failed delivery from accepted ledger without reacquiring. Verify next ordinary day and deployed URL; scheduling decision open.
- **Recovery:** restore not rehearsed (PG18 clients unavailable; exit 4); no Neon backup yet — settle destination, independent copy, loss/retention. [Recovery](recovery.md)
- **Reliability:** partial enrollment, missing/held cells, ASUS gap and Citilink stop mean no reliability or clean-window claim. Step 5 OPEN.

These are independent gates, not requests to run live work. A collection can succeed without publication; publication does not prove a reliable study.
