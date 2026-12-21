# Operator runbook — daily GPU price ledger

Operator runbook for the Step 5 ledger: one owner-operated foreground writer on one persistent direct-session PostgreSQL database, with private evidence and backup destinations outside Git. Commands target an explicitly chosen installation, not checkout defaults; HTTP read server is optional, no permanent server required. Dated state: [STATE](STATE.md); backup/restore/retention: [recovery.md](./recovery.md); historic record: [ADR 0011](decisions/0011-step5-recovery-and-commissioning.md).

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
- **Configuration:** `GPU_LEDGER_MARKET` selects `ru-moscow` (default) or `us-online`; closed `GPU_LEDGER_DEPLOYMENT` selects its original when absent or matching supplement (`ru-moscow-r5`, one KNS route; no US supplement). Pins live in `src/domain/reviewed-config.ts`. RF: `watchlist-v1.json` + `catalog/watchlist-v1.json` (`1`/rules `2`/`daily-safety-v2`/`regard@2.0.0`,`citilink@2.0.0`). US: `*-us-v1.json` (`us-1`/policy `1`/`sourceKey@1.0.0`/`sourceKey-us-online-v1`, USD, region `US-online`). Supplement: `*-ru-r5.json` (`ru-r5`/`kns@1.0.0`/`kns-ru-moscow-v1`). No CLI/env fixture or clock override in live mode.
- **Network:** only `daily collect --live` and `daily retry --live --run-id ID` build production HTTP client. `plan`, `status`, inspection, review, backup, `restore:rehearse` never contact stores; `restore:rehearse` uses own disposable loopback clusters, ignores ambient operator DB/evidence env.
- **No auto-recovery:** no automatic whole-run retry, source re-enable/origin clear, keep-warm, automatic evidence expiry/pruning, or background server/scheduler installed here.

## Private environment

Secrets in private file outside repo (e.g. `0600` `worker.env` in `0700` dir). No credentials in Git, args, plist `EnvironmentVariables`, shell history, public assets. Minimum:

```sh
DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/DATABASE?sslmode=verify-full&sslrootcert=/ABSOLUTE/PRIVATE/CA.pem'
GPU_LEDGER_EVIDENCE_DIR='/ABSOLUTE/PRIVATE/gpu-ledger/evidence'
GPU_LEDGER_BACKUP_DIR='/ABSOLUTE/PRIVATE/gpu-ledger/backups'
# Optional; must be an existing absolute directory if set:
# GPU_LEDGER_PG_BIN='/ABSOLUTE/PRIVATE/postgresql-18/bin'
# Paired sheet (one selected deployment + explicit counterpart; placeholders only):
# GPU_LEDGER_MARKET='us-online'
# GPU_LEDGER_DEPLOYMENT='us-online' # optional closed selector; absent=market original
# GPU_LEDGER_OTHER_DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/OTHER_DB?sslmode=verify-full&sslrootcert=/ABSOLUTE/PRIVATE/CA.pem'
```

### Two-market operation

`GPU_LEDGER_MARKET` / `GPU_LEDGER_DEPLOYMENT` select one deployment; each has its own database, identity, evidence root, enrollment and safety state. Run writers and portfolio sync sequentially: writer lock is database-local. Combined `page:public`/`page:sync` need `DATABASE_URL` + explicit `GPU_LEDGER_OTHER_DATABASE_URL`; invalid counterpart fails before writing. Selected supplement needs `GPU_LEDGER_PRIMARY_DATABASE_URL`; active non-selected Moscow supplement needs `GPU_LEDGER_RU_SUPPLEMENT_DATABASE_URL`. Public contributors stay originals-only until activation; supplemental delivery deferred, sheet untouched; each market uses one historical cut. Approval may publish intermediate edition; footer-only repeat is `unchanged`. On delivery failure inspect DB/file/repo/remote/deployed separately; repair via no-traffic `page:sync`/Git, never reacquire. `page:manual` is local; `.local/sheet-review/` previews are synthetic/gitignored. See [ADR 0013](decisions/0013-us-online-market-and-sparse-coverage.md), [0014](decisions/0014-supplemental-acquisition-deployment-and-common-market-cut.md).

