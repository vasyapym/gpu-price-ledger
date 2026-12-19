# Logical backup and recovery runbook

This document is the detailed operator procedure for the PostgreSQL logical checkpoint produced by
`npm run backup` and the explicit disposable proof `npm run restore:rehearse`. See
[operations.md](./operations.md) for the daily command card, scheduling, retention summary and
commissioning checklist. See
[decisions/0011-step5-recovery-and-commissioning.md](./decisions/0011-step5-recovery-and-commissioning.md)
for the implementation and actual observed gate record.

**Current local tool status:** at the implementation gate on this machine `pg_dump`, `pg_restore`
and `psql` were not installed (only the embedded PostgreSQL 18.7 server is present). The explicit
rehearsal therefore reports exactly **`restore not rehearsed`**, code `PG_CLIENTS_UNAVAILABLE`,
exit `4`, and the restore subgate remains **OPEN**. Supply executable compatible PostgreSQL 18
`pg_dump` and `pg_restore` on `PATH` or in an absolute `GPU_LEDGER_PG_BIN` directory and rerun
`npm run restore:rehearse`; do not treat a manifest test, migration, file copy or version probe as a
successful restore. No system package installation, Homebrew, Docker, unsigned binary or security
override is performed by this repository.

## What a checkpoint contains

`npm run backup` takes a direct-session writer lock `(1196444748, 5)`, validates the live ledger
identity/profile/config/enrollment/manifest pins and evidence binding, reconciles stale attempts
with the existing recovery service, then exports one PostgreSQL `REPEATABLE READ` read-only
snapshot shared with `pg_dump --snapshot`. The independent emergency disable path is not blocked by
this lock or snapshot; a disable committed after the snapshot cut is intentionally absent from both
the dump and manifest. The resulting private checkpoint directory contains:

- `ledger.dump` — full custom-format archive of the dedicated database
  (`pg_dump --format=custom --no-owner --no-privileges --no-password --lock-wait-timeout=10s
  --snapshot=... --file=...`); no `--clean`, `--create`, filters or parallel flags;
- `manifest.json` — format 1 private manifest: checkpoint/profile/ledger identity, timestamps,
  database cut and evaluation clock, server/`pg_dump`/Node/app versions (commit when available),
  sorted `schema_migrations`, archive byte count and SHA-256, reviewed config file hashes and
  digests/pins, policy/schedule projection, row counts at the cut, reconciliation summary, full
  per-reference evidence inventory and explicit completeness flags;
- `reviewed/watchlist-v1.json` and `reviewed/catalog/watchlist-v1.json` — exact reviewed bytes from
  the configuration validated by this invocation;
- `evidence/.ledger-evidence.json` for live ledgers — exact private evidence identity binding;
- `evidence/HASH.bin` — one private copy for each distinct hash that has at least one currently
  permitted reference.

Checkpoint directories are built under a hidden `.partial-*` name in `GPU_LEDGER_BACKUP_DIR` with
directory modes `0700` and file modes `0600` (umask `077`). Copied bodies use a complete-write
primitive that advances through short writes and rejects zero progress; destination open/write/
sync/close failures are checkpoint I/O failures, not source-evidence defects. Before the final
ownership check and rename, `verifyCheckpoint` validates the completed staged directory (and format
1 requires the evidence section, unique hashes, supported statuses, consistent per-entry fields,
recomputable counts/summary and regular non-symlink archive/config/body/dotfile files). Only then
is it renamed to the final UTC-timestamp name. A failed invocation
removes only its own unfinished partial directory; it never overwrites or deletes a previous good
checkpoint. `GPU_LEDGER_BACKUP_DIR` must already exist, be an absolute owner-only private
directory outside the repository and be distinct from (not inside/containing) the evidence root.
The source evidence root is verified private and outside the whole repository.

### Retention and permission semantics

- A permitted reference is copied once per physical hash. Permission comes from the reviewed
  source policy matching the pinned run policy; unknown/withered policy is not a grant. Inventory
  retains the full per-reference historical record; live checkpoint copy and finalization recheck
  current deadlines, earlier `retain_until` and current policy rows at the operation clock, dropping
  a body that is no longer permitted and recording it truthfully as expired/excluded. Simulation
  retains its explicit scenario clock.
- Initial ceilings: ordinary retained evidence **30 × 24 h** after original capture/fetch;
  failed-only diagnostic raw bodies (no interpretation ever produced for a failed run) **7 × 24 h**.
  An earlier `blob.retain_until` is an additional ceiling, never an extension or grant.
