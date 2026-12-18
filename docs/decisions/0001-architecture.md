# DECISION-1 — GPU price/seller/demand aggregator architecture

## Question
How should the system be shaped so that the first version can run daily for the Russian GPU market on a zero budget while growing for years into a multi-country, multi-source price, seller, and demand aggregator with heterogeneous source trust and without fragile scraping?

## Decision (user's word)
Adopted option **B — snapshot ledger** (the thinker's recommended architecture). User's words, verbatim: "we can ok do B".

- Decision-maker: owner (user), in this session.
- Brief: `1-gpu-price-tracker-architecture.md` (opened the question, n=1).
- Status: adopted; no code or repository changes yet.

## Adopted design and path (harvested thinker reply, placed by command)
The adopted architecture is the thinker's refined `decisions` and `architecture` blocks from `replies/1-gpu-price-tracker-architecture.md` (sha256 `c94adb41e261b02ca66ca831505f297a4e55f917defa2c4e4fccf348d34bbe5d`), decoded mechanically from the ⏎-joined blocks. It is reproduced verbatim below so later briefs can carry it whole. Our only corrections are transport-level, recorded under "Transport repairs (ours)" below.

### Thinker decisions (12)
1. Build a modular monolith with independently runnable collector and web entry points, PostgreSQL and a local content-addressed evidence store. Daily collection by one maintainer does not justify distributed infrastructure.
2. Use TypeScript in strict mode, supported Node.js LTS, NestJS for HTTP/module composition, SQL-first PostgreSQL migrations and Kysely for typed queries. The owner already knows this ecosystem; the hard problem is source semantics, not CPU performance. No Rust service until profiling identifies a suitable boundary.
3. Adopt an evidence ledger with atomic publication of complete market snapshots. Current offers are initially a query over the latest accepted snapshot, not a mutable second copy of the data. This removes reconciliation, deletion and recovery machinery from the daily hot path.
4. Launch with two or three independently operated RF stores, one explicitly selected price region per source, RUB, new standalone desktop graphics cards. A small reliable overlapping assortment is more valuable than a nominally national crawl.
5. ask: Is a clearly labeled Moscow shopping view acceptable as the first Russian view? | else: nationwide offers only — admit only sources declaring nationwide price and availability; do not extrapolate regional offers, even if this delays launch.
6. ask: Is it acceptable to exclude used cards, private sellers and conditional membership/credit prices from the default comparison? | else: expose separate condition and eligibility lanes from launch, with additional moderation and source-specific validation; never merge their minima.
7. Treat store, seller, listing, physical board variant and GPU configuration as different identities. Marketplace offers and different VRAM versions make collapsing any of these costly to reverse.
8. Prefer authorized structured data; reject sources requiring continual bypasses. Source permission and commercial availability cannot be inferred from a public URL. Source feasibility is the first delivery gate.
9. Publish a daily shopping snapshot with explicit observation time, scope, freshness and coverage. Never infer a sale from a missing listing. Demand begins as named proxies, not a synthetic sales estimate.
10. Local operation is the guaranteed zero-subscription deployment. Public uptime and uninterrupted daily collection require a running machine and connectivity, neither of which a free tier guarantees.
11. Accept complete-snapshot sources in v1. A complete snapshot means complete traversal of a declared collection boundary, not knowledge of the entire store. Delta ingestion is a later, separately specified acquisition capability; pretending every source has identical absence semantics is a correctness bug.
12. Separate acquisition eligibility, interpretation correctness and shopping eligibility. A validly collected observation can be unsuitable for comparison without being discarded. This preserves useful evidence while keeping the shopping experience trustworthy.

### Thinker architecture (recommended design + delivery path)
RECOMMENDATION — GPU market ledger
A single repository and database. Two processes share application modules, not HTTP calls: `worker` acquires and interprets evidence; `web` serves read-only queries and server-rendered shopping pages. A local CLI runs imports, replays, reviews and maintenance through the same application services. The durable asset is a history of what identifiable sellers offered, where, on what terms, with evidence and known uncertainty.
The central abstraction is a published market snapshot, not a scraper, product document or mutable offer. For a given collection scope and scheduled slot, zero or one interpretation is authoritative. A reader sees either the previous complete snapshot or the new complete snapshot, never an intermediate crawl.
Product promise: “These are the offers we could verify from these sellers, for this market, under these conditions, at these times.” Never claim the lowest price in Russia, exhaustive inventory, nationwide delivery or actual transaction volume without evidence.
Dependency direction: source adapters → acquisition contracts ← runner → interpretation → publication → read queries. Catalog and market rules are pure dependencies of interpretation. Source adapters never import query, database or publication modules. The web application cannot initiate collection.

ALTERNATIVES — same evaluation axes
A. Minimal change from a first working importer: store-specific scripts upsert one current-offers table, append daily CSV exports; optimize for first visible result. Deletion: scripts disappear independently, current rows survive, interpretation cannot be reconstructed reliably. Variation: good for homogeneous retailer feeds, poor for marketplaces and corrections. Surface: readers know source keys and null conventions. Fit: familiar CRUD, no legacy to preserve. Locality: every new price meaning touches importer, table and UI. Way back: lost evidence and merged identities cannot be recovered. Path: 1 import one feed; 2 publish table; 3 add stores and dated exports. Choose for a disposable feasibility demo, not the product.
B. Recommended snapshot ledger: optimize for acquisition failures, reproducibility and one-person operation. Deletion: removing an adapter stops future capture only; dropping the current view loses no data; deleting expired bodies limits reparsing but preserves permitted facts. Variation: feeds/pages, retailer/marketplace, regional/national, complete/partial evidence and differing price terms. Surface: adapters describe source evidence, publication selects a complete interpretation, readers consume shopping DTOs. Fit: conventional relational backend with an unusually simple atomic handoff. Locality: source changes stay in an adapter and fixtures; identity corrections in catalog rules; comparison changes in read policy. Way back: identity grain and historical observation semantics are expensive to change; job execution, storage and serving are replaceable. Path: numbered delivery below.
C. Object-store-first lake with independent extraction jobs, event stream and warehouse projections: optimize for many teams, high-frequency heterogeneous sources and repeated large backfills. Deletion: raw partitions survive loss of compute or marts; losing schema registry/checkpoints complicates recovery. Variation: excellent for independent consumers and heavy analytics. Surface: event contracts, partitions, offsets, late data and consistency windows. Fit: new project has no teams or infrastructure to amortize this. Locality: adapters local, semantic changes cross producers, jobs and marts. Way back: distributed ordering, duplicated facts and operational costs. Path: 1 archive manifests; 2 batch materialize Parquet; 3 build serving database; 4 introduce streaming only when latency warrants. Choose when independent workloads overwhelm a measured PostgreSQL deployment and funded operations exist.

BOUNDARIES AND FILES
`apps/worker` CLI and scheduled task; `apps/web` Nest controllers, OpenAPI, SSR templates and small client charts. No separate SPA initially.
`src/acquisition` HTTP policy, evidence, leases; `src/sources/<key>/` descriptor, discovery, decoder, fixtures, expectations; `src/catalog` normalization, identity, review; `src/market` money, geography, seller and offer rules; `src/ingest` orchestration, quality, publication; `src/query` comparison and history SQL; `src/signals` demand; `src/db` repositories; `db/migrations`; `ops` backup, restore, scheduling, runbook.
Keep domain functions plain TypeScript. Nest composes ports at entry points. No source-specific switch in catalog, SQL projections or UI. A source decoder receives saved bytes, never a database or unrestricted network client. Separate acquisition from decoding so a broken decoder can be fixed without another crawl.
Do not create a framework of abstract base scrapers, generic repositories, domain events or dependency-injection tokens for every function. The first real source gets concrete code; the second proves which variation points belong in the shared contract. Extract shared parsers only when they share semantics, not merely syntax.
Use PostgreSQL 16+; a single workspace, pinned dependencies, strict TypeScript, generated database types and explicit SQL migrations. Use runtime schemas at untrusted boundaries. Parse feeds with maintained streaming XML/CSV libraries and HTML with a non-executing parser. Use built-in HTTP facilities where practical. Browser automation is not a foundational dependency.
No authentication, account system, payment integration, recommendations engine, vector search, generalized e-commerce catalog or administrative SPA in MVP. A review CLI and a useful shopping page are sufficient. These exclusions are deliberate delivery boundaries, not missing infrastructure.

SOURCE ENTRY GATE
Investigate RF retailer candidates such as DNS, Ситилинк and Регард, plus smaller stores willing to share YML/XML/CSV exports. These are leads, not claims of permitted feeds, working APIs or scrapeability. Start by seeking seller-supplied exports; request permission where uncertain. No dependence on affiliate approval. A local file import is a first-class adapter, not proof of unattended acquisition.
Maintain a reviewed source register: owner, allowed origins, contact, terms/robots review date and URLs, permitted collection, retention and republication, attribution, quota, region selection, identifiers, price definitions, pagination/completeness semantics, expected cadence and sample evidence. Permission unknown means disabled for public use; prohibited acquisition means no collection. Recheck on changes and periodically.
In order: authorized API/export, documented structured feed, permitted public structured Product/Offer metadata, narrowly scoped semantic HTML. No private endpoint reverse engineering, login automation, CAPTCHA workarounds, paid proxies or headless browser dependency. Prefer stable IDs and semantic attributes to CSS paths; never silently fall back to a different price type. Detect anti-bot/error bodies even on HTTP 200. If a source cannot reliably expose seller, variant, region or actual price, reject or quarantine it. No scraping is layout-proof.
Acceptance gate: two permitted independent sources with overlapping configurations, stable seller/listing identity, working links and a week of observed daily behavior including change/failure checks. If unsuccessful, keep the catalog, fixture-backed demo and authorized manual imports usable; report coverage as blocked, not solved. Do not design around an assumed free production feed.
Run the acquisition feasibility experiment before investing in the full schema. For each candidate, record `permission`, `automatable_without_bypass`, `seller_identifiable`, `region_identifiable`, `price_semantics_known`, `stable_item_key`, `enumeration_boundary`, `publication_allowed`, `daily_request_budget`, `overlap`, `failure_modes`. A single unknown mandatory field is a research item, not a positive result.
Prefer one category export containing hundreds of offers to hundreds of product-page requests. Estimate daily requests as discovery pages + required detail pages + permitted retries. Reject an acquisition strategy whose normal workload already approaches its allowed quota. Cache stable product metadata separately from volatile offer evidence where the source permits it.
Define assortment boundaries precisely: e.g. a retailer's documented new-desktop-GPU category in a fixed region, or an explicitly maintained watchlist of product IDs. A watchlist is an excellent low-maintenance starting point when category enumeration is unreliable. It cannot support claims about category-wide seller coverage or new-product discovery.
Source onboarding deliverable: a versioned descriptor, reviewed acquisition policy, captured or synthetic fixtures, expected normalized rows, documented blind spots, a known-good baseline and an operational kill switch. A source is not “integrated” merely because its parser returns data today.

CANONICAL MODEL — three levels
`gpu_family` is a marketed processor model, e.g. NVIDIA GeForce RTX 4060 Ti; `gpu_config` is a comparison class including VRAM, memory type and desktop/mobile form; `board` is a purchasable manufacturer's variant, including OC, cooling, revision and manufacturer part number where known. Never merge 8 GB with 16 GB, Ti with non-Ti, SUPER with base, or desktop with laptop. A family page groups configurations; one configuration compares substitutable cards; one board compares the exact product. Store GPU vendor separately from board brand.
Curate a seed catalog of about 10–20 configurations and known boards covering overlap, not the entire hardware universe. Stable internal IDs; aliases are data. Maintain verified GTINs and brand-scoped MPNs as identifiers, not title-derived primary keys. Preserve original title and attributes. Normalize Unicode NFKC, case, whitespace and controlled unit/brand aliases for matching only. Preserve meaningful punctuation in MPNs, suffixes and distinctions such as GDDR6 versus GDDR6X. Parse specific longest model tokens first using token boundaries and explicit dictionaries; reject bundles, whole computers, coolers, mobile and ambiguous listings. Do not use embeddings or fuzzy similarity to auto-publish.
Identity resolution in order: verified source-item binding guarded against identifier reuse; verified GTIN or brand+MPN; unique exact configuration from complete discriminating attributes. Any contradictory strong evidence goes to review even when a binding exists. Configuration-only matches may enter the configuration lane with `board=null`, never an exact-board comparison. Unresolved means staged, not guessed. CLI review creates versioned bindings with reason, actor and evidence; corrections supersede interpretations, never rewrite captured history.
Make identity decisions explainable, not probabilistic. Store the evidence used, rule identifier and rejection reasons. A match is valid only at the most specific level justified by the evidence. An exact configuration does not imply an exact board; a matching brand and GPU do not imply a particular manufacturer's revision.
type Resolution =
  | { kind:'board'; configId:Key; boardId:Key; via:'binding'|'gtin'|'mpn'; evidence:string[] }
  | { kind:'config'; configId:Key; via:'binding'|'attributes'; evidence:string[] }
  | { kind:'review'; reason:'CONFLICT'|'AMBIGUOUS'|'INSUFFICIENT'|'REUSED_KEY'; candidates:Key[] }
  | { kind:'excluded'; reason:'NOT_GPU'|'BUNDLE'|'MOBILE'|'OUT_OF_SCOPE' };
Resolution procedure: collect all recognized strong identifiers before choosing a winner. If two verified identifiers resolve to different boards, stop. If a recognized board contradicts explicit VRAM, processor or form evidence, stop. Otherwise accept the board; absent board evidence, intersect the configuration candidates for every reliable supplied discriminator and publish only a singleton. Missing information is not a contradiction, but cannot disambiguate multiple candidates.
Normalize unit evidence using hardware conventions and source context: an advertised 8 GB GPU maps to the catalog's 8192 MiB class, not a decimal-byte conversion. Never infer GPU VRAM from an unrelated number in a computer listing. Treat memory technology, suffixes and board revisions as discriminators wherever materially different products exist.
Catalog identifiers must be immutable and never recycled. Correcting a display label is distinct from changing a product's identity. For merges/splits, record successor relationships and review affected bindings; do not cascade-delete historic observations or silently move their product identity.
Review workload is a product metric: group unresolved rows by source item and stable fingerprint, show affected offers and dates, prioritize repeated/high-coverage ambiguity, and resolve once per identity rather than once per daily appearance.

CORE CONTRACTS — source-independent TypeScript
type Key = string; // opaque; scope uniqueness enforced in SQL
type Money = { minor: string; currency: string }; // unsigned integer string, ISO 4217
type Stock = 'in_stock'|'out'|'preorder'|'unknown';
type Terms = 'regular'|'member'|'coupon'|'credit'|'unknown';
type Tax = 'included'|'excluded'|'unknown';
type Scope = { id:Key; source:Key; country:string; region:string|null; locale:string; channel:string; assortment:Key; timezone:string };
type RequestSpec = { key:Key; url:string; profile:Key; purpose:'index'|'detail'|'feed' };
type Capture = { id:Key; requestKey:Key; fetchedAt:string; verifiedAt:string; finalUrl:string; status:number; sha256:string; bytes:Uint8Array };
type EvidenceRef = { captureId:Key; locator:string; fields?:Record<string,string> };
type Candidate = {
  itemKey: Key; listingKey: Key; sellerKey: Key; sellerName: string; url: string;
  title: string; brand?: string; mpn?: string; gtin?: string; attrs: Record<string,string>;
  condition: 'new'|'used'|'refurbished'|'unknown'; stock: Stock;
  price?: Money; terms: Terms; tax: Tax; shipping?: Money;
  regionEvidence:string; sourceUpdatedAt?:string; evidence:EvidenceRef[];
};
type Issue = { code:string; severity:'row'|'scope'; locator?:string; detail:string };
type Page = { rows:Candidate[]; next:RequestSpec[]; declaredTotal?:number; terminal:boolean; issues:Issue[] };
type Coverage = {
  kind:'category'|'watchlist'|'feed'; expectedKeys?:readonly Key[];
  expectedCount?:number; observedCount:number; terminalReached:boolean;
  missingRequests:Key[]; failedRequests:Key[]; conflicts:Key[];
};
interface Adapter {
  readonly key:Key; readonly version:string;
  seeds(scope:Scope):RequestSpec[];
  decode(scope: Scope, capture: Capture): Page;
}
`itemKey` identifies source merchandise, `listingKey` a sale listing and `sellerKey` a source-scoped merchant. A direct retailer has an explicit merchant key. Never derive identity from price, title or result position. A canonical URL path is acceptable only when its stability has been verified. `profile` selects a reviewed regional request configuration; adapters cannot supply arbitrary credentials or transport options.
The runner associates evidence with the current capture and validates any references to earlier captures in the same run. A candidate may combine category and detail evidence. When a source requires assembling multiple documents, give that adapter an explicit pure assembly function over decoded documents; never smuggle cross-request state into the decoder.
Enforce deterministic replay: same ordered capture manifest + adapter build + immutable rule/catalog inputs → same canonical staged output. No wall-clock reads, random IDs, database lookups or HTTP inside decoding. Hash canonical output in replay tests; exclude generated persistence IDs from the hash.
Bound traversal by reviewed request count, page count, depth, time and decompressed bytes. Duplicate request keys with different destinations, pagination loops, unexpected redirects and a reached safety cap are incomplete traversal, not successful termination.

MONEY — exact, source-locale parsing before this boundary
function minorUnits(decimal: string, exponent: number): string {
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 4) throw Error('currency');
  const m = /^(0|[1-9][0-9]*)(?:[.]([0-9]+))?$/.exec(decimal);
  if (!m || (m[2]?.length ?? 0) > exponent) throw Error('amount');
  const n = BigInt(m[1] + (m[2] ?? '').padEnd(exponent, '0'));
  if (n > 9223372036854775807n) throw Error('overflow');
  return n.toString();
}
Use a versioned ISO currency exponent table, never assume two decimals. An adapter accepts only its documented grouping, decimal separator and currency; reject ranges, installment amounts, ambiguous separators and zero purchase prices. Zero shipping is valid; missing shipping is unknown. No floating-point monetary arithmetic.
Before BigInt conversion, bound the input length to the maximum representable amount for the currency; reject exponents outside the configured currency definition. Store monetary amounts in PostgreSQL bigint; configure the driver to return them as decimal strings. Monetary JSON fields are strings even when today's values fit JavaScript's safe integer range.
Represent the quoted purchase price separately from struck-through list price, discount percentage, monthly installment and shipping. Never reconstruct a purchase price from discounts or monthly payments. If a regular offer and membership offer coexist, emit distinct terms rows with distinct provenance; only the regular row competes by default.

