export const DATA_MODES = ['live', 'synthetic-example', 'saved-source-example'] as const;
export type DataMode = (typeof DATA_MODES)[number];

export interface ReadContext {
  asOf: Date;
  dataMode: DataMode;
}

export interface ReadContextLike {
  asOf?: Date | string;
  dataMode?: DataMode;
}

export function isDataMode(value: unknown): value is DataMode {
  return typeof value === 'string' && (DATA_MODES as readonly string[]).includes(value);
}

export function validateInstant(value: unknown, label = 'asOf'): Date {
  if (!(value instanceof Date) && typeof value !== 'string') {
    throw new Error(`invalid ${label}: missing instant`);
  }
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`invalid ${label}: ${String(value)}`);
  }
  return date;
}

export function createReadContext(asOf: Date | string, dataMode: DataMode): ReadContext {
  if (!isDataMode(dataMode)) {
    throw new Error(`invalid data mode: ${String(dataMode)}`);
  }
  return { asOf: validateInstant(asOf, 'read context asOf'), dataMode };
}

/** Production default: resolve real UTC now once for this context. */
export function createLiveReadContext(now: () => Date = () => new Date()): ReadContext {
  return { asOf: validateInstant(now(), 'live clock instant'), dataMode: 'live' };
}

export function resolveReadContext(
  input:
    | ReadContext
    | ReadContextLike
    | string
    | Date
    | undefined,
  fallbackMode: DataMode = 'live',
): ReadContext {
  if (input === undefined) return createLiveReadContext();
  if (input instanceof Date || typeof input === 'string') {
    return createReadContext(input, fallbackMode);
  }
  const mode = input.dataMode ?? fallbackMode;
  if (input.asOf === undefined) {
    if (isDataMode(mode) && mode === 'live') return createLiveReadContext();
    throw new Error(`missing fixture time: dataMode '${String(mode)}' requires an explicit asOf instant`);
  }
  return createReadContext(input.asOf, mode);
}

export function dataModeLabel(mode: DataMode): string {
  switch (mode) {
    case 'live':
      return 'Live observations';
    case 'synthetic-example':
      return 'Synthetic example';
    case 'saved-source-example':
      return 'Saved-source example';
  }
}

export function dataModeNotice(mode: DataMode): string | null {
  switch (mode) {
    case 'live':
      return null;
    case 'synthetic-example':
      return 'Synthetic fixture data — not live market offers.';
    case 'saved-source-example':
      return 'Saved-source example data — captured fixture snapshots, not live market offers.';
  }
}