- A hash shared by an expired old reference and a still-permitted fresh reference is physically
  `backed_up` once; the old reference remains `expired` and must not be replayed as if fresh. A
  still-authorized newer reference is not banned because an older reference expired.
- Dispatch fingerprints that never retained bytes are recorded as diagnostic exclusions, not
  missing required bodies. Missing/corrupt permitted bodies or unresolved authorization are
  evidence incidents (exit `2`); deliberate expiry/exclusion produces an explicit
  `policy_limited` checkpoint (exit `0`) when all currently permitted requirements are met.
- Live restore gates body copying on reference permission at restoration time (simulation uses the
  checkpoint's explicit scenario evaluation time): currently unpermitted bodies are reported as
  withheld, distinctly from recorded missing/corrupt entries, and are not written to the new root.
- `retain_until` is nullable metadata only. There is **no** automated expiry/pruning command, no
  `evidence_expired` DB state and no replay waiver.
- The private manifest and SHA-256 checks detect accidental loss/mismatch; a digest stored beside
  its own data is not authentication against a malicious party who can replace both. A PostgreSQL
  custom archive is not encryption: use private storage or an existing protected/encrypted volume.

## Explicit disposable restore rehearsal

`npm run restore:rehearse` accepts **no** URL/target flags and ignores ambient `DATABASE_URL`,
`GPU_LEDGER_EVIDENCE_DIR` and `GPU_LEDGER_BACKUP_DIR`. It creates its own private temporary
directory, fresh disjoint loopback source/target embedded PostgreSQL 18.7 clusters and evidence
roots, and uses real client binaries from `GPU_LEDGER_PG_BIN` (absolute directory when set) or the
inherited search `PATH`. A configured but invalid `GPU_LEDGER_PG_BIN` is a refusal, never a
fallback. It requires `pg_dump` and `pg_restore` major 18 (same major; patch difference allowed),
and checks each `--version` result and actual execution errors. `psql` is useful for manual checks
but is not required by this Node rehearsal. Operational backup preflights `pg_dump` and rejects a
`pg_dump` older than the server; prefer a client pair matching the operational server major. A newer
`pg_dump` archive is not thereby guaranteed to restore into an older server major — use a compatible
same/newer target and prove that combination. No PostgreSQL server installation is required.

Preflight failures produce a safe JSON record such as:

```json
{"status":"blocked","code":"PG_CLIENTS_UNAVAILABLE","result":"restore not rehearsed","requiredMajor":18,"unavailable":[{"name":"pg_dump","reason":"missing","errorCode":"ENOENT"},{"name":"pg_restore","reason":"missing","errorCode":"ENOENT"}],"observed":{"dumpMajor":null,"restoreMajor":null},"command":"npm run restore:rehearse"}
```

Exit `4` means blocked prerequisites or invalid usage. If a dump/restore/assertion actually starts
and fails, the command reports `failed` with a safe stage/code and exits `1`; it never converts a
failed proof into success. Exit `0` is returned only after:

1. A populated four-date simulation scenario built through the existing simulation services
   (`D0` valid baselines + approved original and changed-price correction, `D1` good scope plus
   isolated quarantined scope with retained bodies, `D2` genuine no-attempt gap, `D3` fresh valid
   publications, fixed evaluation time `2031-03-06T05:30:00Z`; eight closed cells, five published
   cells, two gaps, one quarantined cell).
2. A genuine `pg_dump` custom archive with verified SHA-256/size and all currently permitted bodies
   copied/verified; original source evidence root removed; source cluster closed.
3. A different fresh empty embedded target restored with genuine `pg_restore --no-owner
   --no-privileges --exit-on-error --single-transaction --no-password --dbname=<plain name>`; target
   emptiness is verified before restore (no drop/clean/truncate/repair).
4. Restored semantic equality before append: migrations/schema/identity, every public base table
   row count and views, working integrity joins, full historical publication/correction chain with
   original verification times and decision links, current two-source shopping projections at the
   fixed evaluation time and at least one exact-board and historical slot projection, operator
   coverage DTO/calendar counts, evidence reference closure with independent body hash/size checks,
   and actual identity-sequence membership/state safety; `migrateToLatest` on the restored target
   reports `[]` without changing state.
5. Negative and positive replay proof using only the restored evidence root with the archive
   evidence subdirectory temporarily hidden: missing required body is refused (`EVIDENCE_MISSING`),
   same-length corrupt body is refused (`EVIDENCE_CORRUPT`), neither changes publication/current
   market/dispatch counts; restoring valid bytes then allows a genuine offline replay with original
   run/verification times and no new acquisition/dispatch, and database checks confirm the replay
   links the expected D3 capture IDs, supersedes the predecessor publication and is the sole active
   publication for that slot with the returned interpretation. Ordinary D4 collection must return
   exactly one result per expected source, publish one active D4 publication per expected source,
   append a new slot/publication and genuinely new physical body file, preserve history, and on a
   same-slot rerun return both expected sources as `already_published` with zero acquisition calls
   and no change in the complete append-count object. A final frozen-time comparison also requires
   stable historical closed-slot accounting per source/local date, not only aggregate counts.
6. A separate live-profile binding leg: genuinely provisioned live ledger with
   `provisionReviewedLedger` + `initializeLiveEvidenceRoot`, real `scripts/backup.ts` child through
   an isolated embedded URL/private roots (empty ledger, zero body references), logical restore to
   a fresh target, dotfile restored into a different private root, matching `ledgerId`/`storeId`/
   `evidence_init` decision via `verifyLiveEvidenceRoot`, and refusal of a wrong root/dotfile. This
   proves the binding round trip only — it contains no live store bytes.

The terminal rehearsal result is emitted only after disposable targets and the temporary directory
have been cleaned up; any sanitized cleanup warning is reported separately from the semantic result.
The rehearsal is **not** a Neon recovery test, does not require or reveal operator credentials, and
does not prove live adapter semantics or independent disaster protection.

## Manual recovery procedure (actual loss / new target)

1. **Stop and preserve.** Pause the owner-machine launch agent and all manual writers. Preserve the
   damaged original DB/root and surviving operator logs. Identify the last trusted usable checkpoint,
   its cut time, versions, lost interval/RPO, evidence limitations and permitted retention. A newer
   database-complete/evidence-partial checkpoint may preserve more safety/publication facts than an
   older fully archived checkpoint; inspect both rather than blindly rolling back to the oldest
   body-complete copy. Do not mix files from distinct ledgers/stores.
2. **Select a new empty target.** Choose a new empty dedicated compatible local PostgreSQL database
   and a new private evidence root. Never overwrite the operator database or its evidence root. For a
   persistent local workstation with normal clients, an authorized operator may create a fresh
   empty DB from `template0`, for example:

   ```sh
   createdb --no-password --template=template0 gpu_ledger_recovery
   ```

   Choose a fresh unique name if it exists and stop on any failure. `createdb` is optional if a
   separately provisioned empty target already exists; do not include `DROP DATABASE`, and do not
   assume a provider permits database creation. Restrict local recovery to loopback.
3. **Prepare private target variables.** In a private shell/service environment set `PGHOST`,
   `PGPORT`, `PGDATABASE` (a plain identifier such as `gpu_ledger_recovery`), `PGUSER`,
   `PGPASSFILE`, `PGSSLMODE=verify-full` and `PGSSLROOTCERT` as appropriate for the distinct target
   (loopback disposable targets may use `PGSSLMODE=disable`). Keep secrets out of arguments/history.
   Ensure no source override/pooler URL is present. Compare source and target identity
   (host/port/database and actual server session), confirm deliberately distinct; never proceed on
   uncertainty. Set `CHECKPOINT` to the private checkpoint directory and `RECOVERY_EVIDENCE` to a
   new, empty absolute private directory, never the source `GPU_LEDGER_EVIDENCE_DIR`. With trusted
   client binaries set `GPU_LEDGER_PG_BIN` privately or use the authenticated client path.
4. **Inspect before writing.** With `CHECKPOINT` and target variables set:

   ```sh
   "$GPU_LEDGER_PG_BIN/psql" -X -w -v ON_ERROR_STOP=1 -c "select current_database(), current_user, inet_server_addr(), inet_server_port(), current_setting('server_version');"
   "$GPU_LEDGER_PG_BIN/psql" -X -w -v ON_ERROR_STOP=1 -c "select n.nspname,c.relname,c.relkind from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname not like 'pg_%' and n.nspname <> 'information_schema' order by 1,2;"
   "$GPU_LEDGER_PG_BIN/pg_restore" --list "$CHECKPOINT/ledger.dump"
   shasum -a 256 "$CHECKPOINT/ledger.dump"
   ```

   The blank target should have no application objects; investigate anything unexpected instead of
   cleaning it. Confirm private directory permissions (`0700` directories, `0600` files). Compare
   archive hash and byte count to `manifest.json.databaseArchive`.
5. **Restore only to the preverified fresh database.** `PGDATABASE` must be an explicit plain
   identifier, never a URI, service name or conninfo expression; `pg_restore --dbname` can accept
   connection strings, so do not forward arbitrary connection text into that argument. All
   credentials stay in private configuration:

   ```sh
   "$GPU_LEDGER_PG_BIN/pg_restore" --no-owner --no-privileges --exit-on-error --single-transaction --no-password --dbname="$PGDATABASE" "$CHECKPOINT/ledger.dump"
   ```

   No `--clean`, `--create` or drop. Failure means investigate on a new empty recovery target; do
   not retry over the partially examined original or operator DB. Verify expected migration rows,
   restored ledger identity/profile, publication history and sequence safety (same queries and
   predicates as the rehearsal). Never run a migration runner to “repair” an unverified restore.
6. **Restore evidence as independent copies.** Restore the checkpoint's actual
   `.ledger-evidence.json` (live) and only still-permitted `.bin` membership into the new empty
   `RECOVERY_EVIDENCE` with `umask 077`, `0700` directory and `0600` files. Do not run
   `evidence-init` on a restored ledger. For a wholly unexpired authorized set create the new
   destination with `mkdir -m 700 "$RECOVERY_EVIDENCE"` and proceed only on success; copy the
   checkpoint's `evidence/` including its dotfile on a private filesystem. For expired/mixed sets
   copy only individually approved hashes; never use a blind `*.bin`-only copy, and do not restore
   an earlier file for a newer reference because a path looks similar. Reference hash and
   authorization must match. Preserve original metadata/decision identity and record unavailable
   references. Verify restored membership, SHA-256 and size, not merely filenames.
7. **Verify the chosen checkpoint offline.** The shipped manifest is format 1; this small copyable
   check reuses the same pure archive/reviewed-config/dotfile/body verification function as the
   rehearsal. It reads only the expressly chosen checkpoint and does not execute SQL or restore
   anything:

   ```sh
   CHECKPOINT='/ABSOLUTE/PRIVATE/CHECKPOINT'
   node --import tsx --input-type=module -e "import { verifyCheckpoint } from './scripts/lib/logical-backup.ts'; const r = await verifyCheckpoint(process.argv[1]); console.log(JSON.stringify({ ok: true, checkpointId: r.manifest.checkpointId, profile: r.manifest.profile, ledgerId: r.manifest.ledgerId, dumpBytes: r.dumpBytes, verifiedBodyCount: r.verifiedBodyCount, verifiedBodyBytes: r.verifiedBodyBytes }));" "$CHECKPOINT"
   ```

   The verifier requires the format-1 evidence section, unique hashes, supported statuses,
   consistent counts/summary and regular non-symlink archive/config/body/dotfile files; a symlink to
   a surviving original does not verify as an independent copy. For an explicit size/hash comparison
   of the chosen restored evidence directory, also use the manifest's `evidence.entries` (each
   `backed_up` entry must have a matching `${sha256}.bin` with the recorded `sizeBytes`,
   `verifiedSha256` and SHA-256 digest) and check
   `.ledger-evidence.json` against `manifest.liveIdentity.{sha256,bytes,storeId}` for live. Do not
   invent a second configuration language or trust `D storage` (metadata only) as byte verification.