Backup/recovery: one direct host/user/database, explicit port/default 5432, non-empty password, explicit `sslmode`. Remote hosts require `verify-full` with explicit absolute `sslrootcert` shared by Node `pg` and libpq (`PGSSLROOTCERT`); missing root refused (`TLS_ROOT_CERT_REQUIRED`), not two default trust stores. Child libpq sets `PGGSSENCMODE=disable` under `verify-full`; loopback rehearsal may use `disable`. Duplicate query options, alternative connection overrides, pooler hosts, `require`/`verify-ca` and bypasses refused. Backup builds child libpq env explicitly; temporary `0600` `PGPASSFILE` in fresh `0700` dir canonically verified outside repo; never URI/password as child arg; credential-dir cleanup failure surfaces sanitized message without secret/path.

## Operator command card

Notation: `D = npm run daily --`; `KEY = reviewed source key`; `A = --actor NAME --reason "TEXT"`; `DATE = YYYY-MM-DD` Moscow date; `ID` = immutable row ID; `HEX` = literal `reviewDigest` from `inspect`, never guessed. Bracketed values optional. Set private env first. `plan`/`status` are DB reads, never contact stores; gap/blocker reports exit `0`, never write/recover. Live review/evidence/acquisition need `GPU_LEDGER_EVIDENCE_DIR`; `collect`/`retry` are foreground one-shot: sanitized stderr, JSON stdout, finite deadline (timeout poisons/disposes session; no reconnect/replay). Output never prints connection strings, cookies, bodies, raw paths or exception objects.

| Task | Invocation | Success / action |
|---|---|---|
| Migrate (operator only) | `npm run migrate` | 0 applied list or `[]`; special 2/3/4/6 below |
| Initialize / validate | `D provision A` ; `D validate` | fresh live classification, then read pin/profile report; provisioning creates no enrollment/attempts |
| Bind / capacity | `D evidence-init A` ; `D storage` | fresh private live store only; metadata-only storage report |
| Preview | `D plan --from DATE --to DATE [--proposed-start DATE] [--source KEY]` | 0 reports planned slots/blockers; no source request |
| Enroll / end | `D enroll --start DATE [--end-before DATE] [--source KEY] [--opens-at HH:MM] A` ; `D end-enrollment --id ID --end-before DATE A` | prospective effective schedule, no backdating; default opens 09:00 local |
| Run today | `D collect --live` | 0 done/already/no-work; 2 any attention including partial |
| Read | `D status [--from DATE --to DATE] [--source KEY]` ; `D status --brief [--from DATE --to DATE]` | 0 on successful read even with gaps; brief no `--source`, max 30 dates |
| Inspect | `D inspect-capture --capture-id ID` ; `D inspect --interpretation-id ID` | read retained facts and literal digest; no approval |
| Approve / reject | `D approve --interpretation-id ID --digest HEX A [--expected-publication-id ID]` ; `D reject --interpretation-id ID --digest HEX A` | approve only eligible reviewed hold; required current-publication CAS for replacement |
| Correct by replay | `D replay --interpretation-id ID A [--expected-publication-id ID]` | offline retained evidence, original times; 2 if review held |
| Stop / resume | `D disable --source KEY A` ; `D enable --source KEY --expected-disable-id ID A` | emergency disable independent of writer; resume only after review |
| Release origin | `D origin-clear --source KEY [--expected-blocked-at UTC_INSTANT] A` | alias `clear-origin`; observed timestamp, never bypass denial |
| Eligible retry | `D retry --live --run-id ID` | same-day eligible failed run only; policy decides; explicit owner exception `--override-cooldown --actor A --reason T` overrides an HTTP_429 cooldown and records a `policy_change` decision |
| Checkpoint | `npm run backup` | 0 policy-compliant complete or explicitly policy-limited; 2 evidence incident/reconciliation attention; 3 busy; 4 refused; 1 failed |
| Manual offer | `npm run manual:offer -- add --market KEY --board SLUG --store NAME --price AMOUNT --tax TAX --url URL [A]` | writes `data/manual-offers.json`; run `page:sync` to publish |
| Local proof | `npm run restore:rehearse` | 0 actual complete rehearsal; 4 prerequisites unavailable/usage; 1 actual failure |

`plan --from/--to` and `status --brief --from/--to` use **exclusive end** (`to` = day after last requested date). `--brief` defaults to last seven closed Moscow dates + fixed trailing 30-date rolling sample, rejects `--source`, uses same read model as `/v1/operation/coverage`, adds no writer/network/evidence action, exits `0` on successful read even with gaps/holds. `plan --proposed-start` previews un-enrolled slots only, no writes. Enrollment defaults to none; review to no auto-approval.

