# Source feasibility probe — 2026-12-19

Feasibility spike for Step 1 of `docs/decisions/0002-source-gate-step-1.md`.

- **Probe date/time:** 2026-12-19, ~02:04 MSK (UTC+3).
- **Client:** plain `curl` with honest UA `gpu-price-ledger-feasibility/0.1`; no browser automation, JS execution, CAPTCHA solving, proxy rotation, login, or bypasses.
- **Scope:** public homepages, `robots.txt`, and public legal pages only. No product/offer/price payloads were stored. No permission is claimed from a public URL.

## Summary matrix

| Candidate | Public HTTP probe without bypass | robots.txt snapshot | Legal / permission review | Decision |
|---|---|---|---|---|
| DNS (`dns-shop.ru`) | Homepage returns a Qrator QAUTH JavaScript challenge page, not the storefront. | Saved: `robots/dns-shop.txt`; `User-agent: *`, `Allow: /`, disallows query URLs, search, cart, profile, etc.; sitemap declared. | Terms not reviewed because standard HTTP is challenged; permission unknown. | **Blocked for public collection; permission unknown; disabled.** |
| Citilink (`citilink.ru`) | Homepage returns full HTML (~1.0 MB) for a normal HTTP client. | Saved: `robots/citilink.txt`; groups observed for Yandex, Googlebot, Applebot; no `User-agent: *` group in this snapshot; sitemap declared. | User agreement (`/doc/agreement/`, also linked as `/about/agreement/`) says use of site materials/content is permitted only with the rightsholder's consent; privacy policy at `/about/privacy-policy/`. Permission unknown. | **Permission review required; disabled.** |
| Regard (`regard.ru`) | Homepage returns full HTML (~2.1 MB) for a normal HTTP client. | Saved: `robots/regard.txt`; `User-agent: *` group allows category/configurator pages and disallows query strings, cart, profile, etc.; sitemap declared. | User agreement (`/about/legal/user_agreement`) grants only a limited revocable license to use the site as intended and says content use requires the Administration's permission. | **Permission review required; disabled.** |
| OnlineTrade (`onlinetrade.ru`) | Homepage returns a Servicepipe JavaScript challenge/captcha loader, not the storefront. | Saved: `robots/onlinetrade.txt`; disallows many paths and query variants, adding search, cart, etc. | Terms not reviewed because standard HTTP is challenged; permission unknown. | **Blocked for public collection; permission unknown; disabled.** |

## Observed legal excerpts (short quotations; pages not saved)

### Citilink
- URL: `https://www.citilink.ru/doc/agreement/` (footer also links `/about/agreement/`).
- §5.2: «Использование материалов (контента) Интернет-сайта допускается исключительно с согласия Правообладателя, а в отдельных случаях по указанию Правообладателя требуется также дополнительное согласие третьих лиц.»
- §5.1 states the agreement is not a license agreement and does not grant rights to intellectual-property objects.
- Footer observed a «Для вебмастеров» link to `https://advcake.com/lp/citilink/` and corporate/B2B link `/about/corporate/` — possible permission/affiliate contact routes, not approved yet.

### Regard
- URL: `https://www.regard.ru/about/legal/user_agreement`.
- The agreement says intellectual-property objects and content may be used only with the Administration's permission; the user receives a simple (non-exclusive), revocable license to use the Site for its intended purpose, non-transferable to third parties.
- Footer publicly advertises: «Прайс-лист (4.5 Мб)» linked at `/api/site/pricelist`, «Обновлен 19.12.26». **Not downloaded** pending permission/terms review; recorded only as an acquisition lead.
- Public legal index: `https://www.regard.ru/about/legal`.

### DNS and OnlineTrade
- No legal terms reviewed because standard HTTP responses were anti-bot challenges. Their `robots.txt` files were fetched and saved. No bypass attempted.

## Capture spike result

The Step 1 capture spike did **not** capture an offer/price sample: no source is permitted yet and two sources challenge plain HTTP. The probe itself is the feasibility evidence; the product-capture gate remains blocked. No accepted product rows exist.