POSTGRESQL — logical migration specification
Use bigint identity PKs internally, stable public slugs/IDs, timestamptz UTC, explicit FKs and CHECKs for all finite vocabularies, ISO country/currency reference tables. `U` means unique, `?` nullable. Keep typed facts relational; JSONB is for evidence, policy versions and source-specific attributes.
source(id,key U,store_name,homepage,enabled); source_policy(id,source_id,version,rights,trust_class,limits,reviewed_at,U(source_id,version))
market(id,country,region?,display_name,tz,U NULLS NOT DISTINCT(country,region)); `region=null` is explicitly nationwide. Use stable internal region keys with source-specific mappings; do not hard-code retailer city IDs into public geography. Unknown geography is not a market.
scope(id,source_id,market_id,locale,channel,assortment,boundary_version,active_from,active_until?,U(source_id,market_id,locale,channel,assortment,boundary_version)); boundary_version identifies the reviewed category/filter/watchlist definition. Changing its membership semantics creates a new version; comparing coverage across versions requires disclosure.
seller(id,display_name,home_country?); source_seller(source_id,external_key,seller_id,U(source_id,external_key)); cross-store seller merges only by evidence. Store is the venue, seller the counterparty, country the offer market, not seller domicile.
gpu_family(id,vendor,model,slug U); gpu_config(id,family_id,vram_mib,memory_type,form,slug U,U(family_id,vram_mib,memory_type,form)); board(id,config_id,brand,variant,revision?,slug U,U(id,config_id)); identifier(kind,namespace,value,board_id,U(kind,namespace,value)); alias(kind,normalized,target_id) via typed alias tables.
binding(id,source_id,item_key,config_id,board_id?,fingerprint,created_at,actor,reason,superseded_at?); unique active binding per source/item. Composite FK (board_id,config_id) everywhere prevents mismatched configurations.
run(id,scope_id,scheduled_for,attempt,policy_id,status,started_at,finished_at?,manifest,stats,U(scope_id,scheduled_for,attempt),U(id,scope_id,scheduled_for)); scheduled_for is a UTC instant derived from the market schedule. A run is an acquisition attempt; it is not itself a published snapshot.
blob(sha256 PK,storage_key,size_bytes,created_at,retain_until?); capture(id,run_id,request_key,fetched_at,verified_at,status,redacted_url,body_hash?,headers_safe,prior_capture_id?,U(run_id,request_key)); content hashes identify bytes, not acquisition identity. Retention applies to permitted references, not merely file age.
interpretation(id,run_id,scope_id,scheduled_for,adapter_build,rules_version,catalog_version,policy_id,created_at,state,quality_report,supersedes_id?,U(id,scope_id,scheduled_for)); composite FK to run. State machine: building → accepted | quarantined | failed. Accepted interpretations are sealed before publication.
stage(id,interpretation_id,row_key,payload,decision,reasons,binding_id?,U(interpretation_id,row_key)); stage_evidence(stage_id,capture_id,locator,field_map,U(stage_id,capture_id,locator)); an invalid row may still be useful for reviewing source drift.
listing(id,source_id,listing_key,source_seller_id,item_key,identity_epoch,U(source_id,listing_key,source_seller_id,identity_epoch)); add a surrogate PK to source_seller and enforce source consistency. A listing can appear in multiple markets and price lanes. When a source reuses a key for different merchandise, quarantine, then open a reviewed identity epoch rather than joining unrelated histories.
observation(id,interpretation_id,listing_id,stage_id,config_id,board_id?,seller_id,url,verified_at,source_updated_at?,condition,terms,stock,price_minor?,currency?,tax,shipping_minor?,match_kind,U(interpretation_id,listing_id,condition,terms)); condition and purchase terms are observed properties, not permanent listing identity. Price bigint >0 or null, currency present iff price present; shipping nonnegative and in the same currency.
publication(id,scope_id,scheduled_for,interpretation_id,published_at,superseded_at?,reason?); composite FK (interpretation_id,scope_id,scheduled_for) → interpretation; one active publication per scope/slot enforced below. Publication selects an interpretation, never copies its observations.
CREATE UNIQUE INDEX publication_active_slot
  ON publication(scope_id, scheduled_for) WHERE superseded_at IS NULL;
