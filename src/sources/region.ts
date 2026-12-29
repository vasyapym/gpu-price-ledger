export type RegionVerdict =
  | { ok: true; region: string | null }
  | { ok: false; code: 'REGION_EVIDENCE_UNVERIFIED' | 'REGION_MISMATCH' };

export type RegionRule = (
  regionEvidence: string,
  attrs: Record<string, string>,
  scopeRegion: string | null,
) => RegionVerdict;

export const matchScopeRegion: RegionRule = (regionEvidence, attrs, scopeRegion) => {
  if (regionEvidence === scopeRegion) return { ok: true, region: scopeRegion };
  return attrs.regionStatus === 'REGION_EVIDENCE_UNVERIFIED'
    ? { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' }
    : { ok: false, code: 'REGION_MISMATCH' };
};

export const usOnlineRegion: RegionRule = (regionEvidence, attrs) => {
  if (regionEvidence === 'US-online' && attrs.regionStatus === 'verified') {
    return { ok: true, region: null };
  }
  if (
    regionEvidence.length === 0 ||
    attrs.regionStatus === undefined ||
    attrs.regionStatus === 'REGION_EVIDENCE_UNVERIFIED'
  ) {
    return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
  }
  if (attrs.regionStatus !== 'verified') {
    return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
  }
  return { ok: false, code: 'REGION_MISMATCH' };
};

function countryOnlineRegion(token: string): RegionRule {
  return (regionEvidence, attrs) => {
    if (regionEvidence === token && attrs.regionStatus === 'verified') {
      return { ok: true, region: null };
    }
    if (
      regionEvidence.length === 0 ||
      attrs.regionStatus === undefined ||
      attrs.regionStatus === 'REGION_EVIDENCE_UNVERIFIED'
    ) {
      return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
    }
    if (attrs.regionStatus !== 'verified') {
      return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
    }
    return { ok: false, code: 'REGION_MISMATCH' };
  };
}

export const twOnlineRegion: RegionRule = countryOnlineRegion('TW-online');
export const krOnlineRegion: RegionRule = countryOnlineRegion('KR-online');
export const jpOnlineRegion: RegionRule = countryOnlineRegion('JP-online');

export const moscowOnlyRegion: RegionRule = (regionEvidence, attrs, scopeRegion) => {
  if (scopeRegion !== 'Москва') return { ok: false, code: 'REGION_MISMATCH' };
  if (attrs.regionStatus === 'REGION_EVIDENCE_UNVERIFIED') {
    return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
  }
  if (attrs.regionStatus !== undefined) return { ok: false, code: 'REGION_MISMATCH' };
  if (regionEvidence !== 'Москва') return { ok: false, code: 'REGION_MISMATCH' };
  return { ok: true, region: scopeRegion };
};

const REGION_RULES = { matchScopeRegion, usOnlineRegion, twOnlineRegion, krOnlineRegion, jpOnlineRegion, moscowOnlyRegion };

/** Market-level region verdict; unknown markets fall back to exact scope-region equality. */
export function verifyMarketRegion(
  marketKey: string,
  regionEvidence: string,
  attrs: Record<string, string>,
  scopeRegion: string | null,
): RegionVerdict {
  if (marketKey === 'ru-moscow') return moscowOnlyRegion(regionEvidence, attrs, scopeRegion);
  if (marketKey === 'us-online') return usOnlineRegion(regionEvidence, attrs, scopeRegion);
  if (marketKey === 'tw-online') return twOnlineRegion(regionEvidence, attrs, scopeRegion);
  if (marketKey === 'kr-online') return krOnlineRegion(regionEvidence, attrs, scopeRegion);
  if (marketKey === 'jp-online') return jpOnlineRegion(regionEvidence, attrs, scopeRegion);
  return regionEvidence === scopeRegion
    ? { ok: true, region: scopeRegion }
    : { ok: false, code: 'REGION_MISMATCH' };
}

/** Names enter the digest, so a rule whose meaning changes gets a new name. */
export function regionRuleName(rule: RegionRule): string {
  const name = Object.entries(REGION_RULES).find(([, known]) => known === rule)?.[0];
  if (name === undefined) throw new Error('SOURCE_DEFINITION: region rule has no registered name');
  return name;
}
