import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLiveReadContext,
  createReadContext,
  dataModeNotice,
  resolveReadContext,
  validateInstant,
} from '../src/domain/read-context.ts';
import {
  latestCaptureVerificationTime,
  resolveFixtureInstant,
  resolveSavedSourceFixtureReadContext,
  resolveSyntheticFixtureReadContext,
} from '../scripts/lib/fixture-time.ts';
import { createOperationalDatabase } from '../scripts/lib/embedded-db.ts';

test('read context validates instants and creates a real-clock live context', () => {
  const context = createReadContext('2026-12-18T22:00:00.000Z', 'synthetic-example');
  assert.equal(context.asOf.toISOString(), '2026-12-18T22:00:00.000Z');
  assert.equal(context.dataMode, 'synthetic-example');
  assert.throws(() => createReadContext('not-a-date', 'live'));
  assert.throws(() => createReadContext(new Date('invalid'), 'live'));
  assert.throws(() => createReadContext('2026-12-18T22:00:00.000Z', 'fixture' as never));
  assert.throws(() => validateInstant(undefined));

  const live = createLiveReadContext(() => new Date('2026-12-19T00:00:00.000Z'));
  assert.equal(live.dataMode, 'live');
  assert.equal(live.asOf.toISOString(), '2026-12-19T00:00:00.000Z');
  assert.equal(dataModeNotice('live'), null);
  assert.match(dataModeNotice('synthetic-example') ?? '', /Synthetic fixture data/);
  assert.match(dataModeNotice('saved-source-example') ?? '', /Saved-source example data/);
  assert.equal(resolveReadContext(undefined).dataMode, 'live');
  assert.throws(
    () => resolveReadContext({ dataMode: 'saved-source-example' }),
    /missing fixture time/,
  );
});

test('synthetic fixture time comes from verifiedAt and never falls back to now', () => {
  const context = resolveSyntheticFixtureReadContext({ verifiedAt: '2026-12-18T22:00:00.000Z' });
  assert.equal(context.asOf.toISOString(), '2026-12-18T22:00:00.000Z');
  assert.equal(context.dataMode, 'synthetic-example');

  assert.throws(() => resolveSyntheticFixtureReadContext({}), /missing fixture time/);
  assert.throws(() => resolveSyntheticFixtureReadContext({ verifiedAt: '' }), /missing fixture time/);
  assert.throws(() => resolveSyntheticFixtureReadContext({ verifiedAt: 'yesterday' }), /invalid fixture time/);
  assert.throws(() => resolveSyntheticFixtureReadContext(null), /missing synthetic fixture feed/);
  assert.throws(() => resolveFixtureInstant(undefined, 'synthetic feed verifiedAt'), /missing fixture time/);
});

test('saved-source fixture time uses the latest capture verification time', () => {
  const captures = [
    { verifiedAt: '2026-12-18T22:15:00.000Z' },
    { verifiedAt: '2026-12-18T22:30:00.000Z' },
    { verifiedAt: '2026-12-18T22:20:00.000Z' },
  ];
  assert.equal(latestCaptureVerificationTime(captures).toISOString(), '2026-12-18T22:30:00.000Z');
  const context = resolveSavedSourceFixtureReadContext(captures);
  assert.equal(context.asOf.toISOString(), '2026-12-18T22:30:00.000Z');
  assert.equal(context.dataMode, 'saved-source-example');
  assert.throws(() => latestCaptureVerificationTime([]), /no captures/);
  assert.throws(() => latestCaptureVerificationTime([{ verifiedAt: 'bad' }]), /invalid fixture time/);
});

test('operational database factory requires an explicit external connection and has no embedded fallback', async () => {
  assert.throws(() => createOperationalDatabase(undefined), /explicit external PostgreSQL connection/);
  assert.throws(() => createOperationalDatabase(''), /explicit external PostgreSQL connection/);
  assert.throws(() => createOperationalDatabase('   '), /explicit external PostgreSQL connection/);
  assert.throws(() => createOperationalDatabase('sqlite://local.db'), /postgres/);
  const target = createOperationalDatabase('postgres://user:pass@db.example:5432/ledger');
  assert.equal(target.url, 'postgres://user:pass@db.example:5432/ledger');
  await target.stop();
});
