# Operator runbook — daily GPU price ledger

This is the operator front door for the Step 5 operational ledger. It is deliberately written for a
single owner-operated writer against one persistent, direct-session PostgreSQL database, with a
private local evidence root outside Git and a private backup destination. It is an implementation
and operating guide, **not** evidence of a live study, a Neon deployment or a completed restore.
See [recovery.md](./recovery.md) for the longer backup/restore procedure and
[decisions/0011-step5-recovery-and-commissioning.md](./decisions/0011-step5-recovery-and-commissioning.md)
for the implementation record and remaining blockers.

## Operating model and hard boundaries

- **Database:** explicit external `DATABASE_URL`; direct PostgreSQL session required (transaction
  pooler hosts such as `*-pooler` are refused). Neon PostgreSQL 16+ is intended if the owner can
  verify free-plan eligibility, quotas, wake behaviour, TLS and recovery terms; a persistent local
  PostgreSQL 16+ database is the explicit fallback. There is no disposable embedded fallback for
  operational commands and no server process in this repository.
- **Writer:** one owner-machine foreground invocation at a time. The writer takes the two-int
  advisory lock `(1196444748, 5)` on one direct PostgreSQL client for the whole invocation. It
  verifies database/host clock skew (5 s tolerance, measured round trip ≤ 2 s). `BUSY` means another
  writer holds the lock; do not start a second collector.
- **Independent kill switch:** `daily disable --source KEY` bypasses the writer advisory lock and
  uses one short standalone transaction locking only that source row. It hides offers immediately
  without rewriting history. `enable` requires the writer lock and the latest disable decision ID.
  Origin blocks are separate and cleared only with the observed `blocked_at` token.
- **Evidence:** live commands require an explicit absolute private `GPU_LEDGER_EVIDENCE_DIR`
  outside the repository. `evidence-init` binds a fresh live ledger to a new private root via the
  private `.ledger-evidence.json` dotfile and one append-only `evidence_init` decision. Back up the
  dotfile with every permitted `.bin` body. The logical dump alone does not recover evidence.
- **Configuration:** reviewed configuration is `fixtures/watchlist-v1.json` and
  `fixtures/catalog/watchlist-v1.json` with checked-in digest pins in
  `src/domain/reviewed-config.ts` (catalog `1`, rules `2`, safety `daily-safety-v2`, builds
  `regard@2.0.0` / `citilink@2.0.0`). No CLI flag or environment variable selects a fixture/clock
  override in operational live mode.
- **Network:** only `daily collect --live` and `daily retry --live --run-id ID` construct the
  production HTTP client. `plan`, `status`, inspection, review, backup and `restore:rehearse` do not
  contact stores. `restore:rehearse` constructs its own disposable loopback clusters and ignores
  ambient operator database/evidence variables.
- **No auto-recovery:** there is no automatic retry of a whole daily run, no automatic source
  re-enable/origin clearance, no keep-warm request, no automatic evidence expiry/pruning and no
  background server or scheduler installed by this repository.

## Private environment

Keep operational secrets in a private file outside the repository (for example a `0600`
`worker.env` in a `0700` directory). Do not put credentials in Git, command arguments, plist
`EnvironmentVariables`, shell history or public assets. Minimum variables:

```sh
DATABASE_URL='postgres://USER:PASSWORD@HOST:5432/DATABASE?sslmode=verify-full&sslrootcert=/ABSOLUTE/PRIVATE/CA.pem'
GPU_LEDGER_EVIDENCE_DIR='/ABSOLUTE/PRIVATE/gpu-ledger/evidence'
GPU_LEDGER_BACKUP_DIR='/ABSOLUTE/PRIVATE/gpu-ledger/backups'
# Optional; must be an existing absolute directory if set:
# GPU_LEDGER_PG_BIN='/ABSOLUTE/PRIVATE/postgresql-18/bin'
```

