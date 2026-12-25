import { sql } from 'kysely';
import type { Adapter, Candidate, Capture, Issue, Page, RequestSpec, SourceScope } from './adapter.js';
import {
  ensureBinding,
  inspectBinding,
  resolveBoardByMpn,
  resolveConfigByIdentityEvidence,
  type ResolvedIdentity,
} from './catalog.js';
import { ensureListing, ensureSeller, ensureSourceSeller } from './registry.js';
import type { Tx } from './executor.js';
import {
  digestValue,
  reviewedCurrencyForMarket,
  reviewedRegionForEvidence,
} from './reviewed-config.js';
import { findSource } from '../sources/registry.js';
import { evaluateDailyGateTx, type DailyGateResult } from './watchlist-gate.js';
import type { ReviewedRequiredRequest } from './reviewed-config.js';

export interface StageCaptureInput {
  captureId: string;
  requestKey: string;
  url: string;
  finalUrl: string;
  status: number;
  bytes: Uint8Array;
  fetchedAt: string;
  verifiedAt: string;
  bodyHash: string;
}

export interface StageInterpretationInput {
  runId: string;
  scopeId: string;
  sourceId: string;
  sourceKey: string;
  policyId: string | null;
  scheduledFor: Date;
  adapter: Adapter;
  adapterBuild: string;
  rulesVersion: string;
  catalogVersion: string;
  expectedRequests: RequestSpec[];
  requiredRequests: ReviewedRequiredRequest[] | null;
  daily: boolean;
  marketCountry: string;
  marketRegion: string | null;
  marketKey?: string | undefined;
  listingRows?: boolean | undefined;
  marketCurrency?: string | undefined;
  scopeSpec: SourceScope;
  captures: StageCaptureInput[];
  priorInterpretationId: string | null;
  priorInterpretationState?: string | null;
  purpose: 'initial' | 'approval' | 'replay' | 'correction';
  createdAt: Date;
  hardDispatchReasons?: string[] | undefined;
  /** Internal review authorization: only reviewInterpretation supplies this after digest/evidence checks. */
  approvalAuthorization?: { reviewDigest: string; priorInterpretationId: string } | null | undefined;
  baseline?: { eligible: boolean; baselineInterpretationId: string | null; holdReason: string | null } | null | undefined;
  expectedSourceSellerKey?: string | null;
}

export interface StageRowPlan {
  rowKey: string;
  expected: RequestSpec;
  captureId: string | null;
  candidate: Candidate | null;
  identity: ResolvedIdentity | null;
  decision: 'accepted' | 'review' | 'excluded';
  reasons: string[];
  priceMinor: string | null;
  shippingMinor: string | null;
  existingBindingId: string | null;
  intendedSellerKey: string | null;
}

export interface StageInterpretationResult {
  interpretationId: string;
  state: 'accepted' | 'review_required' | 'quarantined';
  issues: Issue[];
  hardReasons: string[];
  holdReasons: string[];
  offersAccepted: number;
  offersReview: number;
  offersExcluded: number;
  candidateFingerprint: string;
  qualityReport: Record<string, unknown>;
  baselineInterpretationId: string | null;
}

function safeCandidateProjection(candidate: Candidate): Record<string, unknown> {
  return {
    itemKey: candidate.itemKey,
    listingKey: candidate.listingKey,
    sellerKey: candidate.sellerKey,
    sellerName: candidate.sellerName,
    url: candidate.url,
    title: candidate.title,
    brand: candidate.brand ?? null,
    mpn: candidate.mpn ?? null,
    attrs: Object.fromEntries(
      Object.entries(candidate.attrs).map(([key, value]) => [key, value ?? '']),
    ),
    condition: candidate.condition,
    terms: candidate.terms,
    tax: candidate.tax,
    stock: candidate.stock,
    price: candidate.price ?? null,
    currency: candidate.currency ?? null,
    shipping: candidate.shipping ?? null,
    regionEvidence: candidate.regionEvidence,
    sourceUpdatedAt: candidate.sourceUpdatedAt ?? null,
    locator: candidate.locator,
  };
}