8. **Configure the application for the recovered pair.** Configure the application privately for
   the distinct recovered database (`DATABASE_URL`) and evidence root
   (`GPU_LEDGER_EVIDENCE_DIR`), matching the checkpoint's reviewed code/config/versions before any
   upgrade. Run:

   ```sh
   npm run daily -- validate
   npm run daily -- storage
   npm run daily -- status --brief
   ```

   Inspect representative current/historical captures, correction and coverage. Verify recorded
   ledger/store identity against the dotfile and `evidence_init` decision, migration list, table
   counts and identity sequence safety against the checkpoint. `storage` is metadata only. Verify
   replay on a disposable copy with the original unavailable, not a gratuitous production
   correction. Do not interpret incomplete/expired evidence as full recovery.
9. **Separate historical correctness from real-time freshness.** A price fresh at the cut can
   correctly be stale by recovery time. Compare historical publications/amounts/verification
   timestamps at their original times, then evaluate current market at real current UTC. Never set a
   live evaluation clock back to make recovery appear successful. If a study interval contains lost
   events, record those cells as unavailable/unknown according to surviving evidence, not as proved
   successes.
10. **Record measured RPO/RTO and reconcile the cut gap.** Record observed RPO = incident time minus
    latest usable cut and observed recovery duration (RTO measurement) from the actual exercise.
    Distinguish a chosen target from a measured result. Review all surviving source stops, policy
    changes, reviews, dispatch reservations, unknown outcomes and operator logs **after** the cut: a
    restored DB cannot know about a lost post-cut denial or spent request budget. Standard
    stale-attempt reconciliation is not proof those lost rows never existed. If post-cut dispatch
    history cannot be reconstructed, do not send a replacement request for the affected current
    slot; let it remain a documented gap. Respect known `Retry-After`/cooldown and unresolved
    policy/denial even across midnight. If permission, enable state or origin safety is uncertain,
    keep the source stopped (use the ordinary explicit disable command where appropriate) pending
    reviewed resolution. Record any conservative new operator decision with real time and reason;
    never insert fabricated historical attempts or origin outcomes.