Backup/recovery connection rules: a single direct host/user/database, explicit port or default
5432, explicit non-empty password, and explicit `sslmode`. Remote hosts require
`sslmode=verify-full` with an explicit absolute trusted root URL parameter (`sslrootcert`) shared by
the Node `pg` driver and libpq (`PGSSLROOTCERT`); a remote `verify-full` URL without `sslrootcert`
is refused (`TLS_ROOT_CERT_REQUIRED`) rather than relying on two different default trust stores. The
child libpq environment also sets `PGGSSENCMODE=disable` under `verify-full` so GSS encryption cannot
replace the verified TLS transport. Loopback disposable rehearsal targets may use
`sslmode=disable`. Duplicate query options, alternative connection overrides, pooler hosts,
`require`/`verify-ca` shortcuts and certificate-verification bypasses are refused. The backup command
builds its child libpq environment explicitly and uses a temporary `0600` `PGPASSFILE` in a fresh
`0700` directory canonically verified outside the repository; it never passes a URI or password as a
child argument, and any credential-directory cleanup failure is surfaced as a sanitized warning or
error without the secret or path.

## Operator command card

Notation: `D = npm run daily --`; `KEY = regard | citilink`; `A = --actor NAME --reason "TEXT"`;
`DATE = YYYY-MM-DD` Moscow civil date; `ID` is the applicable immutable row ID; `HEX` is the literal
`reviewDigest` printed by `inspect`, never guessed. Bracketed values are optional, not shell
literals. Set the operational private environment first. `plan`/`status` are DB reads (not
internet-free when the DB is remote) and never contact stores. Live review/evidence/acquisition
commands require explicit `GPU_LEDGER_EVIDENCE_DIR`.

| Task | Invocation | Success / action |
|---|---|---|
| Migrate (operator only) | `npm run migrate` | 0 applied list or `[]`; special 2/3/4/6 below |
| Initialize / validate | `D provision A` ; `D validate` | fresh live classification, then read pin/profile report; no enrollment |
| Bind / capacity | `D evidence-init A` ; `D storage` | fresh private live store only; metadata-only storage report |
| Preview | `D plan --from DATE --to DATE [--proposed-start DATE] [--source KEY]` | 0 reports planned slots/blockers; no source request |
| Enroll / end | `D enroll --start DATE [--end-before DATE] [--source KEY] A` ; `D end-enrollment --id ID --end-before DATE A` | prospective effective schedule, no backdating |
| Run today | `D collect --live` | 0 done/already/no-work; 2 any attention including partial |
| Read | `D status [--from DATE --to DATE] [--source KEY]` ; `D status --brief [--from DATE --to DATE]` | 0 on successful read even with gaps; brief no `--source`, max 30 dates |
| Inspect | `D inspect-capture --capture-id ID` ; `D inspect --interpretation-id ID` | read retained facts and literal digest; no approval |
| Approve / reject | `D approve --interpretation-id ID --digest HEX A [--expected-publication-id ID]` ; `D reject --interpretation-id ID --digest HEX A` | approve only an eligible reviewed hold; use required current-publication CAS for replacement |
| Correct by replay | `D replay --interpretation-id ID A [--expected-publication-id ID]` | offline retained evidence, original times; 2 if review held |
| Stop / resume | `D disable --source KEY A` ; `D enable --source KEY --expected-disable-id ID A` | emergency disable independent of writer; resume only after review |
| Release origin | `D origin-clear --source KEY [--expected-blocked-at UTC_INSTANT] A` | alias `clear-origin`; use observed timestamp, never bypass a denial |
| Eligible retry | `D retry --live --run-id ID` | same-day eligible failed run only; existing policy decides |
| Checkpoint | `npm run backup` | 0 policy-compliant complete or explicitly policy-limited; 2 evidence incident/reconciliation attention; 3 busy; 4 refused; 1 failed |
| Local proof | `npm run restore:rehearse` | 0 actual complete rehearsal; 4 prerequisites unavailable/usage; 1 actual failure |

`plan --from/--to` and `status --brief --from/--to` use an **exclusive end** (`to` is the day after
the last requested date). `--brief` defaults to the last seven closed Moscow dates plus a fixed
trailing 30-date rolling sample and rejects `--source`. `plan --proposed-start` previews
un-enrolled slots only and makes no writes.

### Exit vocabulary

- **Ordinary `daily` commands:** `0` success/genuine no-op/already published or successful read;
  `2` attention/hold/quarantine/failure/stop/operational skip/replay hold; `3` BUSY nonblocking
  writer contention; `4` invalid usage/refusal/profile/config/clock/store identity/stale digest or
  CAS; `1` shared DB/infrastructure/session loss/unexpected.
