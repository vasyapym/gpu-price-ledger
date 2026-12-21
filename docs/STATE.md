# State
## Product
Two curated exact-board GPU editions share one static sheet: United States (`us-online`, USD) and Moscow (`ru-moscow`, RUB). Each market has its own accepted publication clock.
## Now
**Step 5 OPEN — live operation.** Manual foreground collection, review and delivery; no scheduler, reliability certification or restore proof. Step 6 not accepted.
Open round: none.
## Last round
**R6 · live KNS setup, manual offers.** KNS provisioned on fresh Neon DB/evidence root and collected 2026-12-22 01:00 MSK; quarantined `HARD_GATE` (live DOM differs from parser; page shows `SoldOut`/«Ожидается», 138 432 ₽ VAT included). Enrollment accepts `--opens-at HH:MM`; manual offers (`data/manual-offers.json`, `npm run manual:offer`) merge into the market cut (CompDay, three Moscow boards, Dec 21 captures). R5: KNS implemented offline ([ADR 0014](decisions/0014-supplemental-acquisition-deployment-and-common-market-cut.md)). R4 exception ([ADR 0013](decisions/0013-us-online-market-and-sparse-coverage.md)) is not a precedent.
## Last observed
- **Public:** [sheet](https://vasyapym.github.io/gpu-price-ledger/) synced 2026-12-22 01:00 MSK: nine amount links, five contributing sellers, five priced exact boards, four same-lane comparisons.
- **US:** last live observation Dec 20; ledger `547a0244-9aea-41e5-94f7-fa23bbbeb5ee`, enrollment `[2026-12-20, 2026-12-27)` Eastern. Publications 1–3: Beach Audio and HSSL on the same MSI, Staples on PNY. ASUS eShop `CONNECT` failed before HTTP; still unpriced.
- **Moscow:** Regard publication 1 (Dec 20) plus CompDay manual quotes (Dec 21 captures); Citilink unpriced after 429; KNS quarantined, not public.
## Owed
- **KNS:** fix parser for current live DOM and out-of-stock branch; do not approve the quarantined capture. [Operations](operations.md)
- **Originals:** next eligible enrolled local slots only; check Moscow-date allowances first. Include ASUS in ordinary US collection; continue Regard. Citilink stop/cooldown and RF two-source sign-off remain open; Regard export stays stopped. No forced retry, backfill or automatic extension. [Register](sources/register.md)
- **Delivery:** run writers and sync sequentially; verify the deployed sheet. Repair failed delivery from accepted publications without reacquisition. Scheduling undecided.
- **Recovery:** no Neon backup or rehearsed restore; PG18 clients unavailable at last attempt (exit 4). Settle destination, independent copy, loss and retention. [Recovery](recovery.md)
- **Reliability:** later-day operation, missing/held cells and clean-window evidence remain open. Collection is not publication; publication is not reliability.