CREATE INDEX publication_latest
  ON publication(scope_id, scheduled_for DESC) INCLUDE (interpretation_id)
  WHERE superseded_at IS NULL;
CREATE INDEX observation_snapshot_config
  ON observation(interpretation_id, config_id, board_id);
CREATE INDEX observation_listing_time
  ON observation(listing_id, verified_at DESC);
Also index unresolved stage rows, configuration history and exact-board history. Start unpartitioned. Avoid speculative JSONB indexes. Measure row size and query plans against generated multi-year data before changing physical architecture.
Do not duplicate immutable observations into a mutable current_offer table. Current is a relation over accepted publications; absence in a newer complete snapshot naturally removes an offer from the shopping view without inventing a stock-out or deleting historical evidence.

DAILY FLOW AND INVARIANTS
1. OS timer invokes `worker daily`. Compute due slots using market timezone and the configured cadence. Acquire a per-scope PostgreSQL advisory lock on a dedicated connection. Skip already published slots on normal execution. A missed day remains a gap; a catch-up run observes current reality, never backdates facts.
2. Pin the acquisition policy and adapter build. Enforce per-origin quotas across scopes, low concurrency, bounded timeouts, jittered retries for transient failures and Retry-After. Stop on persistent denial or challenges. Save permitted bodies atomically by hash before inserting capture metadata. No database transaction spans network work.
3. Store a manifest of every required request, its outcome, parent discovery edge and regional context. A failed request cannot disappear from the manifest simply because it emitted no rows. Conditional HTTP requests must reuse the same representation key: URL, region, locale, relevant headers and reviewed session context.
4. Decode, validate, resolve identities and stage results with machine-readable reason codes. Deduplicate equivalent repeated listings; preserve all evidence. Conflicting observations for the same listing/condition/terms in a snapshot require review, never last-write-wins or automatic selection of the cheapest.
5. Compare the run against its declared boundary and previous healthy baseline. Hard quarantine: incomplete traversal, wrong region/currency, challenge page, structurally invalid response, missing required request, inconsistent declared totals or unexplained empty inventory. Soft quarantine pending review: abnormal volume, mandatory-field failure spike, mass identifier churn or changed price distribution. Establish initial baselines manually.
6. Write accepted observations under a non-public interpretation. Once loading and validation finish, seal it. Publication is a short transaction locking the scope row, confirming eligibility and inserting the publication pointer. Failed, partial and quarantined interpretations are never visible to shopping queries. The worker may crash after sealing; retrying publication is idempotent.
7. Evaluate freshness at read time, not during ingestion. Use the evidence verification timestamp, not publication or replay time. The default daily freshness budget is 36 hours, configurable by scope. When source data carries an older effective timestamp, expose it and apply a separate reviewed maximum source-age policy. Fetching an old export today does not make its contents newly observed.
8. Replay creates a new interpretation over the original captures. Compare identity, eligibility, price and coverage changes before replacing the active publication for the original slot in one transaction. A replay of an old slot cannot become current merely because it was executed today. Record the correction and retain previous interpretations for audit.
9. Derive listing lifecycle separately from shopping visibility. Missing from one complete snapshot means `not_observed`; repeated absence can be labeled `no_longer_observed`. Only explicit source evidence means `out_of_stock`. Never carry a previous price into a new complete snapshot when the corresponding current row is malformed or unresolved.
10. For later delta sources, the adapter must supply a documented initial snapshot, ordered changes, explicit removals, resumable cursor and reconciliation strategy. Materialize the resulting complete state at the publication boundary before exposing it to existing readers. Advance cursor atomically with publication. A feed that cannot distinguish omission from deletion remains partial evidence.

