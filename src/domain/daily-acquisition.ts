import type { ReviewedRequiredRequest } from './reviewed-config.js';

export interface HttpMeta {
  status: number;
  finalUrl: string;
  retryAfter: string | null;
  mediaType: string | null;
}

export type WireResult =
  | ({ kind: 'response'; bytes: Uint8Array } & HttpMeta)
  | ({ kind: 'http_status'; bytesRead: number } & HttpMeta)
  | {
      kind: 'transport_error';
      code: 'DNS' | 'CONNECT' | 'TLS' | 'TIMEOUT' | 'RESET' | 'ABORTED';
      bytesRead: number | null;
      status?: number | null;
      retryable?: boolean;
    }
  | {
      kind: 'invalid_response';
      code:
        | 'TOO_LARGE'
        | 'UNSAFE_REDIRECT'
        | 'INVALID_BODY'
        | 'TRUNCATED_BODY'
        | 'UNSUPPORTED_MEDIA'
        | 'UNSUPPORTED_CHARSET';
      status: number | null;
      bytesRead: number | null;
      retryAfter?: string | null;
    };

export interface DispatchInput {
  request: Readonly<ReviewedRequiredRequest>;
  contextId: string;
  ordinal: number;
  timeoutMs: number;
  maxBytes: number;
  signal: AbortSignal;
}

export interface Acquisition {
  dispatch(input: DispatchInput): Promise<WireResult>;
}

export interface Reservation {
  reservationId: string;
  runId: string;
  requestKey: string;
  origin: string;
  ordinal: number;
  reservedAt: Date;
  closesAt: Date;
}

export type DispatchStop = {
  kind: 'stop';
  reasonCode: string;
  retryable: boolean;
  retryAfterAt: Date | null;
};

export type DispatchDecision = { kind: 'send'; reservation: Reservation } | DispatchStop;

export interface Budget {
  allowed: boolean;
  reasonCode: string | null;
  unitsRemaining: number;
  nextAllowedAt: Date | null;
  earliestCompleteAt: Date | null;
}
