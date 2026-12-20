import { performance } from 'node:perf_hooks';
import { canonicalJson, type ReviewedConfig, type ReviewedSourceKey } from './reviewed-config.js';
import type { Acquisition, DispatchInput, WireResult } from './daily-acquisition.js';

export interface FetchBoundedLimits {
  timeoutMs: number;
  maxBytes: number;
}

function normalizeHeaderValue(headers: Headers, name: string): string | null {
  const value = headers.get(name);
  return value === null ? null : value.trim();
}

function parseContentType(value: string | null): {
  mediaType: string | null;
  charsetOk: boolean;
  unambiguous: boolean;
} {
  if (value === null) return { mediaType: null, charsetOk: false, unambiguous: false };
  if (value.includes(',')) return { mediaType: null, charsetOk: false, unambiguous: false };
  const parts = value.split(';');
  const essence = parts[0]?.trim().toLowerCase() ?? '';
  if (essence.length === 0) return { mediaType: null, charsetOk: false, unambiguous: false };
  const charsets: string[] = [];
  for (const raw of parts.slice(1)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const match = /^([a-zA-Z0-9!#$&^_.+-]+)\s*=\s*(?:"([^"]*)"|([^;\s]*))$/.exec(trimmed);
    if (!match) return { mediaType: essence, charsetOk: false, unambiguous: false };
    if (match[1]!.toLowerCase() === 'charset') {
      charsets.push((match[2] ?? match[3] ?? '').trim().toLowerCase());
    }
  }
  if (charsets.length > 1 && new Set(charsets).size > 1) {
    return { mediaType: essence, charsetOk: false, unambiguous: false };
  }
  if (charsets.length > 0) {
    const charset = charsets[0]!;
    if (charset !== 'utf-8' && charset !== 'utf8') {
      return { mediaType: essence, charsetOk: false, unambiguous: true };
    }
  }
  return { mediaType: essence, charsetOk: true, unambiguous: true };
}

function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current && typeof current === 'object') {
      const record = current as { code?: unknown; name?: unknown; cause?: unknown; message?: unknown };
      if (typeof record.code === 'string') codes.push(record.code.toUpperCase());
      if (typeof record.name === 'string') codes.push(record.name);
      if (typeof record.message === 'string') {
        const codeMatch = /\b([A-Z][A-Z0-9_]{2,})\b/.exec(record.message);
        if (codeMatch?.[1]) codes.push(codeMatch[1]);
      }
      current = record.cause;
    } else break;
  }
  return codes;
}

function classifyTransportError(error: unknown, timedOut: boolean, callerAborted: boolean): WireResult {
  if (timedOut) return { kind: 'transport_error', code: 'TIMEOUT', bytesRead: null, retryable: true };
  if (callerAborted) return { kind: 'transport_error', code: 'ABORTED', bytesRead: null, retryable: false };
  const codes = errorCodes(error);
  if (codes.some((code) => code.includes('CERT') || code.includes('TLS') || code.includes('SSL'))) {
    return { kind: 'transport_error', code: 'TLS', bytesRead: null, retryable: false };
  }
  if (codes.some((code) => code === 'EAI_AGAIN' || code.includes('TIMEOUT'))) {
    return { kind: 'transport_error', code: 'DNS', bytesRead: null, retryable: true };
  }
  if (codes.some((code) => code === 'ENOTFOUND' || code === 'EAI_NONAME')) {
    return { kind: 'transport_error', code: 'DNS', bytesRead: null, retryable: false };
  }
  if (codes.some((code) => code.includes('ECONNRESET') || code === 'UND_ERR_SOCKET' || code.includes('EPIPE'))) {
    return { kind: 'transport_error', code: 'RESET', bytesRead: null, retryable: true };
  }
  if (codes.some((code) => code.includes('ECONNREFUSED') || code.includes('ECONNABORTED') || code === 'CONNECT')) {
    return { kind: 'transport_error', code: 'CONNECT', bytesRead: null, retryable: true };
  }
  return { kind: 'transport_error', code: 'CONNECT', bytesRead: null, retryable: false };
}

async function cancelQuietly(response: Response, reader?: ReadableStreamDefaultReader<Uint8Array> | null): Promise<void> {
  if (reader) await reader.cancel().catch(() => {});
  await response.body?.cancel().catch(() => {});
}

/**
 * Inert bounded Fetch mechanics with no store-specific policy. It never follows redirects,
 * never retries, and treats one invocation as one caller-owned request.
 */