- **`migrate` differs:** `0` success/none pending; `2` usage/missing `DATABASE_URL`; `3` BUSY;
  `4` known drift/refusal/clock; `6` session/unexpected. The migrate guard requires the explicit
  allowlist `0001_init.sql`, `0002_daily_ledger.sql`, `0003_live_watchlist.sql`; it refuses unknown
  applied filenames, a populated unrecognized public schema, a future schema contract or unknown
  on-disk SQL. It never classifies a ledger automatically.
- **`backup` differs:** `0` database checkpoint complete and all currently permitted evidence
  verified (complete or explicitly policy-limited); `2` completed DB checkpoint with missing/corrupt
  or unresolved authorization evidence, or stale-attempt reconciliation attention; `3` BUSY; `4`
  refused inputs/tools/config/identity/permissions; `1` I/O, dump, DB/session or unexpected failure.
- **`restore:rehearse` differs:** `0` genuine complete rehearsal; `4` missing/incompatible client
  prerequisites or invalid usage (`restore not rehearsed`); `1` actual dump/restore/assertion
  failure. It accepts no URL/target arguments and ignores ambient operator variables.

**Operator reading rule:** after exit `0` inspect whether the scope actually published or was not
due/already handled; after `2` act on the individual source or backup-attention reason; after `3`
check the active writer rather than repeatedly invoking; after `4` correct the named prerequisite or
stale CAS/digest before another action; after `1` or migrate `6` inspect state before any retry
because a prior commit may be indeterminate. Aggregate exit codes are not per-source verdicts.
Never configure blanket launchd `KeepAlive` on failure. A successful read is not a successful
acquisition.

## Scheduling and logs (owner machine)

Use a macOS user `LaunchAgent` only when the owner elects to enable it. The observed host timezone
is `Europe/Moscow`, but launchd follows the **host's** configured timezone; recheck after
travel/timezone changes. 09:00 Moscow is the initial collection preference, not a proven store
refresh time. The worker is authoritative: each scope's Moscow civil-date window is [09:00 local,
next midnight), keyed by local midnight in UTC. A pre-09:00 invocation may legitimately do nothing;
after midnight never fetch for yesterday.

Example plist (not installed by this repository; replace every `/ABSOLUTE` placeholder locally —
launchd does not expand `~` or shell variables in path fields):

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

Keep private wrapper/config/logs outside the repository: directory `0700`, wrapper `0700`, env/log
files `0600`. Precreate log directories and files privately **before** bootstrap (launchd opens
stdout/stderr before the wrapper umask applies). No credentials in `EnvironmentVariables` or
`ProgramArguments`. No `KeepAlive`, `StartInterval` or rapid automatic reruns.

Example private wrapper (not installed by this repository):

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

Use the actual resolved validated Node 24 executable and the installed local `tsx`; verify
`node --import tsx` locally with safe `plan`/`status` before enabling. No `npm install`, compile
fetch or package download on wake. An explicit known `PATH` is needed for an absolute `npm run daily
-- collect --live` wrapper. Private env contains shell assignments only; never trace it. Keep
administrative backup credentials out of the routine collector wrapper if they are separate. Host
privacy controls (for example Documents/removable-media access) can block a background agent even
when an interactive shell succeeds: verify a harmless read-only invocation in the intended launch
context, path access, screen-lock/sleep behaviour and log creation before enrolling.

`RunAtLoad` is launch-agent load/login, not a cold-boot daemon or unconditional wake callback.
Calendar triggers missed during sleep may be coalesced at wake; powered-off, logged-out,
agent-disabled, sleeping and missed runs are not guaranteed service. After wake run `D status
--brief` and `D plan` for today; if still open, invoke `D collect --live` for due work or `D retry
--live --run-id ID` only for an eligible failure. `BUSY` → inspect later; unknown dispatch → inspect
stop before any retry; denial → no bypass. Never retry a held or quarantined publication as ordinary
acquisition.

Validate a prepared plist with `plutil -lint`; only when explicitly ready load with `launchctl
bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/local.gpu-price-ledger.collect.plist"`, inspect
with `launchctl print gui/$(id -u)/local.gpu-price-ledger.collect`, and pause with `launchctl bootout
gui/$(id -u) "$HOME/Library/LaunchAgents/local.gpu-price-ledger.collect.plist"`. `RunAtLoad` can
cause an immediate real collection; do not bootstrap during engineering acceptance.

