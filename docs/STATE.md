# State
## Product
Two curated exact-board GPU editions share one static sheet: US (`us-online`, USD) and Moscow (`ru-moscow`, RUB). Each has its own ledger and publication clock.
## Now
**Round R8 is closed (2026-12-28); steps 4–5 stay open.** Aim: more sources and automatic updates, on one v2 ledger per market ([ADR 0015](decisions/0015-source-releases-one-ledger-per-market.md)). The v2 code has landed but has never run live.
- **Step 4, new stores: OPEN.** `cd1bac5` added `productPage`, PCNation, SabrePC and Aztek Computers: three of at least four. The registry has 10 sources, 7 US and 3 Moscow.
- **Step 5, automatic updates: OPEN.** `daily tick`, the host lock and the `ops/tick.*` runner landed in `fd0216a`, `6073cc1`, `9fc350d` and `c4169b6`. Cutover has not run. The two v2 databases are empty, and the private env file holds only their URLs: no migration, provisioning, evidence root, enrollment, tick, approval or LaunchAgent.
- **Step 6, documents: done** with this change. ADR 0015 supersedes 0014 and the membership rule of 0013, ADR 0012 records its replay exception as removed, and the register points to the code.
- **Next:** admit at least one more store (step 4), and the owner runs the cutover in [operations](operations.md) (step 5). Neither waits for the other.
- **v1:** the old ledgers become a read-only archive. Until cutover, live v1 runs come only from tag `ledger-v1`; current code refuses those databases. On 2026-12-28 `main` (`c6e3c48`) and the tag were pushed to origin.
- These are R8's step numbers. The older project gates for live operation (Step 5) and public export (Step 6) stay open.
## Last round
R6, live KNS setup and manual offers, was the last closed round before R8; R8 is now closed, with steps 4–5 open.
## Last observed
Everything here is v1 history; there is no v2 live observation. The public sheet was last synced 2026-12-22 01:00 MSK with nine amount links, five contributing sellers, five priced exact boards and four same-lane comparisons.
- US, last live Dec 20: publications 1–3 (Beach Audio and HSSL on the same MSI board, Staples on PNY). ASUS eShop failed at `CONNECT` and is unpriced. The v1 enrollment ended 2026-12-27.
- Moscow: Regard publication 1 (Dec 20) and CompDay manual quotes (Dec 21). Citilink is unpriced after HTTP 429. KNS was quarantined on Dec 22 and is not public.
## Owed
- Sources: KNS's live page differed from its parser and showed the item sold out; prove that branch before approving any KNS result, and never approve the v1 capture. Respect the Citilink stop. The Moscow two-source sign-off is open. No forced retry or backfill.
- Delivery: check the deployed sheet after the first v2 sync. Repair a failed delivery from accepted publications, without reacquiring.
- Recovery: no hosted backup or rehearsed restore exists; the last attempt exited 4 because PostgreSQL 18 clients were missing. Destination, independent copy, acceptable loss and retention are undecided ([recovery](recovery.md)).
- Reliability: later-day operation, missing and held cells, and a clean window are unproven. Collection, publication and reliability are separate claims.
