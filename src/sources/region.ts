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

export const moscowOnlyRegion: RegionRule = (regionEvidence, attrs, scopeRegion) => {
  if (scopeRegion !== 'Москва') return { ok: false, code: 'REGION_MISMATCH' };
  if (attrs.regionStatus === 'REGION_EVIDENCE_UNVERIFIED') {
    return { ok: false, code: 'REGION_EVIDENCE_UNVERIFIED' };
  }
  if (attrs.regionStatus !== undefined) return { ok: false, code: 'REGION_MISMATCH' };
  if (regionEvidence !== 'Москва') return { ok: false, code: 'REGION_MISMATCH' };
  return { ok: true, region: scopeRegion };
};