PUBLICATION — decisive SQL
CREATE VIEW current_snapshot AS
SELECT DISTINCT ON (p.scope_id)
  p.scope_id, p.scheduled_for, p.interpretation_id, p.published_at
FROM publication p
JOIN scope s ON s.id = p.scope_id
WHERE p.superseded_at IS NULL
  AND s.active_from <= now()
  AND (s.active_until IS NULL OR s.active_until > now())
ORDER BY p.scope_id, p.scheduled_for DESC;
CREATE VIEW current_observation AS
SELECT c.scope_id, c.scheduled_for, o.*
FROM current_snapshot c
JOIN observation o ON o.interpretation_id = c.interpretation_id;
The shopping query must additionally join the current source permission/kill-switch policy, market, seller and eligibility rules. Removing permission must hide offers immediately without waiting for another run. A known-bad latest snapshot is explicitly revoked or superseded, never silently skipped by a “find latest good price” query.
Publication transaction: BEGIN; SELECT scope row FOR UPDATE; check sealed accepted interpretation and matching scope/slot; read active publication for that slot; if same interpretation return success; if another exists require explicit correction mode and expected predecessor ID; supersede predecessor; insert replacement; COMMIT. All callers use this one application service. A uniqueness conflict rolls back the transaction.
Keep sealed facts immutable by database permissions or a narrowly scoped write path. A worker role may append new facts but cannot modify sealed observations through routine repository operations. Administrative corrections use new interpretations, not UPDATE price_minor.

