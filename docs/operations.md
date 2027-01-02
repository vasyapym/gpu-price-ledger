# Operator runbook — daily GPU price ledger

Operator runbook for one ledger per market. Each is a persistent direct-session PostgreSQL database with its own private evidence root outside Git. Work is either the daily `daily tick` or one foreground command at a time. Commands target an explicitly chosen installation, not checkout defaults; the HTTP read server is optional. Dated state: [STATE](STATE.md); backup/restore/retention: [recovery.md](./recovery.md); design: [ADR 0015](decisions/0015-source-releases-one-ledger-per-market.md); historic record: [ADR 0011](decisions/0011-step5-recovery-and-commissioning.md).

## Task index

Prereqs/routes: [boundaries](#operating-model-and-hard-boundaries), [private environment](#private-environment), [daily hierarchy](#daily-operation-hierarchy), [command card](#operator-command-card), [read interface](#read-interface), [exit vocabulary](#exit-vocabulary).

- Ordinary day vs other work: [daily hierarchy](#daily-operation-hierarchy)
- Fresh setup (new empty ledger only): [Neon checklist](#neon-database-checklist), [Fresh setup](#fresh-setup)
- Provisioned ledger: [Check existing ledger](#check-an-existing-ledger)
- Collect/non-success: [Collection and non-success](#collection-and-non-success)
- First candidate: [First-candidate review](#first-candidate-review)
- Closed dates/claims: [Enrollment and study dates](#enrollment-and-study-dates), [Closed dates and claims](#closed-dates-and-claims)
- Provider/scheduling: [Neon checklist](#neon-database-checklist), [Scheduling and logs](#scheduling-and-logs)
- Backup/decisions: [Backup handoff](#backup-handoff-to-recovery), [Operator decisions](#operator-decisions)

## Daily operation hierarchy

1. **Ordinary commissioned day:** established [private environment](#private-environment) and permitted source conditions (due enabled scope in Moscow window, no active stop/denial; no manual database warm-up or store probe to test readiness). Run `D collect --live` once; read its result. See [Collection and non-success](#collection-and-non-success).
2. **Setup, interrupted operation, reviewed change or diagnosis:** use the detailed checks in [Neon checklist](#neon-database-checklist), [Fresh setup](#fresh-setup), [Check an existing ledger](#check-an-existing-ledger), [After reviewed changes](#after-reviewed-changes) and [Closed dates and claims](#closed-dates-and-claims), with their purposes and stop conditions. Setup, diagnosis or a ledger with interrupted/uncommissioned work belongs here: resumption checks before another invocation, not ordinary-day operation.
3. **Unknown outcome** (session loss, timeout, missing commit acknowledgement, unmatched reservation): inspect/reconcile status and attempts before considering another invocation; preserve unknown-dispatch stops and budgets, no blind retry. `SESSION_LOST`/`COMMIT_UNKNOWN` means inspect; the last stderr phase is the observed phase, not a speculative cause.
4. **Source failure:** explicit `D retry --live --run-id ID` only when same-day eligibility, policy, quotas, origin and window permit it; otherwise no retry and no fetch yesterday.

## Operating model and hard boundaries

- **Database:** explicit external `DATABASE_URL`; direct PostgreSQL session only (`*-pooler` refused). Neon PG16+ hosted option after owner verifies free-plan eligibility, quotas, wake, TLS, recovery terms; persistent local PG16+ fallback. No embedded fallback for operational commands; no server process in repo.
- **Writer:** one owner-machine foreground invocation; advisory lock `(1196444748, 5)` on one direct PostgreSQL client for whole invocation; verifies DB/host clock skew (5 s tolerance, measured round trip ≤ 2 s). `BUSY` = another writer holds lock; never start second collector.
- **Kill switch:** `daily disable --source KEY` bypasses writer lock, one short standalone transaction locking only that source row; hides offers immediately, no history rewrite. `enable` needs writer lock + latest disable decision ID. Origin blocks separate; cleared only with observed `blocked_at` token.
- **Evidence:** live commands need explicit absolute private `GPU_LEDGER_EVIDENCE_DIR` outside repo. `evidence-init` binds fresh live ledger to new private root via private `.ledger-evidence.json` + one append-only `evidence_init` decision. Back up dotfile with every permitted `.bin` body; logical dump alone doesn't recover evidence.
- **Configuration:** markets are in `src/markets.ts`, sources and releases in `src/sources/`, their pins in `src/sources/sources.lock.json`, and boards in `data/catalog.json`. Database and evidence variables are per market; see the private environment below. Current code refuses a v1 database; use tag `ledger-v1` for one. Live mode has no CLI or env override for fixtures or the clock.
- **Network:** only `daily tick`, `daily collect --live` and `daily retry --live --run-id ID` build production HTTP; other commands never contact stores. `restore:rehearse` uses its own loopback clusters and ignores ambient env.
- **No auto-recovery:** no automatic whole-run retry, approval, source re-enable, origin clear, keep-warm or evidence pruning. Collection itself reconciles stale attempts and expires `UNKNOWN_DISPATCH` stops from earlier dates. The daily tick is a template in `ops/`; cloning or `npm` installs no scheduler or server.

## Private environment

Secrets in private file outside repo (e.g. `0600` `worker.env` in `0700` dir). No credentials in Git, args, plist `EnvironmentVariables`, shell history, public assets. Minimum:

```sh
# worker.env: placeholders; single-quote every value, because an unquoted & breaks sourcing
GPU_LEDGER_US_DATABASE_URL='US_DIRECT_SESSION_URL'
GPU_LEDGER_US_EVIDENCE_DIR='/ABSOLUTE/PRIVATE/evidence-us'
GPU_LEDGER_RU_DATABASE_URL='RU_DIRECT_SESSION_URL'
GPU_LEDGER_RU_EVIDENCE_DIR='/ABSOLUTE/PRIVATE/evidence-ru'
GPU_LEDGER_TW_DATABASE_URL='TW_DIRECT_SESSION_URL'
GPU_LEDGER_TW_EVIDENCE_DIR='/ABSOLUTE/PRIVATE/evidence-tw'
GPU_LEDGER_KR_DATABASE_URL='KR_DIRECT_SESSION_URL'
GPU_LEDGER_KR_EVIDENCE_DIR='/ABSOLUTE/PRIVATE/evidence-kr'
GPU_LEDGER_JP_DATABASE_URL='JP_DIRECT_SESSION_URL'
GPU_LEDGER_JP_EVIDENCE_DIR='/ABSOLUTE/PRIVATE/evidence-jp'
GPU_LEDGER_BACKUP_DIR='/ABSOLUTE/PRIVATE/backup' # GPU_LEDGER_PG_BIN is optional
```

### Multi-market operation

Each market has its own database, identity, evidence root, enrollment and safety state ([ADR 0013](decisions/0013-us-online-market-and-sparse-coverage.md), [ADR 0015](decisions/0015-source-releases-one-ledger-per-market.md)).
- `tick`, `page:public`, `page:sync` and the sync after a publication need every market URL and never use `DATABASE_URL`. `tick` also needs both evidence roots.
- Single-market commands choose with `GPU_LEDGER_MARKET` (default `ru-moscow`). They use that market's URL, or `DATABASE_URL` only if it is unset, and read `GPU_LEDGER_EVIDENCE_DIR`, which must be that market's root. With the env file loaded, define `us() { GPU_LEDGER_MARKET=us-online GPU_LEDGER_EVIDENCE_DIR="$GPU_LEDGER_US_EVIDENCE_DIR" npm run --silent daily -- "$@"; }` and `ru()` likewise with `ru-moscow` and the RU root; `tw()`, `kr()` and `jp()` follow the same pattern with `tw-online`, `kr-online` and `jp-online`. `migrate` reads only an explicit `DATABASE_URL`.
- `page:sync` writes `../vasyapym.io/portfolio/shell/public/gpu-price-ledger/index.html`, or the path in `GPU_LEDGER_PORTFOLIO_SHEET`. An invalid ledger in any market fails before writing; a market with no accepted live publication yet is omitted and named in a notice, and at least one edition is required. A footer-only repeat is `unchanged`. If delivery fails, inspect database, file, repository, remote and deployed page separately, then repair with `page:sync` or Git, never by reacquiring. `page:manual` is local; `.local/sheet-review/` previews are synthetic and ignored by Git.

Backup/recovery: one direct host/user/database, explicit port/default 5432, non-empty password, explicit `sslmode`. Remote hosts require `verify-full` with explicit absolute `sslrootcert` shared by Node `pg` and libpq (`PGSSLROOTCERT`); missing root refused (`TLS_ROOT_CERT_REQUIRED`), not two default trust stores. Child libpq sets `PGGSSENCMODE=disable` under `verify-full`; loopback rehearsal may use `disable`. Duplicate query options, alternative connection overrides, pooler hosts, `require`/`verify-ca` and bypasses refused. Backup builds child libpq env explicitly; temporary `0600` `PGPASSFILE` in fresh `0700` dir canonically verified outside repo; never URI/password as child arg; credential-dir cleanup failure surfaces sanitized message without secret/path.

## Operator command card

Notation: `D = npm run daily --`; `KEY = reviewed source key`; `A = --actor NAME --reason "TEXT"`; `DATE = YYYY-MM-DD` in the selected market's zone; `ID` = immutable row ID; `HEX` = literal `reviewDigest` from `inspect`, never guessed. Bracketed values optional. Set private env first. `plan`/`status` are DB reads, never contact stores; gap/blocker reports exit `0`, never write/recover. Live review/evidence/acquisition need `GPU_LEDGER_EVIDENCE_DIR`; `collect`/`retry` are foreground one-shot: sanitized stderr, JSON stdout, finite deadline (timeout poisons/disposes session; no reconnect/replay). Output never prints connection strings, cookies, bodies, raw paths or exception objects.

| Task | Invocation | Success / action |
|---|---|---|
| Migrate (operator only) | `npm run migrate` | 0 applied list or `[]`; special 2/3/4/6 below |
| Initialize / validate | `D provision A` ; `D validate` | fresh live classification, then read pin/profile report; provisioning creates no enrollment/attempts |
| Bind / capacity | `D evidence-init A` ; `D storage` | fresh private live store only; metadata-only storage report |
| Preview | `D plan --from DATE --to DATE [--proposed-start DATE] [--source KEY]` | 0 reports planned slots/blockers; no source request |
| Enroll / end | `D enroll --start DATE [--end-before DATE] [--source KEY] [--opens-at HH:MM] A` ; `D end-enrollment --id ID --end-before DATE A` | prospective effective schedule, no backdating; default opens 00:00 local (full local day) |
| Run today | `D collect --live` | 0 done/already/no-work; 2 any attention including partial |
| Run all markets | `D tick` | 0 nothing needs attention; 2 a hold, gap, stop or sheet failure; enrolls new releases, never reviews or retries |
| Sheet | `npm run page:public` ; `npm run page:sync` | local file ; portfolio update; both need all market URLs and contact no store |
| Read | `D status [--from DATE --to DATE] [--source KEY]` ; `D status --brief [--from DATE --to DATE]` | 0 on successful read even with gaps; brief no `--source`, max 30 dates |
| Inspect | `D inspect-capture --capture-id ID` ; `D inspect --interpretation-id ID` | read retained facts and literal digest; no approval |
| Approve / reject | `D approve --interpretation-id ID --digest HEX A [--expected-publication-id ID]` ; `D reject --interpretation-id ID --digest HEX A` | approve only eligible reviewed hold; required current-publication CAS for replacement |
| Correct by replay | `D replay --interpretation-id ID A [--expected-publication-id ID]` | offline retained evidence, original times; 2 if review held |
| Stop / resume | `D disable --source KEY A` ; `D enable --source KEY --expected-disable-id ID A` | emergency disable independent of writer; resume only after review |
| Release origin | `D origin-clear --source KEY [--expected-blocked-at UTC_INSTANT] A` | alias `clear-origin`; observed timestamp, never bypass denial |
| Eligible retry | `D retry --live --run-id ID` | same-day eligible failed run only; policy decides; explicit owner exception `--override-policy --actor A --reason T` (alias `--override-cooldown`) overrides a non-retryable failed attempt (including HTTP_429 cooldown) and records a `policy_change` decision |
| Checkpoint | `npm run backup` | 0 policy-compliant complete or explicitly policy-limited; 2 evidence incident/reconciliation attention; 3 busy; 4 refused; 1 failed |
| Manual offer | `npm run manual:offer -- add --market KEY --board SLUG --store NAME --price AMOUNT --tax TAX --url URL [A]` | writes `data/manual-offers.json`; run `page:sync` to publish |
| Local proof | `npm run restore:rehearse` | 0 actual complete rehearsal; 4 prerequisites unavailable/usage; 1 actual failure |

`plan --from/--to` and `status --brief --from/--to` use **exclusive end** (`to` = day after last requested date). `--brief` defaults to last seven closed Moscow dates + fixed trailing 30-date rolling sample, rejects `--source`, uses same read model as `/v1/operation/coverage`, adds no writer/network/evidence action, exits `0` on successful read even with gaps/holds. `plan --proposed-start` previews un-enrolled slots only, no writes. Enrollment defaults to none; review to no auto-approval.

### Read interface

HTTP read-only; no write routes. Shopping: `GET /`, `/v1/configs/:slug/offers`, `/v1/coverage`, `/v1/markets`, `/v1/configs`; operator: `GET /coverage`, `/v1/operation/coverage` (JSON `schemaVersion: 1`); readiness: `GET /health` (200 ready, 503 unless DB/profile matches). All responses `Cache-Control: no-store`. Strict scalar query keys, no repeats/brackets/overrides; coverage `from`/`to` 1–30 dates exclusive, not past tomorrow. Errors: constant-message HTML for `/` and `/coverage`, typed JSON otherwise; no SQL/driver/credential/path detail.

Optional server: `npm run serve` (`127.0.0.1:3000`, saved/synthetic fixture on disposable embedded PostgreSQL, ignores `DATABASE_URL`, no live grid) or `npm run serve:live` (explicit external direct-session `DATABASE_URL`, refuses unclassified/fixture/simulation/legacy/drifted, seeds nothing, real UTC clock, `live` profile). Saved comparisons are historical fixtures, not prices. Local entry points (`npm test`, `demo`, `ingest`) use disposable embedded PG 18+, classify as `fixture`, ignore `DATABASE_URL`; `ingest` is synthetic-only; `typecheck` is `tsc --noEmit`. Detail: `src/http.ts`, [ADR 0010](decisions/0010-step5-coverage-and-reliability.md), [README](../README.md).

### Exit vocabulary

- **Ordinary `daily`:** `0` success/genuine no-op/already published/successful read; `2` attention/hold/quarantine/failure/stop/operational skip/replay hold; `3` BUSY writer or host lock; `4` invalid usage/refusal/profile/config/clock/store identity/stale digest or CAS; `1` shared DB/infrastructure/session loss/unexpected.
- **`migrate` differs:** `0` success/none pending; `2` usage/missing `DATABASE_URL`; `3` BUSY; `4` drift/refusal/clock; `6` session/unexpected. Allowlist `0001_init.sql`, `0002_daily_ledger.sql`, `0003_live_watchlist.sql`, `0004_source_release.sql`; refuses unknown applied filenames, populated unrecognized public schema, future schema contract, unknown on-disk SQL; never classifies ledger automatically.
- **`backup` differs:** `0` DB checkpoint complete and all currently permitted evidence verified (complete or explicitly policy-limited); `2` completed DB checkpoint with missing/corrupt/unresolved-authorization evidence or stale-attempt reconciliation attention; `3` BUSY; `4` refused inputs/tools/config/identity/permissions; `1` I/O, dump, DB/session or unexpected failure.
- **`restore:rehearse` differs:** `0` genuine complete rehearsal; `4` missing/incompatible client prerequisites or invalid usage (`restore not rehearsed`); `1` actual dump/restore/assertion failure. No URL/target args; ignores ambient operator env.

**Reading rule:** after `0` inspect whether scope published or was not due/already handled; after `2` act on individual source/backup-attention reason; after `3` check active writer not repeated invoking; after `4` fix named prerequisite or stale CAS/digest before another action; after `1`/migrate `6` inspect state before retry (prior commit may be indeterminate). Aggregate exit codes are not per-source verdicts. Never blanket launchd `KeepAlive` on failure. Successful read is not successful acquisition.

## Scheduling and logs
[STATE](STATE.md) says whether the agent is installed; the repository holds only a template. Once installed, its daily 13:05 MSK tick replaces the manual daily `collect`.
### Daily tick
`D tick` works through the US ledger, then Moscow, one source at a time. It needs all four per-market variables. It enrolls a release that was never enrolled (from today, or tomorrow if today is no longer prospective), runs the ordinary current-day collection, and syncs the sheet once at the end if anything was published. One source's failure does not stop the rest, and a run already started today is not repeated. It never provisions, retries, approves, rejects, replays, clears an origin, enables or disables.
- Outcomes: `published`; `done_today` (already published or attempted); `not_due`; `held` (use its `interpretationId` with `inspect`, then `approve` or `reject`); `gap` (failed attempt or `WRITER_BUSY`; read `detail`); `stopped` (inactive, disabled, blocked or a `RELEASE_*` mismatch).
- Exit: `0` nothing needs attention; `2` a source is `held`, `gap` or `stopped`, or the sheet is `failed` or `skipped`; `3` host busy; `4` refused, such as a missing variable; `1` unexpected. `POLICY_DISABLED` and `SOURCE_NOT_ACTIVE` stops do not count as attention.
### Host lock
The writer lock covers one database, so publishing commands also share one lock per host: a listener on loopback TCP 41853. `GPU_LEDGER_HOST_LOCK_PORT` changes the port and must be the same everywhere. `daily validate`, `plan`, `status` and `disable` skip the lock; every other `daily` command takes it, and `ops/tick.sh` takes it once to update and again to tick. When busy, a command prints `{"status":"busy","scope":"host"}` and exits `3`. The lock ends with its process, so there is nothing to clean up. `page:sync` does not take it by itself: once the agent is installed, run `node scripts/host-lock.ts npm run page:sync`.
### Runner
`ops/tick.sh ENV_FILE` uses its own clones, side by side: `RUNNER/gpu-price-ledger` and `RUNNER/vasyapym.io`. It fast-forwards the code clone to `origin/main`, runs `npm ci` if the lockfile changed, loads the env file and ticks. If the code clone is off `main`, edited, unpushed, diverged or unreachable, or the install fails, it exits `75` without collecting. A portfolio clone that cannot be forwarded only logs a warning. Pushing to `main` is the release.
- `ops/tick.plist` is the template for `local.gpu-price-ledger.tick`: it runs daily at 13:05 (Hour 13, Minute 5). Fill in `__RUNNER__`, `__PRIVATE__` and `__NODE_BIN__` (the directory holding Node 24).
- Keep the clones, env file and log outside `~/Documents`, which macOS may block for agents. Directories are `0700`; the env file and a log created beforehand are `0600`. Put no credentials in the plist.
- Add no `KeepAlive`, `StartInterval` or rapid rerun. Every tick checks each market's window (from its enrolled local opening time, default 00:00, to next local midnight), so the host's timezone does not matter and yesterday is never fetched. A host that is asleep, off or logged out collects nothing; missed starts may merge into one on wake.
- Read the log daily: a start line, one JSON document, then `exit=RC head=COMMIT`. Diagnose with `status --brief` and `plan`. `retry` only an eligible failure, reconcile an unknown outcome first, and never bypass a denial. Rotate the log while the agent is unloaded. A failed launch may appear only in system logs; coverage still shows the missing date.
### v2 cutover
Owner-run, once. Do it between 17:05 and 23:30 Moscow in winter, when both windows are open, with no v1 live run that day or later.
1. In the development clone: `npm run validate && git push origin main ledger-v1`. Set `R=$HOME/gpu-price-ledger-runner; P=$HOME/.config/gpu-price-ledger`, run `mkdir -m 700 "$R"`, and clone both repositories to `$R/gpu-price-ledger` and `$R/vasyapym.io`. Check `git -C "$R/vasyapym.io" push --dry-run origin main` and that clone's commit identity.
2. Create two empty `0700` evidence directories outside both clones and add them to `worker.env`. Then `cd "$R/gpu-price-ledger" && npm ci; unset DATABASE_URL; set -a; . "$P/worker.env"; set +a`.
3. Define the `us` and `ru` helpers from the private environment section above.
4. Run `DATABASE_URL="$GPU_LEDGER_US_DATABASE_URL" npm run migrate`, then the same with the RU URL. Each exits `0`.
5. For `us` and for `ru`, run `provision --actor owner --reason 'v2 cutover'`, then `evidence-init` with the same options, then `validate`. Do not enroll by hand.
6. Run `sh ops/tick.sh "$P/worker.env"`. Expect 10 `admitted` entries (7 US, 3 Moscow), first baselines `held`, `sheet` `not_due` and `exit=2`. Read the `detail` of any `gap`.
7. Run `export GPU_LEDGER_PORTFOLIO_SHEET="$P/no-sheet-yet"` so approvals do not push a half-filled sheet; a sheet warning is then expected. For each eligible hold, run `us inspect --interpretation-id ID`, check it, then `us approve --interpretation-id ID --digest HEX --actor owner --reason 'first v2 baseline'`; likewise `ru`.
8. Run `unset GPU_LEDGER_PORTFOLIO_SHEET; npm run page:sync`. Check the page, and that `git -C "$R/vasyapym.io" status -sb` is clean and not ahead. Repeat step 6: attempted sources are `done_today` and the exit is `0`, unless a source is `stopped`.
9. Install: `mkdir -p -m 700 "$P/log"; (umask 077; : >> "$P/log/tick.log"); L="$HOME/Library/LaunchAgents/local.gpu-price-ledger.tick.plist"; sed -e "s|__RUNNER__|$R|g" -e "s|__PRIVATE__|$P|g" -e "s|__NODE_BIN__|$(dirname "$(command -v node)")|g" ops/tick.plist > "$L"; plutil -lint "$L" && launchctl bootstrap gui/$(id -u) "$L"`. It runs at once. Check `launchctl print gui/$(id -u)/local.gpu-price-ledger.tick` and the log.
10. Way back: `launchctl bootout gui/$(id -u)/local.gpu-price-ledger.tick; rm "$L"`. Collected v2 days stay in v2; v1 is untouched.

## Backup handoff to recovery

Run `npm run backup` at each operating day's end (including partial/failed days worth preserving) or next maintenance opportunity after review; record private maintenance line per [recovery.md](./recovery.md#backup-operating-record-private-maintenance-log). Skipped/failed checkpoint is explicit incident; exit `2` escalates through recovery.

Protect DB snapshot, reviewed config/versions/schedule/policy, live evidence binding (`.ledger-evidence.json` + `storeId`) and every permitted referenced `.bin` body with truthful availability; a logical dump alone doesn't recover evidence. Same-disk copies aren't hardware-loss protection; prefer independent private media for DB export/evidence/dotfile and assume no second disk. Review deadlines at least daily; retire copies **before** upper bound (no extra 24 h); shorten interval or stop that class if needed (ceilings in recovery). Manifest per-reference permissions are **not enforced** at replay/read: never replay an expired/withdrawn reference just because identical bytes remain under a newer permitted reference; fix boundary before commissioning if runtime enforcement is required.

“Recoverable” isn't exit `0`: completed archive, verified evidence inventory, actual restore proof, independent disaster protection are four claims. Restore prerequisite: [recovery.md](./recovery.md), [STATE](STATE.md).

## Neon database checklist

Check boxes only from observed facts; record dates/references privately. State: [STATE](STATE.md). No secrets in Git/closing brief.

- [ ] Confirm signup geographical eligibility/access from collection machine/network, free-plan zero-charge + payment/card, region/latency, future commercial terms; no paid plan, cloud SDK, secret in Git, public PostgreSQL/admin access or assumed free limits.
- [ ] Record PG version (16+ compatible client/target), connection limits (simultaneous lock holder + dump), compute/wake/scale-to-zero, storage/transfer quotas, backups/PITR/retention; unknown ≠ unlimited/backed up. Use dedicated direct session host; never transaction pooler for writer/dump.
- [ ] Verify TLS validation/trusted root and host credentials; separate admin/migration vs writer/read credentials, least privileges for operations/`pg_dump`/sequence; no credentials in args/plist/Git/public assets; verify access restrictions + rotation/revocation.
- [ ] Test actual cold connection after natural sleep; record duration/retries/failure mode. Verify session continuity via backend PID + advisory lock ownership on direct endpoint: session A `SELECT pg_backend_pid(), pg_try_advisory_lock(1196444748,5)` (expect `true`); simultaneous B `SELECT pg_try_advisory_lock(1196444748,5)` (expect `false`); A after transaction same PID + `SELECT pg_advisory_unlock(1196444748,5)` (expect `true`); B acquisition succeeds then unlock; close both. No active collector.
- [ ] Confirm app connection budgets, writer lock/clock, peak connections, migration rights, startup exits; close sessions at command end. Endpoint must permit `pg_export_snapshot` + `pg_dump` importing that snapshot while writer connects; idle timeouts allow backup duration; plan-specific coordination limits may apply. If unavailable never fall back to mismatched snapshots: block checkpoint or use owner-quiesced cut with no mutation. No keep-warm/public server.
- [ ] Fresh dedicated DB only: `npm run migrate`, repeat no-op, `D provision A`, `D validate`, `D evidence-init A` with absolute private root, `D validate`, `D storage`. Record ledger/store IDs privately. Check permissions/headroom/local disk durability/private backup destination. Never re-init an already bound recovered ledger; a provisioned/enrolled ledger skips fresh setup ([Check existing ledger](#check-an-existing-ledger)).
- [ ] Prove baseline checkpoint and restore into a different empty private local target via real command/manifest; verify binding/ledger/ownership/extension/version. Recheck with populated permitted evidence. Provider recovery does not replace evidence backup; verify its path/retention without overwriting live DB. Record separately local simulation restore, endpoint logical export/restore, provider recovery if used, and independent evidence availability; one ≠ other three.
- [ ] Measure dump/DB/evidence bytes, backup duration, connections, transfer, cold/wake vs plan. Settle interval/recovery point and independent evidence protection before enrollment (enrolled verify; don't re-enroll). If daily dump won't fit choose explicitly: local persistent PG16+, lower-frequency backup with owner-accepted RPO + verified alternative recovery, or delay enrollment. Never silently skip coverage/assume free plan restores.
- [ ] Confirm study dates + enrollment boundaries (enrolled verify), host availability, reviewer schedule, stop procedure. Neon hosted or persistent operator PG16+ fallback if access/budget/recovery/terms unsuitable.

## Commissioning sequence and study reporting

### Fresh setup

Fresh empty dedicated database only: see checklist fresh-DB bullet. Resume a confirmed new installation at its first uncompleted step; initialize evidence only for a never-bound fresh ledger. A provisioned/enrolled ledger is not fresh — [Check existing ledger](#check-an-existing-ledger).

### Enrollment and study dates

Prerequisite: setup complete (fresh or resumed) or existing enrollment to verify. Enroll prospectively if none exists; if already enrolled, verify.

1. Pre-enrollment: complete persistent-env, backup and identity checks; review open source semantics; ensure intended fixed study, available reviewer and owner election. Plan `D plan --from START --to END --proposed-start START` (`END = START + 7` Moscow days, exclusive); record plan/dates/`ledgerId`/versions privately. Enroll prospectively `D enroll --start START A` (or per source deliberately); verify enrollment IDs/dates and 14 scope/date cells. Keep study start immutable privately (no DB marker). If enrolled, verify; never re-enroll/replace start or backfill old holes.
2. **Do not** set `--end-before` to seventh date only to define report window; report boundary is not necessarily enrollment end. If continuing collection and later clean window possible, leave schedule open or choose actual prospective end. If enrollment accidentally partial, report deficiency; never retroactively change study start/denominator.

### Check an existing ledger

Prerequisite: private environment for that explicit live ledger; existing, not fresh — never repeat migrate/provision; initialize evidence only for a never-bound fresh ledger; never replace a missing bound store. For setup, interruption, reviewed changes or diagnosis (not an ordinary day) run `D validate`, `D storage`, `D status --brief`, `D plan --from TODAY --to TOMORROW` (Moscow dates). `validate` checks live profile/provision digest/config pins, enrollment boundary digests, historical live manifests and evidence-root access; `storage` is metadata only; default brief covers closed dates, so inspect a range including today. The daily hot path enforces live profile, provision digest/config pin, schema, clock, evidence binding/headroom, enrollment and source/origin gates without historical audits. Verify existing enrollment IDs/dates/14 cells privately if enrolled; otherwise enroll prospectively ([Enrollment and study dates](#enrollment-and-study-dates)). Expected: matching pins, gaps/blockers exit `0`, no writes/recovery. Stop on `WRONG_PROFILE`, `CONFIG_DRIFT`, `EVIDENCE_DIR_UNAVAILABLE`, refusal `4`; restore bound root/permissions/space; never backdate/re-enroll/rewrite deficient start.

### Collection and non-success

Prerequisite for an ordinary commissioned day: [boundaries](#operating-model-and-hard-boundaries), [private environment](#private-environment), permitted source conditions (due enabled scope in Moscow window, no active origin stop/denial). Do not pre-warm the database or make a manual store probe to test readiness; the command's own single direct connection is the cold-start/wake path with existing bounded transient retries and startup checks. `validate`/`storage`/`status`/`plan` are setup/diagnosis reports, not a daily prerequisite sequence. The current interrupted, uncommissioned ledger belongs to [Check an existing ledger](#check-an-existing-ledger).

1. **Ordinary day:** run `D collect --live` once inside the open window (from the enrolled local opening time, default 00:00, before next local midnight); it does due work or returns not-due/no-work, never sleeps for a future slot. Sanitized phase lines go to stderr (`Connecting to PostgreSQL...`, `Checking ledger and writer ownership...`, `Collecting: source...`, `Waiting until HH:MM MSK — origin pacing (duration)` only while pacing an authorized in-progress acquisition, `Finishing...`); structured result is stdout JSON. Save scope results, run/attempt IDs, acquisition/dispatch counts, holds/quarantines/stops and DB/evidence problems. Exit `0` done/already/no-work or `2` attention including partial; read/invocation is neither publication nor study cell. On `SESSION_LOST`/`COMMIT_UNKNOWN` (exit `1`) inspect durable state before another invocation; last stderr phase is observed phase, not cause.
2. Non-success outcomes:

| Observation | Required action |
|---|---|
| Genuine 403/429/challenge/denial or objection | preserve origin safety stop, disable affected source when appropriate, no bypass/proxy/hammering/automatic clear; review authorization + observed block before explicit release |
| DB cold/unreachable before invocation | no shop request or made-up run; existing bounded connection attempts/timeouts log safe infrastructure failure; check DB/clock/host; normal same-day invocation only while open; no preliminary wake visit |
| Evidence store missing/unbound/unwritable/too little headroom | refuse before capture; restore bound root/permissions/space, check identity/storage; never `evidence-init` replacement for bound store |
| Source failure eligible for same-day retry | investigate failed run, quotas/origin/window; explicit `D retry --live --run-id ID` only if permitted; same deadline/phases/no reconnect; no fetch yesterday |
| Session loss, timeout or unmatched reservation | inspect status/attempts and reconcile under ordinary writer or checkpoint before considering another invocation; preserve unknown-dispatch stop + dispatch budget, no blind repeat; timeout poisons the session and disposes its transport without replay |
| One source succeeds, other blocked | retain successful independent publication, overall attention, missing cell for other; address only affected origin |

3. **Regard region evidence:** the reviewed Moscow town rule (ADR 0012) verifies `__NEXT_DATA__` town 44/`Москва` + schedule city 44; missing or mismatched state stays `REGION_EVIDENCE_UNVERIFIED` quarantine. Clean two-source sign-off still needs Citilink and seven clean dates; one scope alone is not study.
4. **Next separately authorized commissioning observation:** after resumption checks and confirmation of current eligibility and origin restrictions, observe one ordinary invocation without external warming. If it works, pursue the first retained candidate and review; if it fails, use its last phase and durable state to decide the next change. Do not add more infrastructure in anticipation of that evidence.

### First-candidate review

Prerequisite: retained live capture/interpretation in bound evidence root. Inspect each source's first complete three product captures with `D inspect-capture`, interpretation with `D inspect`; compare retained inert bytes to normalized facts locally; never execute page scripts/republish full pages; inspect all three boards/source before approving first baseline.

| Observation | Required action |
|---|---|
| Eligible complete held baseline, all three reviewed/valid | inspect literal `reviewDigest`; approve original interpretation with actor/reason + CAS if required; verify publication/coverage and exact-board comparison at original verification time; do not recollect |
| Missing/wrong region, identity, semantics, price/condition evidence, incomplete required set | retain quarantine or reject unsafe hold; disable affected source for investigation if unresolved; diagnose retained bytes offline; no partial publication, manual hard-gate waiver or retry around it |
| Regard `REGION_EVIDENCE_UNVERIFIED` | preserve hard quarantine, block publication; review new rule/build/pins + offline regression before supported correction/re-enablement; no invented live approval/arbitrary historical contract replay |
| Reviewer unavailable | leave held, never auto-approve; record actual later decision + late outcome; valid later decision doesn't make on-time publication |
| Digest/CAS stale or publication changed while reviewing | rerun `inspect`/`status`, compare actual current publication + original retained evidence, review anew; never substitute digest/blindly repeat approve |
| Legitimate ≥30% drift hold under implemented rule | inspect relevant prior accepted comparison + retained new capture; verify regular price/terms/identity + flagged anomalies; approve only genuinely valid candidate, otherwise reject + diagnose offline |

Expected/stop: approve only eligible complete reviewed hold using literal digest with actor/reason and CAS `--expected-publication-id` where required; reject unsafe holds with `D reject`; correct by supported offline `D replay` only. Stop on unresolved mismatch, stale digest/CAS, missing evidence, region unverified, origin denial or reviewer absence; never waive hard gates.

### After reviewed changes
Preserve original audit facts, publication CAS, verification dates and prior failures; use only supported replay or correction. A changed selector, build, rule or board list is a new `release` in `src/sources/KEY/source.ts`. Run `npm run source:lock`: it appends `KEY@RELEASE` and refuses to change an existing line. Never edit an old lock line, `source_release` row or pin by hand. The next tick enrolls the new release prospectively, and its first result needs a baseline approval. `daily validate` compares historical enrollment with live manifest pins. If a contract cannot admit a change, return it for review. Never rewrite evidence or replace a ledger to erase a bad week.

### Separate controls

Confirm source-disable, origin-stop, technical quarantine separately; `enable` doesn't erase origin stop. Close day with checkpoint + private reviewer/operations record.

### Closed dates and claims

Prerequisite: closed Moscow dates. Report missing evidence and recorded decisions as gaps, not reasons to defer reporting. After seventh date's Moscow midnight report original fixed `[studyStart, studyStart+7)` whether or not successful via existing operator read model, not arbitrary latest seven rows (report boundary not necessarily enrollment end).

1. **Seven dates/clean window:** each subsequent scheduled date inspect ≥1 rotating board/source and every flagged anomaly (all boards in a hold; rotation D1–D6: board 1,2,3,1,2,3 per store; first baseline all three). Never erase missed samples; later visits are separate dated checks. Positive sign-off needs seven consecutive closed Moscow dates with both intended schedules, 14/14 genuine complete in-window live acquisitions, 14/14 valid on-time publications (`A = B = C = N = 14`), traceable permitted evidence, all required samples/anomalies inspected, no outstanding discrepancy/review, no stale/quarantined winner, offline failure matrix and actual restore proof passed. Missing enrollment, disabled/held/late cells, fixtures/simulation don't qualify; correction/replay can't change collector performance or original verification times. Keep original seven-date report even on failure; evaluate later clean windows separately. Private report (blanks, no fabrication): `Study [____,____) MSK | ledger ____ | review cutoff UTC ____ | intended 14 | enrolled N ____ | A ____ | B ____ | C ____`; rows `Date | Scope | Expected/enrolled | Invocation/attempt IDs | Reserved/outcomes/unknown | Complete at | First valid publication at | On-time/late/none | Cell issue | Capture/sample IDs | Discrepancy/resolution`; recovery `Recovery cut ____ | independent copy ____ | DB archive bytes ____ | verified distinct hashes ____ | missing/corrupt ____ | expired/excluded ____ | restore gate ____ | elapsed ____`; footer `Initial study verdict ____ | later clean window ____ | rolling 30 closed dates/targetState ____ | unresolved blockers ____ | next owner action ____`. Freeze at cutoff; append resolutions as new as-of records.
2. **Rolling 30 closed dates:** report separately using ADR 0010 numerator/denominator + `targetState` (initial target ≥95% on-time due slots, exact `100*B >= 95*N`; e.g. N=60, B=57 is 95%, not seven-date clean window). Don't hardcode N=60 for partial enrollment or infer pass from rounded percentage. Rolling-30 is a later operating target, not prerequisite to wait 30 days before evaluating the seven-date window. First dates, later clean window and rolling reliability stay separate; only these rules permit a positive claim.

### Storage and transfer observations

`D storage` metadata only. Record `database.measuredBytes/measurementAvailable`, `captures.*`, `physical.*`, `growthByDate` before/after runs. Null/unavailable DB size = unknown, not zero. Verify bytes by manifest/hash; replay separately. Preflight reserve = `64 MiB + (outstanding pages + 1) × maxResponseBytes`; never override `STORAGE_HEADROOM`. Measure six-page-day raw bytes separately from unique stored bytes, failed/retry diagnostics and manifest/backup overhead; count retries separately. Historical 840,710 B and 626,017 B spike examples illustrate only (`4,400,181 B`/six-page day; ~126 MiB/30 days pre-dedup), not current sizes. Distinguish transfer encoding from `.bin` bytes and compressed dump size; seven 30-day copies illustrate ~882 MiB (~0.86 GiB) pre-expiry/dedup, not measured cost. No cross-archive hardlink/cleanup scheme to shrink estimates.

### Public sheet contract
The sheet is a one-way static export from validated live ledgers under the ADR 0010 public contract: accepted offers, eligible terms, attribution and destination. It carries no fixture or simulation rows, operator fields, credentials, database connections, raw evidence, diagnostics, or private IDs and notes. It works without JavaScript, prints absolute as-of and verification times, and treats freshness as historical after expiry. Withdrawal needs an explicit removal, redeployment and cache handling. [STATE](STATE.md) tracks the wider public-export gate.

## Operator decisions

Owner decides privately; check [STATE](STATE.md), don't repeat completed setup.

- Restore proof not passed: provide compatible PG18 `pg_dump`/`pg_restore` clients + genuine `npm run restore:rehearse` pass; install/manifest test not proof.
- Target not selected/verified: choose direct-session DB with verified zero-cost plan/region/access/TLS/quotas/recovery terms (Neon free plan or local PG16+ fallback), private evidence root + backup destination (and second medium), acceptable recovery point if daily dumps don't fit, scheduling host/login/runtime readiness.
- Starting study: choose prospective start, reviewer availability, stricter source retention permissions; enrolled study verify settled rather than re-enroll.
- Never put passwords in repository or closing brief.
