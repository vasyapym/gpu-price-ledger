import {
  asRecord,
  boundedScalar,
  type CaptureInspector,
  type InspectionIssue,
} from '../capture-inspect.js';
import { readRegardRegionEvidence } from './daily-adapter.js';

export const inspectRegardCapture: CaptureInspector = ({ doc }) => {
  const issues: InspectionIssue[] = [];
  const ld = doc.scripts.filter(
    (script) => (script.type ?? '').split(';', 1)[0]?.trim().toLowerCase() === 'application/ld+json',
  );
  let products = 0;
  let productId: string | null = null;
  for (const script of ld) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(script.text);
    } catch {
      issues.push({ code: 'JSONLD_PARSE_ERROR', locator: 'script[application/ld+json]' });
      continue;
    }
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const entry of value) visit(entry);
        return;
      }
      const obj = asRecord(value);
      if (!obj) return;
      const type = obj['@type'];
      const product = type === 'Product' || (Array.isArray(type) && type.includes('Product'));
      if (product) {
        products += 1;
        const sku = boundedScalar(obj.sku, 32);
        if (sku && (productId === null || productId === sku)) productId = sku;
      }
      if (Object.hasOwn(obj, '@graph')) visit(obj['@graph']);
    };
    visit(parsed);
  }
  if (products === 0) issues.push({ code: 'STRUCTURE_UNRECOGNIZED', locator: 'jsonld:Product' });
  const region = readRegardRegionEvidence(doc);
  const regionStatus = region.verified ? 'verified' : 'REGION_EVIDENCE_UNVERIFIED';
  const selectedCityId = region.verified ? region.townId : null;
  const selectedCityName = region.verified ? region.townName : null;
  return {
    authoritativePaths: { productJsonLd: products > 0, productCount: products },
    selectedDiagnostics: { productId, selectedCityId, selectedCityName, regionStatus },
    issues,
  };
};