FAILURE MATRIX — acceptance behavior
Timeout halfway through a store → no new publication; old snapshot remains labeled with its true age. Another store publishes normally.
HTTP 200 with consent/challenge document → scope quarantine, no empty-market publication.
One malformed price → row quarantine, visible quality counter, no previous-price substitution in an otherwise accepted snapshot.
All regular prices suddenly become monthly installments → semantic drift gate blocks publication even if row counts and currency are unchanged.
Database failure after evidence storage → unreferenced blob eligible for cleanup after a grace period; no visible partial snapshot.
Crash after publication but before scheduler acknowledgement → rerun detects the existing active publication and exits successfully.
Adapter fix applied to prior captures → corrected historical prices retain the original verification times.
Source disabled for rights or safety reasons → immediate removal from public reads and queued policy-driven retention review.
Two stores disagree radically → retain independent evidence and flag the anomaly; do not manufacture a consensus price.

TRUST AND SECURITY
Separate rights, source reliability, seller identity, product match and observation validity. Source classes: A direct authorized merchant data; B permitted public first-party observations; C third-party or unverified reports. A/B eligible after review; C is discovery/corroboration only until independently verified. Marketplace platform trust does not certify its merchants. Track seller verification separately. Hard gates outrank source class: even an A feed can send a loan payment. Display provenance class, match granularity, timestamp and warning flags; no arbitrary weighted score. Deduplicate syndicated offers by evidenced seller/listing relationships, not similar prices.
Do not conflate source origin with empirical reliability. An authorized feed can be stale; a permitted retailer page can be consistently accurate. Record descriptive origin class separately from observed quality over a rolling period: successful scheduled runs / due runs, complete traversals / attempts, valid price rows / eligible candidates, resolved identities / in-scope items, and sampled agreement with the merchant-facing checkout-independent price. Show numerator, denominator and window.
Comparison eligibility is a versioned, explainable decision. Return reason codes such as SOURCE_DISABLED, SELLER_UNVERIFIED, CONDITIONAL_PRICE, TAX_UNKNOWN, REGION_MISMATCH, STALE, OUT_OF_STOCK, IDENTITY_UNRESOLVED and PRICE_ANOMALY. A price can be retained for evidence without competing for the cheapest badge.
Model merchant verification as a reviewed identity and traceable seller destination, not a guarantee of future performance or an endorsement. Do not label a merchant fraudulent based solely on a statistical anomaly.
Anomaly rules compare like with like: same listing, condition, terms, currency and market. Initially flag movements above 40% for review; do not substitute yesterday's number. Use historical thresholds only after enough observations exist. Later use robust log-price median/MAD within comparable cohorts, with minimum sample size and source-independence checks.
Structural drift detection should include expected field presence, identifier overlap with the previous snapshot, regular-price share, in-stock share and distribution ratios, not only selector success. A parser extracting the wrong valid-looking number is more dangerous than one that throws.
Persist redacted diagnostics and evidence links for each rejection. A single command must explain why a given offer appeared, disappeared or failed comparison. Public DTOs expose meaningful provenance, not raw captures, merchant secrets or internal security diagnostics.
Allowlist HTTPS origins and redirects, reject private/link-local destinations and unexpected ports, enforce resolved-address checks, response/decompression limits and MIME validation. Disable XML external entities; never evaluate page scripts. Sanitize displayed text, validate outbound links, use safe external-link attributes. Separate read-only web DB role; CLI-only administration; secrets outside snapshots. No user accounts or personal seller data required. Publish factual fields and attribution only as licensed; avoid copied photos/descriptions. Enforce per-source retention/deletion, including backups; hashes and normalized history survive only where permitted.