11. **Switch deliberately.** Only after the owner reviews the result, switch the one writer and
    trusted read target deliberately; keep the old writer disabled and never point two collectors
    at different branches of the same history. The advisory lock is database-local and cannot
    protect two separately restored databases. Check the recovery DB and evidence root are paired
    with the intended host configuration before the first launch. Preserve evidence of gaps and
    emergency source stops. A failed DB and absent independent body copy may mean unrecoverable
    evidence; classify it explicitly and never replace it with current pages or new verification
    times.

## Manual retention, rotation and removal

No automated prune/expiry exists. At least daily during commissioning, review each permitted
deadline across the working store and **every** backup/quarantine copy:

- Recompute authorization from live references and historical manifest records; never delete shared
  working bytes while a permitted reference needs them. A newer copy does not reset an earlier
  capture's deadline. Expected expiration is not an infrastructure fault; an absent still-authorized
  body is an incident.
- Remove or retire copies **before** the applicable upper bound, allowing for the next planned
  maintenance opportunity and host sleep; once-per-day review does not add an extra 24 hours. If an
  intermittent machine cannot meet the deadline, shorten the operational retention interval or stop
  accumulating that class. An in-flight grace period cannot override a hard policy ceiling.
- Coordinate maintenance with stopped writers/backup activity or a held direct advisory writer
  session. Check no running attempt; investigate unreferenced and temporary files before removal.
  Do not delete the identity dotfile, normalized history, evidence links or hashes to make health
  look green.
