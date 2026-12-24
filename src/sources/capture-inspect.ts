import type { InertDocument } from './html-document.js';

export type InspectionScalar = string | number | boolean | null;
export interface InspectionIssue { readonly code: string; readonly locator: string; }
export interface CaptureInspectionInput {
  readonly doc: InertDocument;
  readonly requestKey: string;
  readonly expectedRequest: Readonly<Record<string, unknown>> | null;
}
export interface CaptureInspectionResult {
  readonly authoritativePaths: Readonly<Record<string, InspectionScalar>>;
  readonly selectedDiagnostics: Readonly<Record<string, InspectionScalar>>;
  readonly issues: readonly InspectionIssue[];
}
export type CaptureInspector = (input: CaptureInspectionInput) => CaptureInspectionResult;

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>) : null;
}
export function boundedScalar(value: unknown, max = 128): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  const text = String(value).normalize('NFKC').trim();
  if (!text || text.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return null;
  return text;
}
export function sanitizeInspectionRecord(
  values: Readonly<Record<string, InspectionScalar>>,
): Record<string, InspectionScalar> {
  const out: Record<string, InspectionScalar> = {};
  for (const [rawKey, v] of Object.entries(values)) {
    const key = boundedScalar(rawKey, 64);
    if (key === null || key === '__proto__') continue;
    out[key] = v === null || typeof v === 'boolean' ? v
      : typeof v === 'number' ? (Number.isFinite(v) ? v : null)
      : boundedScalar(v, 128);
  }
  return out;
}
export function sanitizeInspectionIssues(issues: readonly InspectionIssue[]): InspectionIssue[] {
  return issues.map((i) => ({
    code: boundedScalar(i.code, 64) ?? 'UNKNOWN_ISSUE',
    locator: boundedScalar(i.locator, 128) ?? 'document',
  }));
}
export const inspectCaptureGeneric: CaptureInspector = ({ expectedRequest }) => ({
  authoritativePaths: {},
  selectedDiagnostics: { productId: boundedScalar(expectedRequest?.productId, 128) },
  issues: [],
});