Inspect logs daily; manually rotate private logs weekly or at a small measured size threshold while
the job is stopped, retaining e.g. four weekly summaries only, with UTC timestamps and exit/scope
outcomes. Keep missing invocation, local launch error, DB unavailable before run, shared DB loss
during run and source refusal as different incident classes. Launch failure may leave only OS/local
logs; coverage reports the calendar absence independently.

## Backup, retention and recovery summary

- Run `npm run backup` at the end of each operating day (including partial/failed days worth
  preserving) or the next equivalent maintenance opportunity, after reviewing results. Record the
  private maintenance line: Moscow date, requested cut, result/exit, actual cut or last successful
  cut, DB archive bytes, newly archived body bytes/distinct hashes, expected exclusions,
  unexpected missing/corrupt counts, new safety stops, duration, independent-medium yes/no and next
  action. A skipped/failed checkpoint is an explicit incident.
- A checkpoint is the selected database snapshot **plus** reviewed config/versions/schedule/policy,
  live evidence binding (dotfile + storeId) and every permitted referenced body with truthful
  availability. Live copy/finalization rechecks current permission deadlines/restrictions before a
  body is retained, and the completed `.partial-*` directory is verified by the same format-1
  verifier before the final ownership check and rename. Same-disk copies help logical recovery
  only; they are not hardware-loss protection. Prefer independent existing private media for DB
  export, evidence and dotfile; do not assume a second disk exists.
- Initial retention ceilings: ordinary raw evidence **30 × 24 h** after original capture/fetch;
  failed-only diagnostic raw bodies **7 × 24 h** (shorter applicable policy wins). An earlier
  `blob.retain_until` is an additional ceiling, never a permission grant. `retain_until` is nullable
  metadata only; there is no automated expiry/pruning engine and no `evidence_expired` DB status.
  Live restore/checkpoint copying re-evaluates reference permission at the operation/finalization
  time and reports currently unpermitted restore bodies separately as withheld; manifest
  per-reference permissions are still not enforced by the runtime replay/read path: do not invoke
  replay for an expired/withdrawn reference merely because identical bytes remain for a newer
  permitted reference; repair that evidence boundary before commissioning if policy requires
  runtime enforcement. Review deadlines at least daily during commissioning and remove/retire copies **before** their
  applicable upper bound, allowing for host sleep/maintenance opportunity; a once-per-day review
  does not grant an extra 24 h. If the machine cannot meet the deadline, shorten the operational
  interval or stop accumulating that class. Full manual procedure, retirement and offline
  verification steps are in [recovery.md](./recovery.md).
- Do not use the word “recoverable” as a synonym for `npm run backup` exit 0. Completed archive,
  verified evidence inventory, actual restore proof and independent disaster protection are four
  different claims. Local restore prerequisite status: see [recovery.md](./recovery.md) and ADR
  0011.

## Neon / persistent-database commissioning checklist (owner sitting)

Check boxes only after observing the actual facts; record dates/references privately. Do not place
secrets in Git or the closing brief.

- [ ] Confirm signup geographical eligibility and access from the actual collection
  machine/network, zero-charge/free plan and payment/card requirements, available project
  region/latency, terms for the use case and future commercial restrictions. No paid plan, cloud
  SDK, secret in Git, public PostgreSQL/admin access or assumption of perpetual free limits.
- [ ] Record PG server version (16+ boundary; use tested compatible client/target combination),
  connection limits including simultaneous lock holder + dump connection, compute hours/credits/
  wake behaviour and scale-to-zero/idle limits, storage and transfer periods/quotas,
  branches/backups/PITR availability and actual retention/restore restrictions. Unknown is unknown,
  not unlimited or backed up. Confirm a dedicated database and session-capable direct host, never a
  transaction pooler for writer/dump.
- [ ] Verify client TLS certificate/hostname validation, trusted root and operator credentials from
  the host. Keep migration/administrative and routine writer/read credentials separated as
  supported; least privileges sufficient for actual operations, `pg_dump` and sequence restoration.
  No credentials in command args, plist, Git or public assets. Verify access restrictions and how to
  rotate/revoke.
- [ ] Test an actual cold connection after natural sleep; record duration, retries and failure mode.
  Confirm session continuity using backend PID and advisory lock ownership on the direct endpoint:
  on private session A call `SELECT pg_backend_pid(), pg_try_advisory_lock(1196444748,5)` (expect
  `true`); in simultaneous session B call `SELECT pg_try_advisory_lock(1196444748,5)` (expect
  `false`); on A after a transaction verify same PID and `SELECT
  pg_advisory_unlock(1196444748,5)` (expect `true`); on B verify acquisition now succeeds and
  unlock, then close both. Do not run with an active collector.