READ PRODUCT AND COMPARISON
`GET /v1/markets`; `GET /v1/configs?market=ru-moscow`; `GET /v1/configs/{slug}/offers?market=ru-moscow&board=...`; `GET /v1/configs/{slug}/history?market=ru-moscow&from=...&to=...`; `GET /v1/coverage`. Explicit market keys avoid treating a city price as a national price. Cursor pagination uses a stable tie-breaker; responses include generation time and snapshot identifiers.
Offer shape: `{id,config,board:null|string,market:{key,country,region},store:{id,name},seller:{id,name,verified},url,price:{minor:"4599900",currency:"RUB",tax:"included"},shipping:null,terms,condition,stock,verifiedAt,sourceUpdatedAt:null|string,freshUntil,provenance:{origin,match},comparison:{eligible,reasons:[]}}`.
Comparison response envelope: `{asOf,market,comparisonLevel:"config"|"board",coverage:{configuredSources,publishedSources,freshSources,eligibleSellers},groups:[{currency,tax,condition,terms,offers:[]}],warnings:[]}`. The same DTO serves SSR and JSON. A shopping page without coverage and freshness context is incomplete.
Default shopping page: configuration title and key attributes; exact-board filter; market picker; cheapest eligible locally quoted price; independently verified seller count; compact history with collection gaps; offer rows showing board, store, actual merchant, region, price conditions, last verification and direct purchase link; separate excluded/conditional section with reasons. No false “deal” badge based on a seller's crossed-out price.
Rank only offers in the same market, configuration or exact board, currency, tax basis, purchase condition and price terms. Unknown tax is a separate lane. Unknown shipping is never zero. “Cheapest listed price” is not “lowest delivered cost.” For seller aggregation, choose the cheapest eligible listing per canonical seller; separately retain every venue link and listing for the buyer.
Cross-country comparison starts with local sticker prices side by side. Show each market's local timezone, observation time, seller coverage and applicable tax basis. Do not globally order native amounts. Later add optional reference conversion using permitted dated rates with explicit quote convention: `rate(base,quote) = quote units per one base unit`.
Conversion specification: target_minor = round_half_even(source_minor × rate × 10^target_exponent / 10^source_exponent). Use exact decimal arithmetic, one final rounding, original price alongside conversion, rate provider/date and stale-rate policy. Never infer shipping, import duties, VAT refunds, warranty coverage or regional purchasing power from FX.
History grain: one market-local day, comparison cohort and seller, using that day's latest accepted scheduled snapshot per source scope. For future intraday collection, distinguish end-of-day quote from intraday minimum. Do not silently change the meaning of a historical series when cadence increases.
Compute daily minima and medians over eligible seller minima, not over all listings. Otherwise a large marketplace or one merchant with many duplicate boards dominates the statistic. Return eligible seller count, fresh source count, board count and coverage per point. Do not interpolate missing observations.
Separate `market_floor` (cheapest available board in a configuration) from `exact_board_history` and later a stable-basket price index. A falling market floor can reflect changing product mix rather than a discount on a specific card. A change in source coverage is an annotation, not automatically a market trend.
Historical queries must evaluate freshness relative to the historical observation window, not today's `now()`. Use active corrected publications and the policy version selected for that series. If eligibility semantics change materially, version the series and recompute it explicitly instead of silently splicing incompatible points.
Start with PostgreSQL queries and views. Add an incremental `daily_market_summary` only when measured latency justifies it. Its key includes market, date, product level, cohort and calculation version. Replaying a publication invalidates the affected date and any rolling windows derived from it.

DEMAND, NOT FICTIONAL SALES
Demand is a separate evidence domain, not a derived property of offer count. Organize it into three named families: supply/availability, observed shopping interest, and reported transactions. Only the third can support statements about sales, and only to the extent of its data coverage.
`signal_daily(market_id,config_id,day,kind,numerator,denominator?,method_version,coverage,computed_at)`; retain scope-level inputs for explaining market aggregates. Store counts and denominators rather than a context-free percentage. Missing denominator or insufficient comparable coverage produces null, not zero.
V1 availability: in-stock independent seller count; observed stock-out rate = count of comparable listings explicitly changing in_stock → out / count of previously in-stock listings with explicit comparable next observations. Use the same listing identity, market, terms and condition on consecutive complete scheduled days. A listing missing on the next day is censored, not sold.
Observed restock duration is interval-censored by collection cadence. At daily cadence say “observed unavailable for approximately N days,” not “sold out at 14:35.” Break a transition chain on a collection gap, identity correction or source-boundary change. Avoid publishing unstable ratios on tiny samples.
After real traffic exists, measure aggregate configuration-page impressions and outbound merchant clicks with minimal retention, bot filtering and transparent privacy controls. Click-through rate is clicks divided by eligible impressions; record placement and ranking context because the product itself influences clicks. Never infer a completed purchase.
Merchant-provided sales or inventory quantities require separate licensed contracts and provenance. Inventory reduction alone also reflects transfers, corrections and returns. Do not pool search popularity, clicks and merchant sales into one invented demand score.
The first public analytics page should say “Availability and interest,” not “GPU sales.” Publish methodology alongside the charts. A small honest dataset with known limitations is a stronger portfolio artifact than a large unsupported market forecast.

