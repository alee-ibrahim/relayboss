import type { FetchLike } from "./types";

export interface ProviderErrorOptions {
  status?: number;
  /** Worth retrying later (rate limit, timeout, 5xx). */
  retryable?: boolean;
  retryAfterSeconds?: number;
  code?: string | number;
  body?: unknown;
}

export class ProviderError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly code?: string | number;
  readonly body?: unknown;

  constructor(
    readonly provider: string,
    message: string,
    opts: ProviderErrorOptions = {},
  ) {
    super(`${provider}: ${message}`);
    this.name = "ProviderError";
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.code = opts.code;
    this.body = opts.body;
  }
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

/**
 * fetch + JSON parsing + uniform errors. 429, 408 and 5xx are retryable;
 * other 4xx are permanent. `describe` pulls a readable message from an error body.
 */
export async function requestJson<T>(
  provider: string,
  fetchFn: FetchLike,
  url: string,
  init: RequestInit & { timeoutMs?: number },
  describe: (body: unknown) => { message?: string; code?: string | number; retryAfter?: unknown } = () => ({}),
): Promise<T> {
  const { timeoutMs = 30_000, ...rest } = init;
  let res: Response;
  try {
    res = await fetchFn(url, { ...rest, signal: rest.signal ?? AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new ProviderError(provider, `request failed: ${(err as Error).message}`, { retryable: true });
  }
  const body = await readBody(res);
  if (!res.ok) {
    const info = describe(body);
    const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
    throw new ProviderError(provider, info.message ?? `HTTP ${res.status}`, {
      status: res.status,
      retryable,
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
