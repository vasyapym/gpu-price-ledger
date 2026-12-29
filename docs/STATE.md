# State
## Product
Five curated exact-board GPU editions share one static sheet: US (`us-online`, USD), Moscow (`ru-moscow`, RUB), Taiwan (`tw-online`, TWD), Korea (`kr-online`, KRW) and Japan (`jp-online`, JPY). Each has its own ledger and publication clock.
## Now
**Round R8 is closed (2026-12-28); step 4 stays open.** Aim: more sources and automatic updates, on one v2 ledger per market ([ADR 0015](decisions/0015-source-releases-one-ledger-per-market.md)). The v2 code ran live at cutover on 2026-12-28.
- **Step 4, new stores: done (6 admitted in code).** `cd1bac5` added `productPage`, PCNation, SabrePC and Aztek Computers; the current change adds Jar Hearts, WAN Technologies and Valence Connected. The registry has 17 sources: 10 US, 3 Moscow, 1 Taiwan (`sinya`), 1 Korea (`compuzone`) and 2 Japan (`pckoubou`, `dospara`). TW/KR/JP ledgers are live; TW/JP baselines approved 2026-12-29; Korea's first capture is quarantined (`UNSUPPORTED_CHARSET`), baseline pending.
- **Step 5, automatic updates: cutover ran 2026-12-28.** `daily tick`, the host lock and the `ops/tick.*` runner landed in `fd0216a`, `6073cc1`, `9fc350d` and `c4169b6`. Both ledgers were migrated, provisioned and evidence-bound; 10 sources admitted by tick; 4 US and 1 Moscow baselines approved; LaunchAgent installed; first v2 sheet synced with 5 offers. Later-day reliability and backup gates stay open.
- **Step 6, documents: done** with this change. ADR 0015 supersedes 0014 and the membership rule of 0013, ADR 0012 records its replay exception as removed, and the register points to the code.
- **Next:** approve KR `compuzone` and US `jarhearts`, `wantechnologies`, `valenceconnected` baselines; full local-day windows (`opens_local` 00:00) enrolled from 2026-12-30 for RU/TW/KR/JP, 2026-12-31 for US; `daily tick` runs daily at 13:05 MSK while the Mac is awake ([operations](operations.md)).
- **v1:** old ledgers are a read-only archive reachable only from tag `ledger-v1`; current code refuses those databases. On 2026-12-28 `main` (`c6e3c48`) and the tag were pushed to origin.
- These are R8's step numbers. Older project gates for live operation and public export stay open.
## Last round
R6, live KNS setup and manual offers, was the last closed round before R8; R8 is now closed, with step 4 open.
## Last observed
v2 live 2026-12-29: RU Regard, TW Sinya (NT$25,590), JP PC Koubou (¥172,800) and Dospara (¥71,800) published; KR Compuzone quarantined `UNSUPPORTED_CHARSET`; US not collected (manual offers bridge). Sheet: 4 editions, 11 offers. 2026-12-28: US publications 1–4 (HSSL 967.88, PCNation 580.92 out, SabrePC 953.04 out, Aztek 1,002.80; Beach Audio quarantined `PRICE_MISSING`, Staples HTTP 403, ASUS eShop `CONNECT` gap); Moscow publication 1 (Regard 3 offers; Citilink and KNS quarantined).
v1 archive last synced 2026-12-22 01:00 MSK: nine amount links, five contributing sellers, five priced exact boards and four same-lane comparisons.
- US, last v1 live Dec 20: publications 1–3. ASUS eShop failed at `CONNECT`. v1 enrollment ended 2026-12-27.
- Moscow v1: Regard publication 1 (Dec 20) and CompDay manual quotes (Dec 21). Citilink unpriced after HTTP 429; KNS quarantined Dec 22.
## Owed
- Sources: KNS's live page differed from its parser and showed the item sold out; prove that branch before approving any KNS result, and never approve the v1 capture. Respect the Citilink stop. The Moscow two-source sign-off is open. No forced retry or backfill.
- Delivery: deployed sheet updated 2026-12-28 with 5 offers and checked. Repair a failed delivery from accepted publications, without reacquiring.
- Recovery: no hosted backup or rehearsed restore exists; the last attempt exited 4 because PostgreSQL 18 clients were missing. Destination, independent copy, acceptable loss and retention are undecided ([recovery](recovery.md)).
- Reliability: later-day operation, missing and held cells, and a clean window are unproven. Collection, publication and reliability are separate claims.