ZERO-RUBLE OPERATIONS AND SCALE
Existing machine, PostgreSQL, filesystem, OS scheduler; optional Docker Compose for reproducibility. No Redis, Kubernetes, managed queue, paid browser, mandatory cloud account or external telemetry. Persistent timer plus startup catch-up; sleeping/offline machine cannot collect. Local web demo always possible while running; optional static export of latest licensed shopping pages on a permitted free host with visible generation time. Free hosting geography, RF connectivity, signup/card requirements, sleep, storage and policy changes are risks, not dependencies. Never expose PostgreSQL or admin CLI publicly.
Separate three deployment profiles: `demo` runs entirely from synthetic fixtures and deterministic local replay; `local-live` runs permitted collectors and PostgreSQL on the owner's machine; `public-static` exports only approved shopping/history DTOs to a static site. Never mix fixtures with live market statistics. A public static export must contain absolute verification timestamps and suppress expired cheapest-price claims even if no subsequent export is deployed.
Use a persistent OS scheduler rather than an in-process cron that depends on the web server. Diagnose missed schedules independently of collector failures. If the host is offline, the UI must age naturally into stale mode. Do not assume a free hosted runner has suitable geography, persistent disk, permitted scraping usage or reliable scheduling.
Structured logs keyed by source/scope/run/capture/interpretation. Store operational run summaries in PostgreSQL first; no mandatory Grafana, Prometheus or hosted monitoring. `health` reports due versus successful slots, last complete publication, oldest eligible verification time, blocked responses, gate failures, inventory and identity drift, unresolved backlog, runtime and storage growth.
Initial operating targets, not external SLAs: at least 95% of due source slots successfully published over a rolling 30-day window; no partially published snapshots; no stale price eligible for a winning comparison; all published offers traceable to evidence; every source failure isolated from other scopes. Show actual measurements rather than promising these values before the baseline exists.
Retention classes: normalized facts and publication history retained long-term where permitted; redacted capture metadata retained for audit; compressed bodies initially 30 days or the shorter permitted period; failed-run bodies subject to a bounded diagnostic budget; small synthetic regression fixtures retained in Git. Expired bodies leave hashes and explicit `evidence_expired` status. A replay requiring missing evidence must fail clearly.
Deduplicate bodies by content hash but track retention and authorization per reference. Do not accidentally extend a prohibited source's retention because another source supplied identical bytes. Cleanup deletes only blobs with no remaining authorized references and after an in-flight grace period.
Nightly PostgreSQL backup, catalog/configuration export and evidence manifest; backup permitted bodies if a second existing medium can accommodate them. Periodically restore to an empty database and prove that current and historical shopping queries agree. A dump on the same disk is not protection against hardware loss. No public raw-data archive by default.
At 10,000 observations/day expect about 3.65M/year. Capacity model = observations × measured row/index bytes + stage volume + compressed captures × retention days + WAL/backups. Staging payloads and HTML can dominate storage; compact or expire raw staging payloads independently of normalized facts. Check disk headroom before acquisition and refuse a run that risks exhausting the database volume.
Scale by observed bottleneck: slow acquisition → bounded per-origin concurrency; slow publication → bulk staging/COPY; slow shopping queries → covering indexes or a disposable serving projection; expensive history → incremental daily summaries; excessive retained history → time partitioning with measured pruning benefits; competing workers → PostgreSQL leases with SKIP LOCKED; shared evidence requirements → object storage. None requires rewriting catalog or comparison semantics.
Move a computationally expensive parser to Rust only after a representative benchmark shows parsing dominates runtime and a maintainable binary boundary wins materially. Source network time, permissions, geographic consistency and identity review are more likely early bottlenecks. Demonstrating why a service was not introduced is senior engineering evidence.

DELIVERY PATH — each step runnable and committable
1. Feasibility spike: source register, permission review, one allowed capture and explicit collection boundary. Exit: can explain how two candidate sources might be operated daily at zero subscription cost. If this fails, work on acquisition relationships rather than infrastructure.
2. Walking vertical slice: one synthetic feed → one configuration → two merchant offers → PostgreSQL → shopping page. Exit: a visitor can compare seller, price, market and link; deterministic demo runs without external network access.
3. Replace fixture-only acquisition with one permitted live source, evidence archive, parser fixtures, full snapshot publication and freshness expiration. Exit: replay produces the same normalized rows without HTTP and a broken parser cannot clear the published market.
4. Integrate a second independently operated store with overlapping configurations. Introduce reviewed bindings and CLI identity resolution only where actual ambiguities require them. Exit: demonstrably correct comparisons for configuration-level and exact-board offers, with no conditional-price contamination.
5. Daily operation and reliability gate: observe at least seven consecutive scheduled days, compare against manually reviewed samples, inject failures and rehearse database restore. Exit: coverage page accounts for every expected slot and no stale or quarantined offer wins a comparison.
6. Public MVP: approved SSR or static shopping pages, API contracts, seller links, price history, source coverage, methodology and limitations. Exit: a prospective buyer can answer “Where can I buy this card, at what verified price, and how has its observed price changed?”
7. Third source, commercial-condition lanes, review throughput improvements and availability signals. Add a marketplace only when merchant-level identity, regional selection and checkout-price semantics have been proven. Exit: multiple sellers on one venue cannot distort independent seller statistics.
8. Second-country vertical slice: one real permitted source with a different locale, currency and tax convention. Exit: compare the same configuration across countries without cross-market misranking. Add optional dated reference FX only after native comparisons are correct.
9. Grow toward a public market-intelligence product through measured usage, broader catalog coverage, consent-aware interest signals, stronger data partnerships and documented operating costs. Introduce higher cadence or independently deployed services only when justified by measured constraints.

DECISION-CRITICAL TESTS — invariants, not implementation ceremony
Money: rejected ambiguous separators, zero purchase amounts, overflow, incompatible currencies and excessive precision; exact round-trip for supported exponents.
Identity: 8/16 GB, Ti/base, SUPER/base, desktop/mobile, two board brands, conflicting MPN/GTIN, stale binding and reused source keys never silently collapse.
Acquisition: cyclic pagination, missing terminal page, wrong regional profile, HTTP 200 challenge, duplicate keys with inconsistent payloads, incomplete conditional-cache reuse and unexpected price field substitution.
Publication: repeated execution is idempotent; incomplete acquisition never changes public data; crash between sealing and publication is recoverable; concurrent corrections cannot both win; replay cannot make old evidence fresh.
Comparison: two venues for one seller count once in seller statistics; unknown shipping is not free; membership and installment prices cannot win the regular lane; stale and disabled sources disappear from eligible results; a missing listing is not an explicit stock-out.
Analytics: missing days remain gaps; historical eligibility uses historical time; changed assortment boundaries are disclosed; transition metrics exclude censored observations. Exercise these cases against real PostgreSQL, not only mocked repositories.

