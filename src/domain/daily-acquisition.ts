import type { ReviewedRequiredRequest } from './reviewed-config.js';

export type WireResult =
  | {
      kind: 'response';
      status: number;
      finalUrl: string;
      bytes: Uint8Array;
      retryAfter: string | null;
      mediaType: string | null;
    }
  | {
      kind: 'transport_error';
      code: 'DNS' | 'CONNECT' | 'TLS' | 'TIMEOUT' | 'RESET' | 'ABORTED';
      bytesRead: number | null;
    }
  | {
      kind: 'invalid_response';
      code: 'TOO_LARGE' | 'UNSAFE_REDIRECT' | 'INVALID_BODY' | 'UNSUPPORTED_MEDIA';
      status: number | null;
      bytesRead: number | null;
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
