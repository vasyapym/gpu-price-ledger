export type ReadErrorCode =
  | 'INVALID_QUERY'
  | 'INVALID_DATE'
  | 'INVALID_RANGE'
  | 'MARKET_NOT_FOUND'
  | 'CONFIG_NOT_FOUND'
  | 'READ_UNAVAILABLE'
  | 'READ_INCONSISTENT'
  | 'INTERNAL_ERROR';

const STATUS_BY_CODE: Record<ReadErrorCode, number> = {
  INVALID_QUERY: 400,
  INVALID_DATE: 400,
  INVALID_RANGE: 400,
  MARKET_NOT_FOUND: 404,
  CONFIG_NOT_FOUND: 404,
  READ_UNAVAILABLE: 503,
  READ_INCONSISTENT: 503,
  INTERNAL_ERROR: 500,
};

export class ReadError extends Error {
  readonly code: ReadErrorCode;
  readonly status: number;
  constructor(code: ReadErrorCode, message: string) {
    super(message);
    this.name = 'ReadError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
  }
}

export function readError(code: ReadErrorCode, message: string): ReadError {
  return new ReadError(code, message);
}
