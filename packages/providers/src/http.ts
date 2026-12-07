import { classifyHttpStatus, deliveryError, type DeliveryError, type DeliveryErrorCode } from "./errors";
import type { FetchLike } from "./types";

export interface ProviderErrorOptions {
  status?: number;
  /** Normalized error. Default: derived from the HTTP status. */
  kind?: DeliveryErrorCode;
  /** Plain-language reason; default: the code's catalogue reason. */
  reason?: string;
  /** Override the catalogue's retryable flag. */
  retryable?: boolean;
  retryAfterSeconds?: number;
  code?: string | number;
  body?: unknown;
}

export class ProviderError extends Error {
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  /** The provider's own error code. */
  readonly code?: string | number;
  readonly body?: unknown;
  /** The failure in RelayBoss terms (stable code, retryable, plain reason). */
  readonly error: DeliveryError;

  constructor(
    readonly provider: string,
    message: string,
    opts: ProviderErrorOptions = {},
  ) {
    super(`${provider}: ${message}`);
    this.name = "ProviderError";
    this.status = opts.status;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.code = opts.code;
    this.body = opts.body;
    this.error = deliveryError(opts.kind ?? classifyHttpStatus(opts.status), {
      reason: opts.reason,
      retryable: opts.retryable,
      provider_code: opts.code ?? null,
      provider_message: message,
    });
  }

  /** Worth retrying later (rate limit, timeout, 5xx). */
  get retryable(): boolean {
    return this.error.retryable;
  }
}

/**
 * A 2xx response that lacks what it should carry (usually the message id). The request reached the provider and
 * may have been sent, so this is never an outage and never retryable: a retry could deliver the message twice.
 */
export function malformedResponse(provider: string, message: string, body: unknown, reason?: string): ProviderError {
  return new ProviderError(provider, message, {
    kind: "unknown_provider_error",
    retryable: false,
    reason: reason ?? "The provider accepted the request but its response had no message id; RelayBoss does not retry, to avoid sending twice.",
    body,
  });
}

export function parseRetryAfter(header: string | null, bodyValue?: unknown): number | undefined {
  if (typeof bodyValue === "number" && Number.isFinite(bodyValue)) return bodyValue;
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds;
  const date = Date.parse(header);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** What a provider's error body says, in RelayBoss terms. */
export interface ErrorDescription {
  message?: string;
  code?: string | number;
  retryAfter?: unknown;
  /** Normalized code; default: derived from the HTTP status. */
  kind?: DeliveryErrorCode;
  /** Specific plain-language reason. */
  reason?: string;
  /** Override the catalogue's retryable flag for this case. */
  retryable?: boolean;
}

export type Describe = (body: unknown, status: number) => ErrorDescription;

/**
 * fetch + JSON parsing + uniform errors. Network errors, 408, 429 and 5xx are retryable unless the provider's
 * `describe` maps the body to a permanent error. `describe` pulls the message, code and normalized kind from a body.
 */
export async function requestJson<T>(
  provider: string,
  fetchFn: FetchLike,
  url: string,
  init: RequestInit & { timeoutMs?: number },
  describe: Describe = () => ({}),
): Promise<T> {
  const { timeoutMs = 30_000, ...rest } = init;
  let res: Response;
  try {
    res = await fetchFn(url, { ...rest, signal: rest.signal ?? AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new ProviderError(provider, `request failed: ${(err as Error).message}`, {
      kind: "provider_unavailable",
      reason: "The provider could not be reached (network error or timeout); RelayBoss retries later.",
    });
  }
  const body = await readBody(res);
  if (!res.ok) {
    const info = describe(body, res.status);
    throw new ProviderError(provider, info.message ?? `HTTP ${res.status}`, {
      status: res.status,
      kind: info.kind,
      reason: info.reason,
      retryable: info.retryable,
      retryAfterSeconds: res.status === 429 ? parseRetryAfter(res.headers.get("retry-after"), info.retryAfter) : undefined,
      code: info.code,
      body,
    });
  }
  return body as T;
}

export function toBase64(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}
