import { createReadContext, type ReadContext } from '../../src/domain/read-context.ts';

/** Shared verification timestamp for the checked-in saved-source capture fixtures. */
export const SAVED_SOURCE_FIXTURE_VERIFIED_AT = '2026-12-18T22:30:00.000Z';

export function resolveFixtureInstant(value: unknown, label: string): Date {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`missing fixture time: ${label}`);
  }
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) {
    throw new Error(`invalid fixture time: ${label}=${JSON.stringify(value)}`);
  }
  return new Date(timestamp);
}

export function resolveSyntheticFixtureReadContext(
  feed: { verifiedAt?: unknown } | null | undefined,
): ReadContext {
  if (!feed || typeof feed !== 'object') {
    throw new Error('missing synthetic fixture feed');
  }
  return createReadContext(
    resolveFixtureInstant(feed.verifiedAt, 'synthetic feed verifiedAt'),
    'synthetic-example',
  );
}

export function latestCaptureVerificationTime(
  captures: ReadonlyArray<{ verifiedAt?: unknown }>,
): Date {
  if (captures.length === 0) {
    throw new Error('saved-source fixture has no captures');
  }
  let latest = Number.NEGATIVE_INFINITY;
  for (const [index, capture] of captures.entries()) {
    const timestamp = resolveFixtureInstant(capture.verifiedAt, `capture[${index}] verifiedAt`).getTime();
    if (timestamp > latest) latest = timestamp;
  }
  return new Date(latest);
}

export function resolveSavedSourceFixtureReadContext(
  captures: ReadonlyArray<{ verifiedAt?: unknown }>,
): ReadContext {
  return createReadContext(latestCaptureVerificationTime(captures), 'saved-source-example');
}