### Read interface

HTTP read-only; no write routes. Shopping: `GET /`, `/v1/configs/:slug/offers`, `/v1/coverage`, `/v1/markets`, `/v1/configs`; operator: `GET /coverage`, `/v1/operation/coverage` (JSON `schemaVersion: 1`); readiness: `GET /health` (200 ready, 503 unless DB/profile matches). All responses `Cache-Control: no-store`. Strict scalar query keys, no repeats/brackets/overrides; coverage `from`/`to` 1–30 dates exclusive, not past tomorrow. Errors: constant-message HTML for `/` and `/coverage`, typed JSON otherwise; no SQL/driver/credential/path detail.

Optional server: `npm run serve` (`127.0.0.1:3000`, saved/synthetic fixture on disposable embedded PostgreSQL, ignores `DATABASE_URL`, no live grid) or `npm run serve:live` (explicit external direct-session `DATABASE_URL`, refuses unclassified/fixture/simulation/legacy/drifted, seeds nothing, real UTC clock, `live` profile). Saved comparisons are historical fixtures, not prices. Local entry points (`npm test`, `demo`, `regard`, `watchlist`, `ingest`) use disposable embedded PG 18+, classify as `fixture`, ignore `DATABASE_URL`; `ingest` is synthetic-only; `typecheck` is `tsc --noEmit`. Detail: `src/http.ts`, [ADR 0010](decisions/0010-step5-coverage-and-reliability.md), [README](../README.md).

### Exit vocabulary

- **Ordinary `daily`:** `0` success/genuine no-op/already published/successful read; `2` attention/hold/quarantine/failure/stop/operational skip/replay hold; `3` BUSY writer contention; `4` invalid usage/refusal/profile/config/clock/store identity/stale digest or CAS; `1` shared DB/infrastructure/session loss/unexpected.
- **`migrate` differs:** `0` success/none pending; `2` usage/missing `DATABASE_URL`; `3` BUSY; `4` drift/refusal/clock; `6` session/unexpected. Allowlist `0001_init.sql`, `0002_daily_ledger.sql`, `0003_live_watchlist.sql`; refuses unknown applied filenames, populated unrecognized public schema, future schema contract, unknown on-disk SQL; never classifies ledger automatically.
- **`backup` differs:** `0` DB checkpoint complete and all currently permitted evidence verified (complete or explicitly policy-limited); `2` completed DB checkpoint with missing/corrupt/unresolved-authorization evidence or stale-attempt reconciliation attention; `3` BUSY; `4` refused inputs/tools/config/identity/permissions; `1` I/O, dump, DB/session or unexpected failure.
- **`restore:rehearse` differs:** `0` genuine complete rehearsal; `4` missing/incompatible client prerequisites or invalid usage (`restore not rehearsed`); `1` actual dump/restore/assertion failure. No URL/target args; ignores ambient operator env.

**Reading rule:** after `0` inspect whether scope published or was not due/already handled; after `2` act on individual source/backup-attention reason; after `3` check active writer not repeated invoking; after `4` fix named prerequisite or stale CAS/digest before another action; after `1`/migrate `6` inspect state before retry (prior commit may be indeterminate). Aggregate exit codes are not per-source verdicts. Never blanket launchd `KeepAlive` on failure. Successful read is not successful acquisition.

## Scheduling and logs

Use macOS user `LaunchAgent` only on owner choice. Observed host timezone `Europe/Moscow`; launchd uses **host's** configured timezone, recheck after travel/timezone changes. 09:00 Moscow is initial preference, not proven refresh. Worker authoritative: each scope's Moscow civil-date window [09:00 local, next midnight), keyed by local midnight UTC. Pre-09:00 may no-op; after midnight never fetch yesterday.

