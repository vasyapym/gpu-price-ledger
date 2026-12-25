import type { Executor, Tx } from './executor.js';
import { DailyError } from './errors.js';
import { seedCatalogTx } from './catalog.js';
import { ensurePolicy, ensureScope, ensureSource } from './registry.js';
import { selectCatalog, type MarketConfig } from './market-config.js';
import type { ReviewedBoundary } from './reviewed-config.js';
import type { ReviewedSource } from '../sources/reviewed.js';

export type ReleaseStop = 'RELEASE_UNADMITTED' | 'RELEASE_MISMATCH' | 'RELEASE_AHEAD' | 'RELEASE_SUPERSEDED';

export async function releaseStopTx(
  db: Executor,
  source: ReviewedSource,
  enrolledRelease?: number,
): Promise<ReleaseStop | null> {
  const ahead = await db
    .selectFrom('source_release')
    .select('release')
    .where('source_key', '=', source.key)
    .where('release', '>', source.release)
    .limit(1)
    .executeTakeFirst();
  if (ahead) return 'RELEASE_AHEAD';
  const own = await db
    .selectFrom('source_release')
    .select(['contract_digest'])
    .where('source_key', '=', source.key)
    .where('release', '=', source.release)
    .executeTakeFirst();
  if (!own) return 'RELEASE_UNADMITTED';
  if (own.contract_digest !== source.contractDigest) return 'RELEASE_MISMATCH';
  if (enrolledRelease !== undefined && enrolledRelease !== source.release) return 'RELEASE_SUPERSEDED';
  return null;
}

export interface AdmitResult {
  admitted: boolean;
  sourceId: string;
  policyId: string;
  scopeId: string;
}

export async function admitSourceTx(
  trx: Tx,
  config: MarketConfig,
  key: string,
  now: Date = new Date(),
): Promise<AdmitResult> {
  const source = config.sources[key];
  if (!source) throw new DailyError('UNKNOWN_SOURCE', `unknown reviewed source: ${key}`);
  if (source.status !== 'active') {
    throw new DailyError('SOURCE_NOT_ACTIVE', `${key}@${source.release} is ${source.status}`);
  }
  const stop = await releaseStopTx(trx, source);
  if (stop === 'RELEASE_AHEAD' || stop === 'RELEASE_MISMATCH') {
    throw new DailyError(stop, `${key}@${source.release}`);
  }
  const inserted = await trx
    .insertInto('source_release')
    .values({
      source_key: source.key,
      release: source.release,
      contract_digest: source.contractDigest,
      contract: source.contract as unknown as never,
    })
    .onConflict((oc) => oc.columns(['source_key', 'release']).doNothing())
    .returning('release')
    .executeTakeFirst();
  const admitted = inserted !== undefined;

  const market = await trx
    .selectFrom('market')
    .select('id')
    .where('key', '=', config.marketKey)
    .executeTakeFirst();
  if (!market) throw new DailyError('CONFIG_DRIFT', `market ${config.marketKey} is not provisioned`);

  const sourceId = await ensureSource(trx, {
    key: source.key,
    storeName: source.storeName,
    homepage: source.homepage,
    enabled: source.enabled,
  });
  const existing = await trx
    .selectFrom('source')
    .select(['id', 'store_name', 'homepage', 'enabled'])
    .where('id', '=', sourceId)
    .executeTakeFirstOrThrow();
  if (
    existing.store_name !== source.storeName ||
    existing.homepage !== source.homepage ||
    existing.enabled !== source.enabled
  ) {
    await trx
      .updateTable('source')
      .set({ store_name: source.storeName, homepage: source.homepage, enabled: source.enabled })
      .where('id', '=', sourceId)
      .execute();
  }

  let policyId: string;
  try {
    policyId = await ensurePolicy(trx, sourceId, {
      version: source.policyVersion,
      rights: source.rights,
      trustClass: source.trustClass,
      reviewedAt: now,
    });
  } catch (error) {
    throw new DailyError(
      'CONFIG_DRIFT',
      error instanceof Error ? error.message : `policy differs for source ${key}`,
    );
  }

  const sourceCatalog = selectCatalog([config.catalog], source.items.map((item) => item.mpn), config.catalog.version);
  try {
    await seedCatalogTx(trx, sourceCatalog);
  } catch (error) {
    throw new DailyError(
      'CONFIG_DRIFT',
      error instanceof Error ? error.message : `catalog differs for source ${key}`,
    );
  }

  const scopeId = await ensureScope(trx, sourceId, market.id, {
    locale: source.locale,
    channel: source.channel,
    assortment: source.assortment,
    boundaryVersion: source.release,
    activeFrom: now,
    activeUntil: null,
  });
  return { admitted, sourceId, policyId, scopeId };
}

export async function assertPublishableReleaseTx(
  trx: Tx,
  sourceKey: string,
  boundary: ReviewedBoundary | null | undefined,
): Promise<void> {
  if (
    !boundary ||
    boundary.format !== 3 ||
    typeof boundary.release !== 'number' ||
    typeof boundary.contractDigest !== 'string'
  ) {
    throw new DailyError('RELEASE_MISMATCH', `source ${sourceKey} boundary is not a format-3 admitted release`);
  }
  const row = await trx
    .selectFrom('source_release')
    .select(['contract_digest'])
    .where('source_key', '=', sourceKey)
    .where('release', '=', boundary.release)
    .executeTakeFirst();
  if (!row || row.contract_digest !== boundary.contractDigest) {
    throw new DailyError(
      'RELEASE_MISMATCH',
      `source ${sourceKey}@${boundary.release} release row does not match the enrolled boundary`,
    );
  }
}
