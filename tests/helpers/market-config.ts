import { buildMarketConfig, loadMarketConfig, type MarketConfig } from '../../src/domain/market-config.ts';
import type { MarketKey } from '../../src/markets.ts';
import type { SafetyPolicy } from '../../src/domain/boundary.ts';
import { readCatalogs, readLock } from '../../src/sources/lock.ts';
import { SOURCES } from '../../src/sources/registry.ts';

/** Full v2 market config, or a selected-subset config for legacy two-source scenarios. */
export async function loadTestMarketConfig(
  marketKey: MarketKey,
  keys?: readonly string[],
  options: { safetyPolicy?: SafetyPolicy } = {},
): Promise<MarketConfig> {
  if (keys === undefined) {
    return loadMarketConfig(marketKey, options.safetyPolicy ? { safetyPolicy: options.safetyPolicy } : {});
  }
  const selected = SOURCES.filter((source) => source.market === marketKey && keys.includes(source.key));
  const selectedKeys = new Set(selected.map((source) => source.key));
  const lock = Object.fromEntries(
    Object.entries(readLock()).filter(([id]) => selectedKeys.has(id.slice(0, id.lastIndexOf('@')))),
  );
  return buildMarketConfig(marketKey, {
    sources: selected,
    catalogs: readCatalogs(),
    lock,
    ...(options.safetyPolicy ? { safetyPolicy: options.safetyPolicy } : {}),
  });
}