export async function stageInterpretationTx(
  trx: Tx,
  input: StageInterpretationInput,
): Promise<StageInterpretationResult> {
  const marketKey = input.marketKey ?? 'ru-moscow';
  const listingRows = input.listingRows === true;
  const expectedCurrency =
    input.marketCurrency ?? reviewedCurrencyForMarket(marketKey) ?? 'RUB';
  const verifyRegion = (
    regionEvidence: string,
    attrs: Record<string, string>,
    scopeRegion: string | null,
  ) => {
    const source = findSource(input.sourceKey);
    if (source) return source.verifyRegion(regionEvidence, attrs, scopeRegion);
    return reviewedRegionForEvidence(marketKey, regionEvidence, attrs, scopeRegion);
  };
  const inserted = await trx
    .insertInto('interpretation')
    .values({
      run_id: input.runId,
      scope_id: input.scopeId,
      scheduled_for: input.scheduledFor,
      adapter_build: input.adapterBuild,
      rules_version: input.rulesVersion,
      catalog_version: input.catalogVersion,
      policy_id: input.policyId,
      created_at: input.createdAt,
      state: 'building',
      quality_report: {},
      supersedes_id: input.priorInterpretationId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const interpretationId = inserted.id;

  const capturesByKey = new Map<string, StageCaptureInput>();
  for (const capture of input.captures) {
    if (capturesByKey.has(capture.requestKey)) {
      throw new Error(`duplicate capture requestKey: ${capture.requestKey}`);
    }
    capturesByKey.set(capture.requestKey, capture);
  }
  if (input.daily) {
    const requiredKeys = new Set(input.expectedRequests.map((request) => request.key));
    for (const key of capturesByKey.keys()) {
      if (!requiredKeys.has(key)) {
        throw new Error(`UNEXPECTED_CAPTURE: capture key ${key} is outside expected request set`);
      }
    }
  }

  const requiredByKey = new Map<string, ReviewedRequiredRequest>();
  if (input.daily) {
    if (!input.requiredRequests) throw new Error('daily interpretation requires reviewed required requests');
    for (const request of input.requiredRequests) requiredByKey.set(request.key, request);
  }

  const issues: Issue[] = [];
  const hardReasons = new Set<string>(input.hardDispatchReasons ?? []);
  const holdReasons = new Set<string>();
  let offersAccepted = 0;
  let offersReview = 0;
  let offersExcluded = 0;
  const acceptedByRequest = new Set<string>();
  const rowPlans: StageRowPlan[] = [];
  const seenListings = new Map<string, string>();
  let stagedCount = 0;

  for (const expected of input.expectedRequests) {
    const required = input.daily ? requiredByKey.get(expected.key) : undefined;
    const capture = capturesByKey.get(expected.key);
    if (!capture) {
      issues.push({
        code: 'MISSING_REQUEST',
        severity: 'scope',
        locator: expected.key,
        detail: `expected capture missing for ${expected.url}`,
      });
      hardReasons.add('MISSING_REQUEST');
      continue;
    }
    if (capture.status !== 200) {
      const code =
        capture.status === 404 || capture.status === 410
          ? 'HTTP_NOT_FOUND'
          : capture.status === 401 || capture.status === 403 || capture.status === 451
            ? 'HTTP_DENIED'
            : 'HTTP_STATUS';
      issues.push({
        code: 'HTTP_STATUS',
        severity: 'scope',
        locator: expected.key,
        detail: `capture status ${capture.status} for ${expected.url}`,
      });
      hardReasons.add(code);
      continue;
    }
    const adapterCapture: Capture = {
      requestKey: capture.requestKey,
      url: capture.url,
      finalUrl: capture.finalUrl,
      status: capture.status,
      bytes: capture.bytes,
      fetchedAt: capture.fetchedAt,
      verifiedAt: capture.verifiedAt,
    };
    let page: Page;
    try {
      page =
        input.daily && required && input.adapter.decodeRequired
          ? input.adapter.decodeRequired(input.scopeSpec, adapterCapture, required)
          : input.adapter.decode(input.scopeSpec, adapterCapture);
    } catch {
      issues.push({
        code: 'INVALID_BODY',
        severity: 'scope',
        locator: expected.key,
        detail: `decoder failed for ${expected.url}`,
      });
      hardReasons.add('INVALID_BODY');
      continue;
    }
    issues.push(...page.issues);
    if (page.issues.length > 0) {
      for (const issue of page.issues) hardReasons.add(issue.code);
    }
    if (page.rows.length === 0) {
      issues.push({
        code: 'NO_ROWS',
        severity: 'scope',
        locator: expected.key,
        detail: `decoder returned no rows for ${expected.url}`,
      });
      hardReasons.add('NO_ROWS');
    }
    if (page.rows.length > 1) {
      issues.push({
        code: 'UNEXPECTED_ROW_COUNT',
        severity: 'scope',
        locator: expected.key,
        detail: `watchlist product page returned ${page.rows.length} rows; expected 1`,
      });
      hardReasons.add('UNEXPECTED_ROW_COUNT');
    }
    if (input.daily) {
      if (!page.terminal || page.next.length > 0) {
        issues.push({
          code: 'UNEXPECTED_TRAVERSAL',
          severity: 'scope',
          locator: expected.key,
          detail: 'daily watchlist product page must be terminal with no next request',
        });
        hardReasons.add('BOUNDARY_MISMATCH');
      }
      if (page.declaredTotal !== undefined && page.declaredTotal !== 1) {
        issues.push({
          code: 'UNEXPECTED_ROW_COUNT',
          severity: 'scope',
          locator: expected.key,
          detail: `declaredTotal ${String(page.declaredTotal)} does not match required product page`,
        });
        hardReasons.add('UNEXPECTED_ROW_COUNT');
      }
      if (capture.url !== required?.url || capture.finalUrl !== required?.url) {
        hardReasons.add('PRODUCT_MISMATCH');
      }
    }

    for (const [rowIndex, candidate] of page.rows.entries()) {
      const rowKey = `${expected.key}:${candidate.listingKey}:${candidate.sellerKey}:${rowIndex}`;
      const reasons: string[] = [];
      let priceMinor: string | null = null;
      let shippingMinor: string | null = null;
      let identity: ResolvedIdentity | null = null;
      let existingBindingId: string | null = null;
      const explicitlyIneligible =
        listingRows &&
        (candidate.condition !== 'new' ||
          candidate.terms !== 'regular' ||
          candidate.stock === 'out' ||
          candidate.stock === 'preorder');

      if (listingRows) {
        if (!candidate.price || !candidate.currency) {
          if (!explicitlyIneligible) reasons.push('PRICE_MISSING');
          else if (candidate.price !== null && candidate.currency === null) reasons.push('PRICE_INVALID');
        } else {
          try {
            // Lazy import keeps money utility dependency simple.
            const { parseMoney } = await import('./money.js');
            priceMinor = parseMoney(candidate.price, candidate.currency).minor;
            if (candidate.shipping !== null) {
              shippingMinor = parseMoney(candidate.shipping, candidate.currency, { allowZero: true }).minor;
            }
          } catch {
            reasons.push('PRICE_INVALID');
          }
        }
      } else if (!input.daily && !candidate.price && !candidate.currency) {
        reasons.push('PRICE_MISSING');
      } else if (!candidate.price || !candidate.currency) {
        reasons.push('PRICE_MISSING');
      } else {
        try {
          // Lazy import keeps money utility dependency simple.
          const { parseMoney } = await import('./money.js');
          priceMinor = parseMoney(candidate.price, candidate.currency).minor;
          if (candidate.shipping !== null) {
            shippingMinor = parseMoney(candidate.shipping, candidate.currency, { allowZero: true }).minor;
          }
        } catch {
          reasons.push('PRICE_INVALID');
        }
      }

      if (input.daily) {
        const req = required;
        if (!req) {
          reasons.push('PRODUCT_MISMATCH');
        } else {
          if (candidate.itemKey !== req.productId) reasons.push('PRODUCT_MISMATCH');
          if (
            listingRows
              ? candidate.listingKey !== req.key && candidate.listingKey !== req.productId
              : candidate.listingKey !== `product:${req.productId}`
          ) {
            reasons.push('PRODUCT_MISMATCH');
          }
          if (candidate.sellerKey !== req.sellerKey) reasons.push('PRODUCT_MISMATCH');
          if (candidate.url !== req.url) reasons.push('PRODUCT_MISMATCH');
          const region = verifyRegion(
            candidate.regionEvidence,
            candidate.attrs,
            input.scopeSpec.region,
          );
          if (!region.ok) reasons.push(region.code);
          if (
            listingRows
              ? candidate.currency !== null && candidate.currency !== expectedCurrency
              : candidate.currency !== expectedCurrency
          ) {
            reasons.push('PRICE_INVALID');
          }
          if (!listingRows && (candidate.condition !== 'new' || candidate.terms !== 'regular')) {
            reasons.push('PRODUCT_MISMATCH');
          }
          if (candidate.stock === 'unknown') reasons.push('AVAILABILITY_UNKNOWN');
          if (!candidate.mpn) {
            reasons.push('PRODUCT_MISMATCH');
          } else {
            identity = await resolveBoardByMpn(trx, candidate.mpn);
            const { normalizeMpn } = await import('./identity.js');
            if (
              !identity ||
              identity.via !== 'board' ||
              normalizeMpn(candidate.mpn) !== normalizeMpn(req.mpn) ||
              identity.boardSlug !== req.boardSlug ||
              identity.configSlug !== req.configSlug
            ) {
              reasons.push('PRODUCT_MISMATCH');
              identity = null;
            }
          }
        }
      } else {
        const region = verifyRegion(
          candidate.regionEvidence,
          candidate.attrs,
          input.scopeSpec.region,
        );
        if (!region.ok) reasons.push(region.code);
        if (candidate.currency !== null && candidate.currency !== expectedCurrency) {
          reasons.push('PRICE_INVALID');
        }
        if (candidate.mpn) identity = await resolveBoardByMpn(trx, candidate.mpn);
        if (!identity) identity = await resolveConfigByIdentityEvidence(trx, candidate.title);
        if (!identity) reasons.push('IDENTITY_UNRESOLVED');
      }

      if (identity) {
        const bindingInspect = await inspectBinding(trx, {
          sourceId: input.sourceId,
          itemKey: candidate.itemKey,
          identity,
        });
        existingBindingId = bindingInspect.bindingId;
        if (bindingInspect.conflict) reasons.push('IDENTITY_BINDING_CONFLICT');
      }

      const existingListing = await trx
        .selectFrom('listing as l')
        .innerJoin('source_seller as ss', 'ss.id', 'l.source_seller_id')
        .select(['l.id', 'l.item_key', 'ss.external_key'])
        .where('l.source_id', '=', input.sourceId)
        .where('l.listing_key', '=', candidate.listingKey)
        .where('l.identity_epoch', '=', 1)
        .executeTakeFirst();
      if (
        existingListing &&
        (existingListing.item_key !== candidate.itemKey ||
          existingListing.external_key !== candidate.sellerKey)
      ) {
        reasons.push('LISTING_KEY_REUSED');
      }
      const listingIdentity = `${candidate.sellerKey}|${candidate.listingKey}|${candidate.condition}|${candidate.terms}`;
      const duplicateKey = seenListings.get(listingIdentity);
      if (duplicateKey !== undefined && duplicateKey !== expected.key) {
        reasons.push('DUPLICATE_LISTING');
      }
      seenListings.set(listingIdentity, expected.key);

      const decision: 'accepted' | 'review' | 'excluded' =
        reasons.length === 0 && identity !== null ? 'accepted' : 'review';
      if (decision === 'accepted') {
        offersAccepted += 1;
        acceptedByRequest.add(expected.key);
      } else {
        offersReview += 1;
        for (const reason of reasons) hardReasons.add(reason);
      }
      stagedCount += 1;
      rowPlans.push({
        rowKey,
        expected,
        captureId: capture.captureId,
        candidate,
        identity,
        decision,
        reasons,
        priceMinor,
        shippingMinor,
        existingBindingId,
        intendedSellerKey: input.daily ? (required?.sellerKey ?? null) : candidate.sellerKey,
      });
    }
  }

  const completeBase =
    issues.length === 0 &&
    input.expectedRequests.length > 0 &&
    input.expectedRequests.every((request) => acceptedByRequest.has(request.key)) &&
    offersAccepted === input.expectedRequests.length &&
    hardReasons.size === 0;

  let state: 'accepted' | 'review_required' | 'quarantined';
  let baselineInterpretationId: string | null = null;
  let dailyGate: DailyGateResult | null = null;
  if (!input.daily) {
    state = completeBase ? 'accepted' : 'quarantined';
  } else if (!completeBase) {
    state = 'quarantined';
  } else {
    const acceptedGateRows = rowPlans
      .filter(
        (row) =>
          row.decision === 'accepted' &&
          row.identity !== null &&
          row.identity.boardSlug !== null &&
          row.candidate !== null &&
          row.priceMinor !== null,
      )
      .map((row) => ({
        requestKey: row.expected.key,
        boardSlug: row.identity!.boardSlug!,
        configSlug: row.identity!.configSlug,
        priceMinor: row.priceMinor!,
        stock: row.candidate!.stock,
        currency: row.candidate!.currency ?? '',
      }));
    dailyGate = await evaluateDailyGateTx(trx, {
      runId: input.runId,
      scopeId: input.scopeId,
      scheduledFor: input.scheduledFor,
      rows: acceptedGateRows,
      priorInterpretationId: input.priorInterpretationId,
      currency: expectedCurrency,
    });
    baselineInterpretationId = dailyGate.baselineInterpretationId;
    if (input.purpose === 'approval') {
      if (
        !input.approvalAuthorization ||
        !input.priorInterpretationId ||
        input.approvalAuthorization.priorInterpretationId !== input.priorInterpretationId ||
        !/^[0-9a-f]{64}$/.test(input.approvalAuthorization.reviewDigest)
      ) {
        throw new Error('APPROVAL_AUTHORIZATION_REQUIRED: daily approval needs the locked review authorization');
      }
      state = 'accepted';
    } else if (
      input.purpose === 'replay' ||
      (input.purpose === 'correction' &&
        input.priorInterpretationState !== undefined &&
        input.priorInterpretationState !== null &&
        input.priorInterpretationState !== 'accepted')
    ) {
      state = 'review_required';
      holdReasons.add('REPLAY_REVIEW_REQUIRED');
      for (const reason of dailyGate.reasons) holdReasons.add(reason);
    } else if (dailyGate.kind === 'hold') {
      state = 'review_required';
      for (const reason of dailyGate.reasons) holdReasons.add(reason);
    } else {
      state = 'accepted';
    }
  }

  const captureProjection = input.captures
    .map((capture) => ({
      captureId: capture.captureId,
      requestKey: capture.requestKey,
      url: capture.url,
      finalUrl: capture.finalUrl,
      status: capture.status,
      bodyHash: capture.bodyHash,
      fetchedAt: capture.fetchedAt,
      verifiedAt: capture.verifiedAt,
    }))
    .sort((a, b) => (a.requestKey < b.requestKey ? -1 : a.requestKey > b.requestKey ? 1 : 0));

  const candidateFingerprint = digestValue({
    format: 2,
    adapterBuild: input.adapterBuild,
    rulesVersion: input.rulesVersion,
    catalogVersion: input.catalogVersion,
    expectedRequests: input.expectedRequests.map((request) => ({ key: request.key, url: request.url })),
    captures: captureProjection,
    rows: rowPlans
      .map((row) => ({
        rowKey: row.rowKey,
        decision: row.decision,
        reasons: [...row.reasons].sort(),
        candidate: row.candidate ? safeCandidateProjection(row.candidate) : null,
        identity: row.identity
          ? {
              boardSlug: row.identity.boardSlug,
              configSlug: row.identity.configSlug,
              via: row.identity.via,
            }
          : null,
      }))
      .sort((a, b) => (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0)),
    issues: issues.map((issue) => ({ code: issue.code, severity: issue.severity, locator: issue.locator ?? null })),
  });

  const shouldMaterialize = state === 'accepted';
  const materialized: Array<{
    plan: StageRowPlan;
    stageId: string;
    bindingId: string | null;
    observation: Record<string, unknown> | undefined;
  }> = [];

  for (const plan of rowPlans) {
    let bindingId = plan.existingBindingId;
    let observation: Record<string, unknown> | undefined;
    const rowExplicitlyIneligible =
      listingRows &&
      plan.candidate !== null &&
      (plan.candidate.condition !== 'new' ||
        plan.candidate.terms !== 'regular' ||
        plan.candidate.stock === 'out' ||
        plan.candidate.stock === 'preorder');
    if (
      shouldMaterialize &&
      plan.decision === 'accepted' &&
      plan.identity &&
      plan.candidate &&
      (listingRows
        ? (plan.priceMinor !== null && plan.candidate.currency !== null) || rowExplicitlyIneligible
        : plan.priceMinor !== null && plan.candidate.currency !== null)
    ) {
      const candidate = plan.candidate;
      const identity = plan.identity;
      const binding = await ensureBinding(trx, {
        sourceId: input.sourceId,
        itemKey: candidate.itemKey,
        identity,
        actor: `adapter:${input.adapter.key}@${input.adapter.version}`,
        reason: `catalog ${identity.via === 'board' ? `MPN ${candidate.mpn ?? ''}`.trim() : 'unique configuration attributes'} match`,
      });
      if (binding.decision === 'conflict') {
        throw new Error(`IDENTITY_BINDING_CONFLICT: binding changed during finalization for ${plan.rowKey}`);
      }
      bindingId = binding.bindingId;
      const sellerId = await ensureSeller(trx, {
        sourceKey: input.sourceKey,
        sellerKey: candidate.sellerKey,
        sellerName: candidate.sellerName,
        homeCountry: input.marketCountry,
      });
      const sourceSellerId = await ensureSourceSeller(trx, input.sourceId, candidate.sellerKey, sellerId);
      const listing = await ensureListing(trx, {
        sourceId: input.sourceId,
        listingKey: candidate.listingKey,
        sourceSellerId,
        itemKey: candidate.itemKey,
      });
      if (listing.conflict) {
        throw new Error(`LISTING_KEY_REUSED: listing changed during finalization for ${plan.rowKey}`);
      }
      observation = {
        interpretation_id: interpretationId,
        listing_id: listing.listingId,
        stage_id: '',
        config_id: identity.configId,
        board_id: identity.boardId,
        seller_id: sellerId,
        url: candidate.url,
        verified_at: new Date(captureVerifiedAt(input.captures, plan.expected.key)),
        source_updated_at: candidate.sourceUpdatedAt ? new Date(candidate.sourceUpdatedAt) : null,
        condition: candidate.condition,
        terms: candidate.terms,
        stock: candidate.stock,
        price_minor: plan.priceMinor,
        currency: plan.priceMinor === null ? null : candidate.currency,
        tax: candidate.tax,
        shipping_minor: plan.shippingMinor,
        match_kind: identity.via === 'board' ? 'board' : 'config',
      };
    } else if (plan.decision === 'excluded') {
      offersExcluded += 1;
    }

    const payload = plan.candidate
      ? {
          candidate: safeCandidateProjection(plan.candidate),
          ...(input.daily
            ? {
                intended: {
                  sellerKey: plan.intendedSellerKey,
                  listingKey: plan.candidate.listingKey,
                  itemKey: plan.candidate.itemKey,
                  boardSlug: plan.identity?.boardSlug ?? requiredByKey.get(plan.expected.key)?.boardSlug ?? null,
                  configSlug: plan.identity?.configSlug ?? requiredByKey.get(plan.expected.key)?.configSlug ?? null,
                },
              }
            : {}),
        }
      : {};
    const stage = await trx
      .insertInto('stage')
      .values({
        interpretation_id: interpretationId,
        row_key: plan.rowKey,
        payload,
        decision: plan.decision,
        reasons: JSON.stringify(plan.reasons),
        binding_id: bindingId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (plan.captureId) {
      await trx
        .insertInto('stage_evidence')
        .values({
          stage_id: stage.id,
          capture_id: plan.captureId,
          locator: plan.candidate?.locator ?? plan.expected.key,
          field_map: {
            mpn: plan.candidate?.mpn ?? '',
            url: plan.candidate?.url ?? plan.expected.url,
          },
        })
        .execute();
    }
    materialized.push({ plan, stageId: stage.id, bindingId, observation });
  }

  if (shouldMaterialize) {
    for (const row of materialized) {
      if (!row.observation) continue;
      const observation = { ...row.observation, stage_id: row.stageId };
      await trx.insertInto('observation').values(observation as never).execute();
    }
  }

  const qualityReport: Record<string, unknown> = {
    format: 2,
    purpose: input.purpose,
    daily: input.daily,
    expectedRequests: input.expectedRequests.length,
    selectedCaptures: input.captures.length,
    staged: stagedCount,
    accepted: state === 'accepted' ? offersAccepted : 0,
    review: offersReview,
    excluded: offersExcluded,
    issues,
    hardReasons: [...hardReasons].sort(),
    holdReasons: [...holdReasons].sort(),
    baselineInterpretationId,
    baselineProjection: dailyGate?.baselineProjection ?? null,
    comparisons: dailyGate?.comparisons ?? [],
    gateKind: dailyGate?.kind ?? null,
    candidateFingerprint,
    adapterBuild: input.adapterBuild,
    rulesVersion: input.rulesVersion,
    catalogVersion: input.catalogVersion,
  };
  if (!input.daily) {
    qualityReport.replay = input.purpose !== 'initial';
  }

  await trx
    .updateTable('interpretation')
    .set({ state, quality_report: qualityReport })
    .where('id', '=', interpretationId)
    .execute();

  return {
    interpretationId,
    state,
    issues,
    hardReasons: [...hardReasons].sort(),
    holdReasons: [...holdReasons].sort(),
    offersAccepted: state === 'accepted' ? offersAccepted : 0,
    offersReview,
    offersExcluded,
    candidateFingerprint,
    qualityReport,
    baselineInterpretationId,
  };
}

function captureVerifiedAt(captures: StageCaptureInput[], requestKey: string): string {
  const capture = captures.find((row) => row.requestKey === requestKey);
  if (!capture) throw new Error(`capture missing for ${requestKey}`);
  return capture.verifiedAt;
}

export async function nextFixtureAttempt(trx: Tx, scopeId: string, scheduledFor: Date): Promise<number> {
  const row = await trx
    .selectFrom('run')
    .select(sql<number | null>`max(attempt)::int`.as('maxAttempt'))
    .where('scope_id', '=', scopeId)
    .where('scheduled_for', '=', scheduledFor)
    .executeTakeFirst();
  return Number(row?.maxAttempt ?? 0) + 1;
}