export async function fetchBounded(
  url: string,
  init: RequestInit,
  limits: FetchBoundedLimits,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<WireResult> {
  if (!Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs <= 0) {
    return { kind: 'invalid_response', code: 'INVALID_BODY', status: null, bytesRead: null };
  }
  if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes <= 0) {
    return { kind: 'invalid_response', code: 'TOO_LARGE', status: null, bytesRead: null };
  }
  const callerSignal = init.signal;
  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = callerSignal?.aborted === true;
  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      return { kind: 'transport_error', code: 'ABORTED', bytesRead: null, retryable: false };
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const started = performance.now();
  const deadline = started + limits.timeoutMs;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limits.timeoutMs);

  let response: Response;
  try {
    try {
      response = await fetchImpl(url, {
        ...init,
        method: init.method ?? 'GET',
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      return classifyTransportError(error, timedOut || performance.now() >= deadline, callerAborted);
    }
    if (callerSignal?.aborted) {
      await cancelQuietly(response);
      return { kind: 'transport_error', code: 'ABORTED', bytesRead: null, retryable: false };
    }
    const status = response.status;
    const retryAfter = normalizeHeaderValue(response.headers, 'retry-after');
    const contentType = parseContentType(normalizeHeaderValue(response.headers, 'content-type'));
    const finalUrl = response.url || url;
    if (status >= 300 && status < 400) {
      await cancelQuietly(response);
      return { kind: 'invalid_response', code: 'UNSAFE_REDIRECT', status, bytesRead: 0, retryAfter };
    }
    if (response.redirected || finalUrl !== url) {
      await cancelQuietly(response);
      return { kind: 'invalid_response', code: 'UNSAFE_REDIRECT', status, bytesRead: 0, retryAfter };
    }
    if (status !== 200) {
      await cancelQuietly(response);
      return {
        kind: 'http_status',
        status,
        finalUrl: url,
        retryAfter,
        mediaType: contentType.mediaType,
        bytesRead: 0,
      };
    }
    if (!contentType.unambiguous) {
      await cancelQuietly(response);
      return { kind: 'invalid_response', code: 'UNSUPPORTED_MEDIA', status, bytesRead: 0 };
    }
    if (contentType.mediaType !== 'text/html') {
      await cancelQuietly(response);
      return { kind: 'invalid_response', code: 'UNSUPPORTED_MEDIA', status, bytesRead: 0 };
    }
    if (!contentType.charsetOk) {
      await cancelQuietly(response);
      return { kind: 'invalid_response', code: 'UNSUPPORTED_CHARSET', status, bytesRead: 0 };
    }
    const contentEncoding = normalizeHeaderValue(response.headers, 'content-encoding')?.toLowerCase() ?? '';
    if (contentEncoding && !['identity', 'gzip', 'deflate', 'br'].includes(contentEncoding)) {
      await cancelQuietly(response);
      return { kind: 'invalid_response', code: 'UNSUPPORTED_MEDIA', status, bytesRead: 0 };
    }
    const contentLengthRaw = normalizeHeaderValue(response.headers, 'content-length');
    let declared: bigint | null = null;
    if (contentLengthRaw !== null) {
      if (!/^\d+$/.test(contentLengthRaw)) {
        await cancelQuietly(response);
        return { kind: 'invalid_response', code: 'INVALID_BODY', status, bytesRead: 0 };
      }
      declared = BigInt(contentLengthRaw);
      if ((contentEncoding === '' || contentEncoding === 'identity') && declared > BigInt(limits.maxBytes)) {
        await cancelQuietly(response);
        return { kind: 'invalid_response', code: 'TOO_LARGE', status, bytesRead: 0 };
      }
    }
    if (!response.body) {
      return { kind: 'invalid_response', code: 'INVALID_BODY', status, bytesRead: 300 };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        let item: ReadableStreamReadResult<Uint8Array>;
        try {
          item = await reader.read();
        } catch (error) {
          if (timedOut || performance.now() >= deadline) {
            return { kind: 'transport_error', code: 'TIMEOUT', bytesRead: total, retryable: true };
          }
          if (callerAborted || callerSignal?.aborted) {
            return { kind: 'transport_error', code: 'ABORTED', bytesRead: total, retryable: false };
          }
          return classifyTransportError(error, false, false);
        }
        if (item.done) break;
        const value = item.value;
        if (!value || value.byteLength === 0) continue;
        if (value.byteLength > limits.maxBytes - total) {
          controller.abort();
          await cancelQuietly(response, reader);
          return {
            kind: 'invalid_response',
            code: 'TOO_LARGE',
            status,
            bytesRead: total + value.byteLength,
          };
        }
        total += value.byteLength;
        chunks.push(value);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be closed/cancelled.
      }
    }
    if (timedOut || performance.now() >= deadline) {
      controller.abort();
      return { kind: 'transport_error', code: 'TIMEOUT', bytesRead: total, retryable: true };
    }
    if (callerAborted || callerSignal?.aborted) {
      return { kind: 'transport_error', code: 'ABORTED', bytesRead: total, retryable: false };
    }
    if (total === 0) return { kind: 'invalid_response', code: 'INVALID_BODY', status, bytesRead: 0 };
    if ((contentEncoding === '' || contentEncoding === 'identity') && declared !== null && declared !== BigInt(total)) {
      return { kind: 'invalid_response', code: 'TRUNCATED_BODY', status, bytesRead: total };
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      kind: 'response',
      status,
      finalUrl: url,
      bytes,
      retryAfter: null,
      mediaType: 'text/html',
    };
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}

const LIVE_USER_AGENT = 'gpu-price-ledger/0.2 (public product watchlist; daily research collector)';

export interface LiveRequestBinding {
  sourceKey: ReviewedSourceKey;
  request: {
    key: string;
    url: string;
    purpose: 'product' | 'index' | 'feed';
    origin: string;
    productId: string;
    mpn: string;
    boardSlug: string;
    configSlug: string;
    sellerKey: string;
    requestContextId: string;
  };
}

export function buildLiveRequestMap(config: ReviewedConfig): Map<string, LiveRequestBinding> {
  const map = new Map<string, LiveRequestBinding>();
  for (const sourceKey of Object.keys(config.sources) as ReviewedSourceKey[]) {
    const { boundary } = config.boundary(sourceKey);
    for (const request of boundary.expectedRequests) {
      if (map.has(request.key)) {
        throw new Error('CONFIG_DRIFT: duplicate reviewed request key across live sources');
      }
      map.set(request.key, { sourceKey, request });
    }
  }
  return map;
}

/**
 * Production network composition: one call, fresh headers, exact reviewed map, no hidden switches.
 * Loopback mechanics tests may call fetchBounded directly; the CLI never exposes a fetch override.
 */
export function createLiveAcquisition(
  config: ReviewedConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
): Acquisition {
  if (process.env.NODE_USE_ENV_PROXY && process.env.NODE_USE_ENV_PROXY !== '0') {
    throw new Error('ENV_PROXY_REFUSED: environment-enabled proxy routing is refused for live collection');
  }
  const requestMap = buildLiveRequestMap(config);
  return {
    async dispatch(input: DispatchInput): Promise<WireResult> {
      const binding = requestMap.get(input.request.key);
      if (!binding) throw new Error('UNREVIEWED_REQUEST: request key is not in the reviewed live map');
      if (
        input.contextId !== binding.request.requestContextId ||
        canonicalJson(input.request) !== canonicalJson(binding.request)
      ) {
        throw new Error('REVIEWED_REQUEST_MISMATCH: request does not match the independent canonical map');
      }
      const descriptor = config.descriptor;
      const recipe = descriptor.requestContexts[binding.sourceKey];
      const sourceConfig = config.sources[binding.sourceKey];
      if (!recipe || !sourceConfig) {
        throw new Error('CONFIG_DRIFT: live request source is not in the selected deployment');
      }
      if (
        binding.request.requestContextId !== recipe.id ||
        binding.request.origin !== new URL(sourceConfig.homepage).origin
      ) {
        throw new Error('CONFIG_DRIFT: reviewed context/origin mapping mismatch');
      }
      const headers: Record<string, string> = {
        'User-Agent': LIVE_USER_AGENT,
        Accept: 'text/html',
        'Accept-Language': descriptor.liveLanguageHeader,
        'Accept-Encoding': 'identity',
      };
      for (const [name, value] of Object.entries(recipe.headers)) {
        headers[name] = value;
      }
      if (binding.sourceKey === 'citilink') {
        if (
          binding.request.origin !== 'https://www.citilink.ru' ||
          binding.request.requestContextId !== 'citilink-msk_cl-v1'
        ) {
          throw new Error('CONFIG_DRIFT: Citilink context/header mapping mismatch');
        }
      } else if (binding.sourceKey === 'regard') {
        if (binding.request.origin !== 'https://www.regard.ru') {
          throw new Error('CONFIG_DRIFT: Regard origin mismatch');
        }
      }
      return fetchBounded(
        binding.request.url,
        {
          method: 'GET',
          headers,
          redirect: 'manual',
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          signal: input.signal,
        },
        { timeoutMs: input.timeoutMs, maxBytes: input.maxBytes },
        fetchImpl,
      );
    },
  };
}
