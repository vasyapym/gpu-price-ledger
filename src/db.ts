import { Kysely, PostgresDialect, type ColumnType, type Generated } from 'kysely';
import pg from 'pg';

export type Timestamp = ColumnType<Date, Date | string, Date | string>;
export type OptionalTimestamp = ColumnType<Date, Date | string | undefined, Date | string | undefined>;
export type NullableTimestamp = ColumnType<Date | null, Date | string | null, Date | string | null>;
export type DateText = ColumnType<string, string, string>;
export type NullableDateText = ColumnType<string | null, string | null, string | null>;
export type TimeText = ColumnType<string, string, string>;
export type Origin = 'legacy' | 'fixture' | 'simulation' | 'live_http';
export type InterpretationState = 'building' | 'accepted' | 'review_required' | 'quarantined' | 'failed';
export type RunStatus = 'running' | 'completed' | 'failed' | 'quarantined';
export type DispatchOutcome =
  | 'captured'
  | 'transport_error'
  | 'http_error'
  | 'blocked'
  | 'invalid_response'
  | 'late'
  | 'not_sent'
  | 'unknown';
export type DecisionAction =
  | 'provision'
  | 'enroll'
  | 'end_enrollment'
  | 'disable'
  | 'enable'
  | 'approve'
  | 'reject'
  | 'correct'
  | 'replay'
  | 'origin_block'
  | 'origin_clear'
  | 'policy_change'
  | 'evidence_init';

