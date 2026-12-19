export class DailyError extends Error {
  readonly code: string;
  readonly info: Record<string, unknown>;
  constructor(code: string, message?: string, info: Record<string, unknown> = {}) {
    super(message ?? code);
    this.name = 'DailyError';
    this.code = code;
    this.info = info;
  }
}
