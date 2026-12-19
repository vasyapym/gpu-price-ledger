# Logical backup and recovery runbook

Authoritative PostgreSQL logical-checkpoint (`npm run backup`) and disposable-proof (`npm run restore:rehearse`) procedure. Prerequisites/command card/scheduling/setup: [operations](operations.md). Dated situation: [STATE](STATE.md). Historic implementation gate: [ADR 0011](decisions/0011-step5-recovery-and-commissioning.md).

Genuine restore proof = exit `0` from `npm run restore:rehearse` only after actual major-18 `pg_dump`/`pg_restore` and populated semantic/evidence/negative-replay/new-slot/live-binding checks below; manifest check, migration, file copy, component/fixture test or version probe is not proof. Needs executable `pg_dump`/`pg_restore` major 18 (same major, patch difference allowed) on inherited `PATH` or absolute `GPU_LEDGER_PG_BIN`; invalid configured directory refused, never fallback; no PostgreSQL server install needed. Missing/incompatible clients = exactly `restore not rehearsed`, code `PG_CLIENTS_UNAVAILABLE`, exit `4`, restore subgate **OPEN**; actual failure exit `1`. No system package installation, Homebrew, Docker, unsigned binary or security override. Latest observation: [STATE](STATE.md).

## Task index

- **Make checkpoint:** [What a checkpoint contains](#what-a-checkpoint-contains), [Retention and permission semantics](#retention-and-permission-semantics); timing/handoff: [operations](operations.md#backup-handoff-to-recovery).
- **Prove recovery works:** [Explicit disposable restore rehearsal](#explicit-disposable-restore-rehearsal) — isolated loopback clusters; never restores real operator checkpoint/live target.
- **Actual loss/new target:** [Manual recovery procedure](#manual-recovery-procedure-actual-loss-or-new-target) — stop/preserve first, restore only to new empty target, switch deliberately after review; not casual on live target.
- **Retire data:** [Manual retention, rotation and removal](#manual-retention-rotation-and-removal).
- **Private record:** [Backup operating record](#backup-operating-record-private-maintenance-log).

## What a checkpoint contains

`npm run backup` takes direct-session writer lock `(1196444748, 5)`, validates live ledger identity/profile/config/enrollment/manifest pins + evidence binding, reconciles stale attempts via existing recovery service, exports one PostgreSQL `REPEATABLE READ` read-only snapshot shared with `pg_dump --snapshot`. Emergency disable not blocked; disable committed after snapshot cut intentionally absent from dump+manifest. Private checkpoint directory:

- `ledger.dump` — full custom archive of dedicated DB (`pg_dump --format=custom --no-owner --no-privileges --no-password --lock-wait-timeout=10s --snapshot=... --file=...`); no `--clean`/`--create`/filters/parallel flags.
- `manifest.json` — format 1 private manifest: checkpoint/profile/ledger identity, timestamps, DB cut + evaluation clock, server/`pg_dump`/Node/app versions (commit when available), sorted `schema_migrations`, archive bytes/SHA-256, reviewed config hashes + digests/pins, policy/schedule projection, row counts at cut, reconciliation summary, full per-reference evidence inventory, explicit completeness flags.
- `reviewed/watchlist-v1.json`, `reviewed/catalog/watchlist-v1.json` — exact reviewed bytes from validated invocation.
- `evidence/.ledger-evidence.json` for live ledgers — exact private evidence identity binding.
- `evidence/HASH.bin` — one private copy per distinct hash with at least one currently permitted reference.

Built under hidden `.partial-*` in `GPU_LEDGER_BACKUP_DIR`, directory `0700`, files `0600` (umask `077`). Copied bodies use complete-write primitive advancing short writes, rejecting zero progress; destination open/write/sync/close failures = checkpoint I/O failures, not source-evidence defects. Before final ownership check/rename, `verifyCheckpoint` validates completed staged dir (format 1: evidence section, unique hashes, supported statuses, consistent per-entry fields, recomputable counts/summary, regular non-symlink archive/config/body/dotfile files); only then rename to final UTC-timestamp name. Failed invocation removes only own unfinished partial; never overwrites/deletes prior good checkpoint. `GPU_LEDGER_BACKUP_DIR` must pre-exist, absolute owner-only private outside repo, distinct from (not inside/containing) evidence root; source evidence root verified private outside whole repo.

### Retention and permission semantics

- Permitted reference copied once per physical hash. Permission from reviewed source policy matching pinned run policy; unknown/withered policy is not grant. Inventory retains full per-reference history; live checkpoint copy/finalization recheck current deadlines, earlier `retain_until`, policy rows at operation clock; drop no-longer-permitted body truthfully as expired/excluded. Simulation retains scenario clock.
- Initial ceilings: ordinary retained evidence **30 × 24 h** after original capture/fetch; failed-only diagnostic raw bodies (no interpretation for failed run) **7 × 24 h**. Shorter applicable policy wins; earlier `blob.retain_until` is additional ceiling, never extension/grant.
- Hash shared by expired old reference and still-permitted fresh reference physically `backed_up` once; old stays `expired`, never replayed as fresh. Still-authorized newer reference not banned because older expired.
- Dispatch fingerprints never retaining bytes are diagnostic exclusions, not missing required bodies. Missing/corrupt permitted bodies or unresolved authorization = evidence incidents (exit `2`); deliberate expiry/exclusion = explicit `policy_limited` checkpoint (exit `0`) when all permitted requirements met.
- Live restore gates body copying on permission at restoration time (simulation uses scenario clock): unpermitted bodies reported withheld, distinct from missing/corrupt, not written to new root.
- `retain_until` nullable metadata only. No automated expiry/pruning command, no `evidence_expired` DB state, no replay waiver.
- Manifest/SHA-256 detect accidental loss/mismatch; digest beside own data is not authentication against malicious replacement. PostgreSQL custom archive is not encryption: use private storage or existing protected/encrypted volume.

## Explicit disposable restore rehearsal

`npm run restore:rehearse` accepts **no** flags, ignores ambient `DATABASE_URL`/`GPU_LEDGER_EVIDENCE_DIR`/`GPU_LEDGER_BACKUP_DIR`, creates own private temp dir, fresh disjoint loopback source/target embedded PostgreSQL 18.7 clusters + evidence roots, uses clients selected above, checks each `--version` result and actual execution errors. `psql` useful for manual checks, not needed by Node rehearsal. Operational backup preflights `pg_dump` and rejects older than server; prefer pair matching server major. Newer `pg_dump` archive not guaranteed to restore into older server major — use compatible same/newer target and prove combination.

Preflight failures emit safe blocked JSON (`status: blocked`, `code: PG_CLIENTS_UNAVAILABLE`, `result: restore not rehearsed`, `requiredMajor: 18`, unavailable/observed details). Exit `4` = blocked prerequisites/invalid usage; if dump/restore/assertion starts and fails, reports `failed` with safe stage/code, exits `1`, never converts failure to success. Exit `0` only after:

1. Populated four-date simulation scenario via existing simulation services (`D0` valid baselines + approved original/changed-price correction, `D1` good scope + isolated quarantined scope with retained bodies, `D2` genuine no-attempt gap, `D3` fresh valid publications, fixed evaluation `2031-03-06T05:30:00Z`; eight closed cells, five published cells, two gaps, one quarantined cell).
2. Genuine `pg_dump` custom archive with verified SHA-256/size and all currently permitted bodies copied/verified; original source evidence root removed; source cluster closed.
3. Different fresh empty embedded target restored with genuine `pg_restore --no-owner --no-privileges --exit-on-error --single-transaction --no-password --dbname=<plain name>`; target emptiness verified before restore (no drop/clean/truncate/repair).
4. Restored semantic equality before append: migrations/schema/identity, every public base table row count/views, working integrity joins, full historical publication/correction chain with original verification times + decision links, current two-source shopping projections at fixed evaluation time and ≥1 exact-board and historical slot projection, operator coverage DTO/calendar counts, evidence reference closure with independent body hash/size checks, identity-sequence membership/state safety; `migrateToLatest` on restored target reports `[]` without state change.
5. Negative + positive replay proof using only restored evidence root with archive evidence subdir temporarily hidden: missing required body refused (`EVIDENCE_MISSING`), same-length corrupt body refused (`EVIDENCE_CORRUPT`), neither changes publication/current market/dispatch counts; restoring valid bytes allows genuine offline replay with original run/verification times and no new acquisition/dispatch; DB checks confirm replay links expected D3 capture IDs, supersedes predecessor publication, is sole active publication for slot with returned interpretation. Ordinary D4 collection returns exactly one result per expected source, publishes one active D4 publication per expected source, appends new slot/publication and genuinely new physical body file, preserves history; same-slot rerun returns both expected sources as `already_published` with zero acquisition calls and unchanged complete append-count object. Final frozen-time comparison also requires stable historical closed-slot accounting per source/local date, not only aggregate counts.
6. Separate live-profile binding leg: genuinely provisioned live ledger with `provisionReviewedLedger` + `initializeLiveEvidenceRoot`, real `scripts/backup.ts` child through isolated embedded URL/private roots (empty ledger, zero body references), logical restore to fresh target, dotfile restored into different private root, matching `ledgerId`/`storeId`/`evidence_init` decision via `verifyLiveEvidenceRoot`, refusal of wrong root/dotfile. Proves binding round trip only — no live store bytes.

Terminal result emitted only after disposable targets/temp dir cleaned; sanitized cleanup warning separate from semantic result. Rehearsal is **not** a Neon recovery test, doesn't require/reveal operator credentials, doesn't prove live adapter semantics or independent disaster protection.

## Manual recovery procedure: actual loss or new target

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

No automated prune/expiry exists. At least daily during commissioning review each permitted deadline across working store and **every** backup/quarantine copy:

- Recompute authorization from live references and historical manifest records; never delete shared working bytes while permitted reference needs them. Newer copy does not reset earlier capture deadline. Expected expiration not infrastructure fault; absent still-authorized body is incident.
- Remove/retire copies **before** applicable upper bound, allowing next planned maintenance opportunity and host sleep; once-per-day review adds no extra 24 hours. If intermittent machine cannot meet deadline, shorten operational retention interval or stop accumulating that class. In-flight grace cannot override hard policy ceiling.
- Coordinate maintenance with stopped writers/backup activity or held direct advisory writer session. Check no running attempt; investigate unreferenced/temporary files before removal. Do not delete identity dotfile, normalized history, evidence links or hashes to make health look green.
- Lean archive rotation: retire whole old checkpoint when earliest applicable raw deadline reached and newer verified checkpoint covers necessary recovery point, **or** remove only expired raw membership preserving database dump/original manifest. Record subsequent removals in private maintenance notes keyed by checkpoint/hash/deadline. Preserve original manifest inventory as evidence of what was backed up; never edit it to imply missing file was never archived. Recovery distinguishes recorded expiry from unexplained disappearance. If only independent DB copy would otherwise be lost, preserve its DB/config/manifest separately from expired raw bytes.
- After expiry original facts/verification/history may remain, but replay, reinspection or full evidence recovery may no longer be possible. Missing body without authorized expiration record is incident. Never silently rehydrate from store or treat newer capture as old evidence. If manual policy cannot be honoured, pause accumulation and make that blocker rather than indefinite-retention exception.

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