Example plist (not installed; replace `/ABSOLUTE` locally — launchd doesn't expand `~`/shell vars in path fields):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.gpu-price-ledger.collect</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>/ABSOLUTE/PRIVATE/collect.sh</string></array>
  <key>WorkingDirectory</key><string>/ABSOLUTE/REPO</string>
  <key>RunAtLoad</key><true/>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer></dict>
  <key>StandardOutPath</key><string>/ABSOLUTE/PRIVATE/log/collect.log</string>
  <key>StandardErrorPath</key><string>/ABSOLUTE/PRIVATE/log/collect.err</string>
</dict></plist>
```

Keep wrapper/config/logs outside repo: dir/wrapper `0700`, env/log files `0600`. Precreate log dirs/files privately **before** bootstrap (launchd opens stdout/stderr before wrapper umask). No credentials in `EnvironmentVariables`/`ProgramArguments`. No `KeepAlive`, `StartInterval`, rapid reruns.

Example wrapper (not installed):

```sh
#!/bin/sh
set -eu
umask 077
printf '%s command=collect start\n' "$(/bin/date -u +%FT%TZ)"
cd /ABSOLUTE/REPO
set -a
. /ABSOLUTE/PRIVATE/worker.env
set +a
unset OPENCODE_DEBUG_PG
rc=0
/ABSOLUTE/NODE24 --import tsx /ABSOLUTE/REPO/scripts/daily.ts collect --live || rc=$?
printf '%s command=collect exit=%s\n' "$(/bin/date -u +%FT%TZ)" "$rc"
exit "$rc"
```

Use validated Node 24 + local `tsx`; verify `node --import tsx` with safe `plan`/`status` before enabling. No install/fetch/download on wake. Explicit `PATH` for absolute `npm run daily -- collect --live`. Private env assignments only; never trace. Separate admin backup credentials from routine wrapper. Host privacy controls can block background agent despite interactive shell: verify a safe read-only invocation in launch context, path/access, screen-lock/sleep and log creation before enrolling.

`RunAtLoad` = load/login, not cold-boot daemon/unconditional wake callback. Missed Calendar triggers may coalesce at wake; powered-off/logged-out/agent-disabled/sleeping/missed runs not guaranteed. On wake run one `D collect --live`; it does due work or returns not-due/no-work without sleeping for a future slot. Use `D status --brief`, `D plan` or `D retry --live --run-id ID` (only eligible failure) for diagnosis/interruption, not as a mandatory daily sequence. `BUSY` inspect later; unknown outcome inspect/reconcile before another invocation; denial no bypass. Never retry held/quarantined publication as ordinary acquisition.

`plutil -lint` prepared plist; only when explicitly ready `launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/local.gpu-price-ledger.collect.plist"`, inspect `launchctl print gui/$(id -u)/local.gpu-price-ledger.collect`, pause `launchctl bootout gui/$(id -u) "$HOME/Library/LaunchAgents/local.gpu-price-ledger.collect.plist"`. `RunAtLoad` can start immediate real collection; don't bootstrap during engineering acceptance.

Inspect logs daily; rotate weekly or at small measured size while stopped, retain e.g. four weekly summaries, UTC timestamps, exit/scope outcomes. Incident classes: missing invocation, local launch error, DB unavailable before run, shared DB loss during run, source refusal. Launch failure may leave only OS/local logs; coverage reports calendar absence independently.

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

1. **Ordinary day:** run `D collect --live` once after 09:00 Moscow and before next midnight; it does due work or returns not-due/no-work, never sleeps for a future slot. Sanitized phase lines go to stderr (`Connecting to PostgreSQL...`, `Checking ledger and writer ownership...`, `Collecting: source...`, `Waiting until HH:MM MSK — origin pacing (duration)` only while pacing an authorized in-progress acquisition, `Finishing...`); structured result is stdout JSON. Save scope results, run/attempt IDs, acquisition/dispatch counts, holds/quarantines/stops and DB/evidence problems. Exit `0` done/already/no-work or `2` attention including partial; read/invocation is neither publication nor study cell. On `SESSION_LOST`/`COMMIT_UNKNOWN` (exit `1`) inspect durable state before another invocation; last stderr phase is observed phase, not cause.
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

Preserve original audit facts, pin constraints, publication CAS, verification dates and prior failures; use only supported replay/correction. `daily validate` compares historical enrollment + live manifest pins; new selector/build/pin isn't deployable over existing enrollment by editing JSON, ending/re-enrolling or bumping version. If a pinned contract can't admit change, return for reviewed compatibility/transition. Never mutate old pins, rewrite evidence or replace a ledger to erase a bad week.

### Separate controls

Confirm source-disable, origin-stop, technical quarantine separately; `enable` doesn't erase origin stop. Close day with checkpoint + private reviewer/operations record.

### Closed dates and claims

Prerequisite: closed Moscow dates. Report missing evidence and recorded decisions as gaps, not reasons to defer reporting. After seventh date's Moscow midnight report original fixed `[studyStart, studyStart+7)` whether or not successful via existing operator read model, not arbitrary latest seven rows (report boundary not necessarily enrollment end).

1. **Seven dates/clean window:** each subsequent scheduled date inspect ≥1 rotating board/source and every flagged anomaly (all boards in a hold; rotation D1–D6: board 1,2,3,1,2,3 per store; first baseline all three). Never erase missed samples; later visits are separate dated checks. Positive sign-off needs seven consecutive closed Moscow dates with both intended schedules, 14/14 genuine complete in-window live acquisitions, 14/14 valid on-time publications (`A = B = C = N = 14`), traceable permitted evidence, all required samples/anomalies inspected, no outstanding discrepancy/review, no stale/quarantined winner, offline failure matrix and actual restore proof passed. Missing enrollment, disabled/held/late cells, fixtures/simulation don't qualify; correction/replay can't change collector performance or original verification times. Keep original seven-date report even on failure; evaluate later clean windows separately. Private report (blanks, no fabrication): `Study [____,____) MSK | ledger ____ | review cutoff UTC ____ | intended 14 | enrolled N ____ | A ____ | B ____ | C ____`; rows `Date | Scope | Expected/enrolled | Invocation/attempt IDs | Reserved/outcomes/unknown | Complete at | First valid publication at | On-time/late/none | Cell issue | Capture/sample IDs | Discrepancy/resolution`; recovery `Recovery cut ____ | independent copy ____ | DB archive bytes ____ | verified distinct hashes ____ | missing/corrupt ____ | expired/excluded ____ | restore gate ____ | elapsed ____`; footer `Initial study verdict ____ | later clean window ____ | rolling 30 closed dates/targetState ____ | unresolved blockers ____ | next owner action ____`. Freeze at cutoff; append resolutions as new as-of records.
2. **Rolling 30 closed dates:** report separately using ADR 0010 numerator/denominator + `targetState` (initial target ≥95% on-time due slots, exact `100*B >= 95*N`; e.g. N=60, B=57 is 95%, not seven-date clean window). Don't hardcode N=60 for partial enrollment or infer pass from rounded percentage. Rolling-30 is a later operating target, not prerequisite to wait 30 days before evaluating the seven-date window. First dates, later clean window and rolling reliability stay separate; only these rules permit a positive claim.

### Storage and transfer observations

`D storage` metadata only. Record `database.measuredBytes/measurementAvailable`, `captures.*`, `physical.*`, `growthByDate` before/after runs. Null/unavailable DB size = unknown, not zero. Verify bytes by manifest/hash; replay separately. Preflight reserve = `64 MiB + (outstanding pages + 1) × maxResponseBytes`; never override `STORAGE_HEADROOM`. Measure six-page-day raw bytes separately from unique stored bytes, failed/retry diagnostics and manifest/backup overhead; count retries separately. Historical 840,710 B and 626,017 B spike examples illustrate only (`4,400,181 B`/six-page day; ~126 MiB/30 days pre-dedup), not current sizes. Distinguish transfer encoding from `.bin` bytes and compressed dump size; seven 30-day copies illustrate ~882 MiB (~0.86 GiB) pre-expiry/dedup, not measured cost. No cross-archive hardlink/cleanup scheme to shrink estimates.

### Pages handoff (Step 6, out of scope)

Step 6: trusted one-way static export from validated live ledger only, using ADR 0010 sanitized public contract (approved/accepted DTOs, eligible source/terms, attribution/destination; no fixture/simulation/operator fields, credentials, DB connection, protected raw evidence, diagnostics, private IDs/notes or browser-to-Neon). Static copy shows historical/as-of + generation/verification timestamps absolutely, works without JavaScript, treats freshness as historical after expiry; withdrawal needs explicit removal/redeployment + cache handling. No deployment/portfolio edit in Step 5; follow portfolio instructions only in Step 6.

## Operator decisions

Owner decides privately; check [STATE](STATE.md), don't repeat completed setup.

- Restore proof not passed: provide compatible PG18 `pg_dump`/`pg_restore` clients + genuine `npm run restore:rehearse` pass; install/manifest test not proof.
- Target not selected/verified: choose direct-session DB with verified zero-cost plan/region/access/TLS/quotas/recovery terms (Neon free plan or local PG16+ fallback), private evidence root + backup destination (and second medium), acceptable recovery point if daily dumps don't fit, scheduling host/login/runtime readiness.
- Starting study: choose prospective start, reviewer availability, stricter source retention permissions; enrolled study verify settled rather than re-enroll.
- Never put passwords in repository or closing brief.