PORTFOLIO DELIVERABLES
Maintain short ADRs for source admission, identity grain, snapshot publication, trust semantics and zero-cost deployment. Include an ER diagram, source onboarding guide, OpenAPI contract, reproducible fixture dataset, benchmark methodology and operational runbook. Publish one concise incident reconstruction showing a realistic parser regression, its detection, isolation and replay-based correction.
The strongest demonstration is not the number of libraries or stores. It is a live comparison that remains honest when a source changes layout, a seller disappears, an identifier is reused, the machine misses a day, or yesterday's interpretation turns out to be wrong.

## Rejected options (one line each)
- **A — minimal importer** (store-specific scripts, one mutable current-offers table, daily CSV exports): suitable only as a disposable feasibility demo; it loses evidence, reliable identity reconstruction, and corrections cannot be replayed safely.
- **C — object-store lake + independent extraction jobs + event stream + warehouse**: built for many teams, high-frequency heterogeneous sources, and large backfills; the new project has no teams or infrastructure to amortise it and its operational surface is disproportionate.
- **Candidate held by orchestrator** (modular source-adapter pipeline with trust-scored staging and separate read models): judged and reduced into the adopted snapshot ledger; not adopted as stated because the evidence ledger with atomic complete-snapshot publication is simpler and puts correctness in publication semantics.

## One-way parts
- Identity grain: `gpu_family` / `gpu_config` / `board`, plus immutable catalog identifiers and identity epochs for reused source keys. Changing these later would invalidate comparisons and history.
- Historical observation and publication semantics: accepted complete snapshots, snapshots visible atomically, verification timestamps, corrected/original interpretations retained, no mutable `current_offer` copy. Changing this would invalidate historical queries and audit lineage.
- PostgreSQL as the durable primary store (the process layout, storage backend for blobs, and serving layer remain replaceable).
- Source admission/permission and retention commitments: once a source is collected or published under a policy, legal/retention obligations and public expectations constrain later changes.

## What would reopen this decision
- Failure of the feasibility/source gate: cannot establish two permitted, independently operated RF sources with overlapping configurations, stable seller/listing identity, working links, and a week of acceptable daily behaviour at zero subscription cost (or manual-import/blocked-coverage fallback is chosen).
- A product requirement for delta sources or intraday cadence before the snapshot product exists (would require a separately specified acquisition capability, not an assumption of identical absence semantics).
- Measured scale or workload isolation costs that genuinely outgrow one PostgreSQL deployment/one worker and justify the rejected lake/stream architecture; bring measured evidence, not speculation.
- A change in owner wishes: budget/zero-cost constraint, first-market scope, multi-country priority, or the demand scope.

## Claims confirmed, refuted, unchecked
- **Confirmed on disk:** brief `1-gpu-price-tracker-architecture.md` exists with matching response profile (8 required marker lines); refined reply passes `check.py reply` (8/8 markers, terminal COMPLETE); the refinement diff is recorded in `refinement-diff.raw` and applied to the decoded blocks; user accepted option B.
- **Confirmed from session sources:** WISHES settles the aims/scope/budget/cadence/stack preference and "no fragile scraping"; there is no existing project codebase or repository tree for this project.
- **Refuted / amended:** none in the design; two transport-level defects in the pasted refinement diff were corrected (see below) without changing intended content.
- **Unchecked / assumptions not verified by disk:** actual source feasibility (candidate retailers such as DNS, Ситилинк, Регард are leads, not confirmed permissions/APIs); legal/robots/permission status and publication retention for any source; demand-proxy availability; actual request budgets and quotas; real machine availability/uptime for daily collection; performance claims and future scaling thresholds have not been measured (no code exists yet).

## Transport repairs (ours; marked as ours, not thinker content)
- Refinement diff was acquired byte-exact as `refinement-diff.raw` (capture-only) from message `msg_28b5f22e000160PC23ptAG0RYp` and applied to decoded `decisions`/`architecture` blocks; first reply kept as superseded draft.
- One unchanged architecture context line in the pasted diff (old line 85) was clipped to a 590-char prefix of the 683-char original; the full original line was retained.
- Architecture hunk `@@ -89,4 +166,14 @@` declared 14 new lines while containing 12; applied by actual hunk payload.
- All other hunks matched the base decoded blocks exactly.

## Files and hashes
| File | sha256 | bytes |
|---|---:|---:|
| `1-gpu-price-tracker-architecture.md` (brief) | `4435f26a77af980f1273c019ed697d2bb3ed80581da1263942422a1319494240` | 8341 |
| `WISHES.md` | `844d95faeac5c1e00f50a9fe4b56f65c9fd0896d80fcb174d6dc9f2dcc92f413` | 4550 |
| `replies/1-gpu-price-tracker-architecture.md` (THE refined reply) | `c94adb41e261b02ca66ca831505f297a4e55f917defa2c4e4fccf348d34bbe5d` | 52678 |
| `replies/1-gpu-price-tracker-architecture.superseded-draft-opus-5.5-high.md` (superseded draft) | `b94d9bd94bcfd74326f67cae8a2bc13ef9fb8f3a426b3ac5e36528076c6cb0c2` | 27525 |
| `replies/refinement-diff.raw` (captured refinement diff) | `b27cf102810efe79c4242c3b0729479ea3e09790e62dbfe2d1e3df591d7e82d7` | 54014 |
| `derivation/decisions.decoded.txt.new` | `2342705bcef5765358dbd2568343abcc7ea69839dbee83fb1b6481dc32cc6235` | 3000 |
| `derivation/architecture.decoded.txt.new` | `c751dfabb5ece7ce99f7398e9dfca7cf4046ce99c8757bc5aa32812480ac7d65` | 48287 |

## Next step
Implementation begins only after a separate user word: the delivery path starts with the source feasibility spike (step 1 in the thinker architecture) and a working depot/repository choice; no implementation brief has been written yet.
