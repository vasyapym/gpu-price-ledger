-- Market ledger v2: schema contract 2, and one append-only row per admitted source release.
do $$
begin
  if exists (select 1 from ledger_identity where profile <> 'unclassified') then
    raise exception 'V1_LEDGER: an initialized v1 ledger is never upgraded; use the ledger-v1 tag';
  end if;
end $$;
-- Re-created, not updated: ledger_identity_guard rejects an update that leaves the profile unclassified.
alter table ledger_identity drop column schema_contract;
alter table ledger_identity add column schema_contract integer not null default 2 check (schema_contract = 2);
create table source_release (
  source_key text not null check (source_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  release integer not null check (release > 0),
  contract_digest text not null check (contract_digest ~ '^[0-9a-f]{64}$'),
  contract jsonb not null,
  admitted_at timestamptz not null default now(),
  primary key (source_key, release),
  check ((contract->>'key') is not distinct from source_key and (contract->>'release') is not distinct from release::text)
);
create trigger source_release_immutable before update or delete on source_release for each row execute function ledger_reject_change();