- Lean archive rotation: retire a whole old checkpoint when its earliest applicable raw deadline is
  reached and a newer verified checkpoint covers the necessary recovery point, **or** remove only the
  expired raw membership while preserving the database dump and original manifest. Record subsequent
  removals in private maintenance notes keyed by checkpoint/hash/deadline. Preserve the original
  manifest inventory as evidence of what was actually backed up; do not edit it to imply a missing
  file was never archived. Recovery distinguishes recorded expiry from unexplained disappearance.
  If the only independent DB copy would otherwise be lost, preserve its DB/config/manifest separately
  from expired raw bytes.
- After expiry original facts/verification/history may remain, but replay, reinspection or full
  evidence recovery may no longer be possible. A missing body without an authorized expiration
  record is an incident. Never silently rehydrate from a store or treat a newer capture as the old
  evidence. If manual policy cannot be honoured, pause accumulation and make that a blocker rather
  than an indefinite-retention exception.

## Backup operating record (private maintenance log)

One line per expected backup opportunity: Moscow date, requested cut, result/exit code, actual cut
or last successful cut, DB archive bytes, newly archived body bytes/distinct hashes, expected
exclusions, unexpected missing/corrupt counts, new safety stops, duration, independent medium
available yes/no, next action. A missed operating day with no process invocation must still appear
in the calendar study even if no local backup command ran. Do not add an automatic post-collect
wrapper that loses the collector's nonzero exit or advances review state.

Rehearse restore before relying on the first operating ledger, after a material schema/backup change
and periodically (initially monthly while active and affordable); record last successful
cut/restored version, elapsed time, lost interval and body availability. Test on a distinct fresh
local target; the rehearsal's fixture bytes and duration are not live capacity measurements.