- [ ] Confirm ordinary app command connection budgets, writer lock/clock check, minimal peak
  connections, migration permissions and startup failure exits; close sessions at command end.
  Verify the endpoint permits `pg_export_snapshot` plus `pg_dump` importing that snapshot while the
  writer is connected, and that chosen idle-in-transaction/session timeouts allow the measured
  backup duration. A standard PostgreSQL endpoint may still have plan-specific coordination limits.
  If unavailable, do not silently fall back to mismatched snapshots; keep the operational checkpoint
  gate blocked or explicitly choose an owner-quiesced alternative with no independent mutation
  during its entire cut. No keep-warm traffic or public continuous server.
- [ ] Fresh dedicated DB only: `npm run migrate`, repeat no-op, `D provision A`, `D validate`, `D
  evidence-init A` with an absolute private root, `D validate`, `D storage`. Record ledger/store IDs
  privately. Check permissions, headroom, local disk durability and private backup destination. Do
  not initialize an already bound recovered ledger again.
- [ ] Prove a baseline checkpoint of the chosen project and recovery into a different empty private
  local target using the real command/manifest; verify live binding/ledger and no unexpected
  ownership/extension/version issues. Recheck with populated permitted evidence after collection.
  If provider recovery is to be relied on, separately verify its actual recovery path/retention on
  the chosen plan without overwriting the live DB. Provider recovery does not replace evidence
  backup. Record separately: local populated simulation restore, actual chosen endpoint logical
  export/restore, provider-native recovery if used, and independent evidence availability. One does
  not imply the other three.
- [ ] Measure compressed dump bytes, DB bytes, evidence growth, backup duration, connections,
  measured/estimated billable transfer and observed cold/wake compute against the verified plan.
  Agree on checkpoint interval/recovery point and independent evidence protection before enrollment.
  If daily full logical backup cannot fit, choose explicitly between existing local persistent
  PG16+ operation, a lower-frequency measured logical backup with an owner-accepted larger RPO and
  a verified alternative DB recovery mechanism, or delaying enrollment. Never silently skip daily
  coverage or assume a free plan includes adequate restore.
- [ ] Confirm owner-selected future study dates, both reviewed enrollment boundaries, local host
  availability, reviewer schedule and stop procedure. The current roadmap intends Neon but a
  persistent operator-controlled local PostgreSQL 16+ database is the zero-cost fallback if
  verified access, budget, recovery or terms make Neon unsuitable. It is still an explicit
  operational `DATABASE_URL`, not a disposable embedded fallback. No automatic Neon provisioning or
  live requests in engineering gates.

## Commissioning sequence and study reporting

1. **Pre-enrollment:** complete persistent-environment, backup and identity checks; review still-open
   source semantics and schedule; ensure both scopes are intended for the fixed study, a reviewer is
   available, and the owner explicitly elects to begin. Plan with `D plan --from START --to END
   --proposed-start START` where `END = START + 7` Moscow civil days (exclusive end). Record plan,
   chosen dates, `ledgerId` and reviewed versions privately. Enroll prospectively with `D enroll
   --start START A` (or per source deliberately); verify both enrollment IDs/effective dates and
   confirm 14 intended scope/date cells. Keep study start immutable in a private report; no DB marker
   is added. No historical enrollment to fill old holes.
2. **Do not** set `--end-before` to the seventh date only to define the report window; the report
   boundary is not necessarily the enrollment end. If continuing collection and a later clean
   window is possible, leave the schedule open or choose the actual prospective end. If enrollment
   was accidentally partial, report the deficiency; do not retroactively change study start or the
   denominator.
3. **Regard region evidence is unresolved:** a clean two-source sign-off is impossible while true.
   If a real authorized sample is needed, commission a shadow observation under ordinary
   prospective daily enrollment and its normal budget. Preserve that first result; if it belongs to
   the intended two-scope study it remains in the original seven dates. Do not create a live
   preflight command or clandestine off-budget probe. One scope alone is not the study.