export interface Database {
  ledger_identity: {
    singleton: Generated<boolean>;
    ledger_id: Generated<string>;
    profile: 'unclassified' | 'fixture' | 'simulation' | 'live';
    schema_contract: Generated<number>;
    created_at: OptionalTimestamp;
    initialized_at: NullableTimestamp;
    initialized_by: string | null;
    provision_digest: string | null;
  };
  daily_enrollment: {
    id: Generated<string>;
    scope_id: string;
    policy_id: string;
    starts_on: DateText;
    ends_before: NullableDateText;
    timezone: string;
    opens_local: ColumnType<string, string | undefined, string>;
    boundary_digest: string;
    boundary: unknown;
    adapter_build: string;
    rules_version: string;
    catalog_version: string;
    created_at: OptionalTimestamp;
    created_by: string;
    reason: string;
  };
  dispatch_event: {
    id: Generated<string>;
    run_id: string;
    request_key: string;
    ordinal: number;
    reservation_id: string | null;
    phase: 'reserved' | 'outcome';
    origin: string;
    event_at: OptionalTimestamp;
    outcome: DispatchOutcome | null;
    reason_code: string | null;
    http_status: number | null;
    byte_count: string | null;
    elapsed_ms: number | null;
    retry_after_at: NullableTimestamp;
    body_hash: string | null;
    capture_id: string | null;
    detail: Generated<unknown>;
  };
  origin_safety: {
    origin: string;
    next_allowed_at: Timestamp;
    blocked_at: NullableTimestamp;
    block_reason: string | null;
    updated_at: OptionalTimestamp;
  };
  ledger_decision: {
    id: Generated<string>;
    action: DecisionAction;
    actor: string;
    reason: string;
    decided_at: OptionalTimestamp;
    source_id: string | null;
    enrollment_id: string | null;
    prior_interpretation_id: string | null;
    new_interpretation_id: string | null;
    prior_publication_id: string | null;
    new_publication_id: string | null;
    expected_publication_id: string | null;
    detail: Generated<unknown>;
  };
  market: {
    id: Generated<string>;
    key: string;
    country: string;
    region: string | null;
    display_name: string;
    tz: string;
  };
  source: {
    id: Generated<string>;
    key: string;
    store_name: string;
    homepage: string;
    enabled: boolean;
  };
  source_policy: {
    id: Generated<string>;
    source_id: string;
    version: number;
    rights: string;
    trust_class: 'A' | 'B' | 'C';
    reviewed_at: Timestamp;
  };
  source_release: {
    source_key: string;
    release: number;
    contract_digest: string;
    contract: unknown;
    admitted_at: OptionalTimestamp;
  };
  scope: {
    id: Generated<string>;
    source_id: string;
    market_id: string;
    locale: string;
    channel: string;
    assortment: string;
    boundary_version: number;
    active_from: Timestamp;
    active_until: NullableTimestamp;
  };
  seller: {
    id: Generated<string>;
    key: string;
    display_name: string;
    home_country: string | null;
  };
  source_seller: {
    id: Generated<string>;
    source_id: string;
    external_key: string;
    seller_id: string;
  };
  gpu_family: {
    id: Generated<string>;
    vendor: string;
    model: string;
    slug: string;
  };
  gpu_config: {
    id: Generated<string>;
    family_id: string;
    vram_mib: number;
    memory_type: string;
    form: 'desktop' | 'mobile';
    slug: string;
  };
  board: {
    id: Generated<string>;
    config_id: string;
    brand: string;
    variant: string;
    revision: string;
    slug: string;
  };
  identifier: {
    id: Generated<string>;
    kind: 'mpn' | 'gtin' | 'sku';
    namespace: string;
    value: string;
    board_id: string;
  };
  binding: {
    id: Generated<string>;
    source_id: string;
    item_key: string;
    config_id: string;
    board_id: string | null;
    fingerprint: string;
    created_at: Timestamp;
    actor: string;
    reason: string;
    superseded_at: NullableTimestamp;
  };
  run: {
    id: Generated<string>;
    scope_id: string;
    scheduled_for: Timestamp;
    attempt: number;
    policy_id: string | null;
    status: RunStatus;
    started_at: Timestamp;
    finished_at: NullableTimestamp;
    manifest: unknown;
    stats: unknown;
    acquisition_origin: Origin;
    enrollment_id: string | null;
    local_date: string | null;
    acquisition_completed_at: NullableTimestamp;
    reason_code: string | null;
    retryable: boolean;
  };
  blob: {
    sha256: string;
    storage_key: string;
    size_bytes: string;
    created_at: Timestamp;
    retain_until: NullableTimestamp;
  };
  capture: {
    id: Generated<string>;
    run_id: string;
    request_key: string;
    fetched_at: Timestamp;
    verified_at: Timestamp;
    status: number;
    redacted_url: string;
    body_hash: string | null;
    headers_safe: unknown;
    prior_capture_id: string | null;
  };
  interpretation: {
    id: Generated<string>;
    run_id: string;
    scope_id: string;
    scheduled_for: Timestamp;
    adapter_build: string;
    rules_version: string;
    catalog_version: string;
    policy_id: string | null;
    created_at: Timestamp;
    state: InterpretationState;
    quality_report: unknown;
    supersedes_id: string | null;
  };
  stage: {
    id: Generated<string>;
    interpretation_id: string;
    row_key: string;
    payload: unknown;
    decision: 'accepted' | 'review' | 'excluded';
    reasons: unknown;
    binding_id: string | null;
  };
  stage_evidence: {
    stage_id: string;
    capture_id: string;
    locator: string;
    field_map: unknown;
  };
  listing: {
    id: Generated<string>;
    source_id: string;
    listing_key: string;
    source_seller_id: string;
    item_key: string;
    identity_epoch: number;
  };
  observation: {
    id: Generated<string>;
    interpretation_id: string;
    listing_id: string;
    stage_id: string;
    config_id: string;
    board_id: string | null;
    seller_id: string;
    url: string;
    verified_at: Timestamp;
    source_updated_at: NullableTimestamp;
    condition: 'new' | 'used' | 'refurbished' | 'unknown';
    terms: 'regular' | 'member' | 'coupon' | 'credit' | 'unknown';
    stock: 'in_stock' | 'out' | 'preorder' | 'unknown';
    price_minor: string | null;
    currency: string | null;
    tax: 'included' | 'excluded' | 'unknown';
    shipping_minor: string | null;
    match_kind: 'config' | 'board';
  };
  publication: {
    id: Generated<string>;
    scope_id: string;
    scheduled_for: Timestamp;
    interpretation_id: string;
    published_at: Timestamp;
    superseded_at: NullableTimestamp;
    reason: string | null;
  };
  current_observation: {
    scope_id: string;
    scheduled_for: Timestamp;
    id: string;
    interpretation_id: string;
    listing_id: string;
    stage_id: string;
    config_id: string;
    board_id: string | null;
    seller_id: string;
    url: string;
    verified_at: Timestamp;
    source_updated_at: NullableTimestamp;
    condition: 'new' | 'used' | 'refurbished' | 'unknown';
    terms: 'regular' | 'member' | 'coupon' | 'credit' | 'unknown';
    stock: 'in_stock' | 'out' | 'preorder' | 'unknown';
    price_minor: string | null;
    currency: string | null;
    tax: 'included' | 'excluded' | 'unknown';
    shipping_minor: string | null;
    match_kind: 'config' | 'board';
  };
}

export type Db = Kysely<Database>;

export interface CreateDbOptions {
  connectionTimeoutMillis?: number;
  queryTimeoutMillis?: number;
}

export function createDb(databaseUrl: string, options: CreateDbOptions = {}): Db {
  // Bounded read-serving pool waits. Writer sessions use their own single pg.Client.
  const connectionTimeoutMillis = Math.max(
    100,
    Math.min(60_000, Math.trunc(options.connectionTimeoutMillis ?? 5000)),
  );
  const queryTimeoutMillis = Math.max(
    100,
    Math.min(120_000, Math.trunc(options.queryTimeoutMillis ?? 7000)),
  );
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 5,
    connectionTimeoutMillis,
    query_timeout: queryTimeoutMillis,
  });
  // pg pools emit 'error' when the server terminates an idle connection (e.g. local shutdown).
  pool.on('error', (error) => {
    if (process.env.OPENCODE_DEBUG_PG !== '1') return;
    console.error('postgres pool idle error:', error.message);
  });
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

export async function closeDb(db: Db): Promise<void> {
  await db.destroy();
}
