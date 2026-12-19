-- db/migrations/0003_live_watchlist.sql
-- Forward only. Run using the existing migration transaction convention.
-- Existing disposition history is never rewritten.
alter table ledger_decision
  drop constraint ledger_decision_action_check;

alter table ledger_decision
  add constraint ledger_decision_action_check check (action in (
    'provision','enroll','end_enrollment','disable','enable',
    'approve','reject','correct','replay','origin_block','origin_clear','policy_change',
    'evidence_init'
  )),
  add constraint ledger_decision_evidence_init_shape check (
    action <> 'evidence_init' or (
      source_id is null
      and enrollment_id is null
      and prior_interpretation_id is null
      and new_interpretation_id is null
      and prior_publication_id is null
      and new_publication_id is null
      and expected_publication_id is null
      and coalesce(jsonb_typeof(detail->'storeId') = 'string', false)
      and coalesce((detail->>'storeId') ~
        '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', false)
      and coalesce(jsonb_typeof(detail->'ledgerId') = 'string', false)
      and coalesce(length(btrim(detail->>'ledgerId')) > 0, false)
      and coalesce(detail->'format' = '1'::jsonb, false)
    )
  ),
  add constraint ledger_decision_reject_shape check (
    action <> 'reject' or (
      source_id is not null
      and prior_interpretation_id is not null
      and new_interpretation_id is null
      and prior_publication_id is null
      and new_publication_id is null
      and expected_publication_id is null
      and coalesce(jsonb_typeof(detail->'reviewDigest') = 'string', false)
      and coalesce((detail->>'reviewDigest') ~ '^[0-9a-f]{64}$', false)
    )
  );

-- A held interpretation has at most one approval/rejection disposition.
-- Replay/correction lineage retains the existing independent constraints.
create unique index ledger_decision_hold_disposition_once
  on ledger_decision(prior_interpretation_id)
  where action in ('approve','reject');

-- This deployment has exactly one ledger identity per database and one
-- operational evidence store per ledger. Its absolute path is not identity.
create unique index ledger_decision_evidence_init_once
  on ledger_decision(action)
  where action = 'evidence_init';

-- Numeric quota is derived under the existing database-wide writer session.
-- Use half-open UTC bounds computed from Moscow civil midnights, not a rolling window.
create index if not exists dispatch_event_origin_reserved_time
  on dispatch_event(origin,event_at,reservation_id)
  where phase = 'reserved';