4. **Start day:** run `D validate`, `D storage`, `D status --brief`, inspect `plan` for today. Default
   brief status reports closed dates; inspect an explicit range covering the open date and the
   structured `collect` result. After 09:00 Moscow and before next midnight run `D collect --live`
   once. Save scope results, run/attempt IDs, acquisition/dispatch counts,
   holds/quarantines/stops and DB/evidence problems. Inspect each source's first complete three
   product captures with `D inspect-capture` and its interpretation with `D inspect`. Compare
   retained inert bytes to normalized facts locally; never execute page scripts or republish full
   pages. Inspect all three boards per source before approving a first baseline.
5. **First-day decision table:**

| Observation | Required action |
|---|---|
| Eligible complete held baseline, all three reviewed and valid | inspect literal `reviewDigest`; approve original interpretation with actor/reason and CAS if required; verify publication/coverage and exact-board comparison at original verification time; do not recollect |
| Missing/wrong region, identity, semantics, price/condition evidence, incomplete required set | retain quarantine or reject unsafe hold; disable affected source for investigation if unresolved; diagnose retained bytes offline; no partial publication, manual hard-gate waiver or retry around it |
| Regard `REGION_EVIDENCE_UNVERIFIED` | preserve hard quarantine and block publication; review a new rule/build/pins and offline regression before any supported correction/re-enablement; no invented live approval or arbitrary historical contract replay |
| Genuine 403/429/challenge/denial or objection | preserve origin safety stop, disable affected source when appropriate, no bypass/proxy/hammering/automatic clear; review authorization and observed block before explicit release |
| DB cold/unreachable before invocation | no shop request or made-up run; log safe infrastructure failure; check DB/clock/host and try normal same-day invocation only while open |
| Evidence store missing/unbound/unwritable/too little headroom | refuse before capture; restore bound root/permissions/space, check identity/storage; do not run `evidence-init` against a replacement for a bound store |
| Reviewer unavailable | leave held, never auto-approve; record actual later decision and late outcome; a valid later decision does not make an on-time publication |
| Digest/CAS stale or publication changed while reviewing | rerun `inspect`/`status`, compare actual current publication and original retained evidence, review anew; never substitute another digest or blindly repeat approve |
| Legitimate ≥30% drift hold under implemented rule | inspect relevant prior accepted comparison and retained new capture; verify regular price/terms/identity and flagged anomalies; approve only a genuinely valid candidate, otherwise reject and diagnose offline |
| Source failure eligible for same-day retry | investigate failed run, check quotas/origin and window; `D retry --live --run-id ID` only if permitted; no fetch for yesterday |
| Session loss or unmatched reservation | inspect status/attempts; reconcile under ordinary writer or checkpoint; preserve unknown-dispatch stop and dispatch budget, no blind repeat |
| One source succeeds, other blocked | retain successful independent publication, overall attention and missing cell for the other; address only affected origin |

6. **After reviewed changes:** preserve original audit facts, version/pin constraints, expected
   publication CAS, original verification dates and prior failures. Use only supported replay/
   correction mechanisms. `daily validate` compares historical enrollment and live manifest pins; a
   new Regard selector/build/pin cannot be assumed deployable over existing enrollment merely by
   editing watchlist JSON, ending/re-enrolling or bumping a version. If the pinned contract cannot
   admit the change, return for a narrowly reviewed compatibility/transition implementation. Never
   mutate old pins, rewrite historical evidence or create a replacement ledger to erase a bad week.
7. **Separate controls:** confirm source-disable, origin-stop and technical quarantine separately;
   `enable` does not erase an origin stop. Close the day with a checkpoint and private
   reviewer/operations record.
8. **Seven dates and clean window:** for each subsequent scheduled date inspect at least one rotating
   board per source and every flagged anomaly (including all boards implicated by a hold; suggested
   rotation D1–D6: board 1,2,3,1,2,3 per store; first complete baseline inspects all three). Never
   erase missed samples; a later visit is a separately dated check and does not substitute for a
   missing observation. At close of the seventh date, after its Moscow midnight, report the
   original fixed `[studyStart, studyStart+7)` whether or not successful using the existing
   operator read model, not an arbitrary latest seven rows. A later positive sign-off requires
   seven consecutive closed Moscow dates with both intended schedules, 14/14 genuine complete
   in-window live acquisitions and 14/14 valid on-time publications (`A = B = C = N = 14`),
   traceable permitted evidence, every required sample/anomaly inspected, no outstanding discrepancy
   or review, no stale/quarantined winner, offline failure matrix passed and actual restore proof
   passed. Missing enrollment, disabled/held/late cells, fixtures or simulation cannot qualify.
   Correction/replay cannot change collector performance or original verification times. Keep the
   original seven-date report even on failure; evaluate a later clean window separately.
   Private report header/rows (blank values, no fabricated observations): `Study [____,____) MSK |
   ledger ____ | review cutoff UTC ____ | intended 14 | enrolled N ____ | A ____ | B ____ | C ____`;
   rows `Date | Scope | Expected/enrolled | Invocation/attempt IDs | Reserved/outcomes/unknown |
   Complete at | First valid publication at | On-time/late/none | Cell issue | Capture/sample IDs |
   Discrepancy/resolution`; recovery line `Recovery cut ____ | independent copy ____ | DB archive
   bytes ____ | verified distinct hashes ____ | missing/corrupt ____ | expired/excluded ____ |
   restore gate ____ | elapsed ____`; footer `Initial study verdict ____ | later clean window ____ |
   rolling 30 closed dates/targetState ____ | unresolved blockers ____ | next owner action ____`.
   Freeze the original report at its cutoff; later resolution is an appended new as-of record, never
   an overwrite.
9. **Rolling 30 closed dates:** report separately using ADR 0010 numerator/denominator and
   `targetState` (initial target at least 95% on-time due slots, exact `100*B >= 95*N`; example only:
   N=60, B=57 is exactly 95%, not a seven-date clean window). Do not hardcode N=60 for partially
   enrolled periods or infer a pass from a rounded percentage. A full rolling-30 measurement is a
   later operating target, not a prerequisite to wait 30 days before evaluating a seven-date
   reliability window.
10. **Storage/transfer observations:** `D storage` reports metadata only. Record
    `database.measuredBytes/measurementAvailable`, `captures.*`, `physical.*` and `growthByDate`
    before/after several runs. A null/unavailable DB size is unknown, not zero. Verify bytes by
    manifest/hash and replay separately. Local preflight reserve = `64 MiB + (outstanding pages + 1)
    × maxResponseBytes`; do not override `STORAGE_HEADROOM`. Measure successful six-product-page day
    raw bytes separately from new unique stored hashes/bytes, failed/retry diagnostics and
    manifest/backup overhead; count retries separately. Historical capture-spike examples 840,710 B
    and 626,017 B yield only an illustration `3 × (840,710 + 626,017) = 4,400,181 B` (~4.20 MiB) per
    six-page day and ~132 MB (~126 MiB) for 30 days before deduplication/copies; they are not
    observed current decoded sizes or guarantees. Distinguish transfer encoding from stored decoded
    `.bin` bytes and compressed dump size. Backup volume: seven full body copies of a 30-day ~126
    MiB working set could approach ~882 MiB (~0.86 GiB) before expiration/dedup overhead; that is an
    illustrative bound, not a measured cost. Do not add a cross-archive hardlink/cleanup scheme just
    to make the estimate smaller.
11. **Pages handoff (Step 6, out of scope here):** Step 6 owns a trusted one-way static export
    using the ADR 0010 sanitized public contract, from validated live ledger only (approved/accepted
    authoritative shopping/history DTOs, eligible source/terms and attribution/destination). No
    fixture/simulation/operator fields, credentials, DB connection, protected raw evidence,
    diagnostics, private IDs/notes or browser-to-Neon access. Static copy must label historical/as-of
    and generation/verification timestamps absolutely, remain safe without JavaScript and treat
    freshness as historical after expiry; a browser cannot prove a trustworthy clock or observe
    later withdrawal. Withdrawal requires explicit asset removal/redeployment and cache handling.
    No deployment or portfolio edit is part of Step 5. Follow repository instructions for the
    portfolio project module only in a later Step 6.

## Open owner inputs (not fabricated in this repository)

Permission/availability for suitable PostgreSQL 18 `pg_dump`/`pg_restore` clients (currently absent
locally; restore subgate OPEN while `restore:rehearse` reports `restore not rehearsed`); chosen
persistent direct-session database and verified zero-cost plan/region/access/TLS/quotas/recovery
terms; private evidence root and backup destination (and whether a second existing medium is
available); acceptable recovery point if daily dumps do not fit; scheduling host/login/runtime
readiness; prospective study start and reviewer availability; any stricter source-specific
retention permissions. Never put passwords in the repository or closing brief.
