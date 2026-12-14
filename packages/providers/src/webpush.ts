// oxlint-disable-next-line typescript/triple-slash-reference -- web-push 4 ships no types; the declarations live next to this file
/// <reference path="./web-push.d.ts" />
import { generateRequestDetails } from "web-push";
import { ProviderError, describeNetworkError, parseRetryAfter, urlHost } from "./http";
import type { DeliveryErrorCode } from "./errors";
import type { FetchLike } from "./types";

export interface WebPushConfig {
  /** VAPID key pair (base64url, as `web-push generate-vapid-keys` prints them). */
  publicKey: string;
  privateKey: string;
  /** VAPID contact: a mailto: or https: URL the push services can reach the operator at. */
  subject: string;
  /** Seconds a push service keeps an undelivered notification (default 24 hours). */
  ttlSeconds?: number;
  fetch?: FetchLike;
}

export type PushUrgency = "very-low" | "low" | "normal" | "high";

/** One push to one device (browser push subscription). */
export interface PushMessage {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  /** Encrypted to the device; at most ~3 KB of JSON is safe on every push service. */
  payload: string;
  urgency?: PushUrgency;
  /** Push-service-side collapse key (base64url, at most 32 characters): a newer push with the same topic replaces an undelivered one. */
  topic?: string;
  ttlSeconds?: number;
}

/**
 * sent: the push service accepted it. gone: the subscription no longer exists (404/410) and the device should be
 * removed. Any other failure is thrown as a ProviderError.
 */
export type PushSendResult = { status: "sent"; providerMessageId: string | null; httpStatus: number } | { status: "gone"; httpStatus: number };

export interface PushProvider {
  readonly name: "webpush";
  /** VAPID public key the browser subscribes with (applicationServerKey). */
  readonly publicKey: string;
  send(message: PushMessage): Promise<PushSendResult>;
}

/** Longest payload RelayBoss sends: 4096 bytes is the Web Push limit after encryption overhead. */
export const PUSH_MAX_PAYLOAD_BYTES = 3_800;

function classifyPushStatus(status: number): DeliveryErrorCode {
  if (status === 401 || status === 403) return "provider_auth_failed";
  if (status === 413) return "content_rejected";
  if (status === 429) return "provider_rate_limited";
  if (status === 408 || status >= 500) return "provider_unavailable";
  if (status === 400) return "provider_bad_request";
  return "unknown_provider_error";
}

/** Base64url-decoded length of a key, or -1 when it is not base64url. */
export function base64UrlBytes(value: string): number {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return -1;
  return Buffer.from(value, "base64url").length;
}

/** Check a VAPID key pair's shape (65-byte uncompressed P-256 public key, 32-byte private key). */
export function vapidKeyProblem(publicKey: string, privateKey: string): string | null {
  if (base64UrlBytes(publicKey) !== 65) return "VAPID_PUBLIC_KEY is not a base64url P-256 public key (65 bytes)";
  if (base64UrlBytes(privateKey) !== 32) return "VAPID_PRIVATE_KEY is not a base64url P-256 private key (32 bytes)";
  return null;
}

/**
 * Web Push with VAPID (RFC 8030/8291/8292), payloads encrypted with aes128gcm by the `web-push` library. Works
 * with every browser push service (Google FCM, Apple, Mozilla, Microsoft). The request is built by the library and
 * sent with fetch, so failures are reported like every other provider's.
 */
export class WebPushProvider implements PushProvider {
  readonly name = "webpush" as const;
  readonly publicKey: string;
  private readonly fetchFn: FetchLike;

  constructor(private readonly config: WebPushConfig) {
    this.publicKey = config.publicKey;
    this.fetchFn = config.fetch ?? fetch;
  }

  async send(message: PushMessage): Promise<PushSendResult> {
    if (Buffer.byteLength(message.payload) > PUSH_MAX_PAYLOAD_BYTES) {
      throw new ProviderError(this.name, `payload is ${Buffer.byteLength(message.payload)} bytes`, {
        kind: "content_rejected",
        reason: `The push notification is larger than ${PUSH_MAX_PAYLOAD_BYTES} bytes.`,
      });
    }
    const details = generateRequestDetails({ endpoint: message.endpoint, keys: message.keys }, message.payload, {
      vapidDetails: { subject: this.config.subject, publicKey: this.config.publicKey, privateKey: this.config.privateKey },
      TTL: message.ttlSeconds ?? this.config.ttlSeconds ?? 86_400,
      urgency: message.urgency ?? "normal",
      ...(message.topic ? { topic: message.topic } : {}),
      contentEncoding: "aes128gcm",
    });
    const host = urlHost(details.endpoint);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(details.headers)) headers[k] = String(v);
    let res: Response;
    try {
      res = await this.fetchFn(details.endpoint, {
        method: details.method,
        headers,
        body: details.body ? new Uint8Array(details.body) : null,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new ProviderError(this.name, `send ${host}: ${describeNetworkError(err)}`, {
        kind: "provider_unavailable",
        reason: "The push service could not be reached (network error or timeout); RelayBoss retries later.",
        host,
        operation: "send",
        cause: err,
      });
    }
    const text = await res.text().catch(() => "");
    if (res.status === 404 || res.status === 410) return { status: "gone", httpStatus: res.status };
    if (!res.ok) {
      throw new ProviderError(this.name, `send ${host}: HTTP ${res.status}${text ? ` ${text.slice(0, 200)}` : ""}`, {
        kind: classifyPushStatus(res.status),
        status: res.status,
        host,
        operation: "send",
        retryAfterSeconds: res.status === 429 ? parseRetryAfter(res.headers.get("retry-after")) : undefined,
        body: text || null,
      });
    }
    // Push services answer 201 with the message's URL in Location (FCM, Mozilla); Apple gives an apns-id header.
    const id = res.headers.get("location") ?? res.headers.get("apns-id");
    return { status: "sent", providerMessageId: id, httpStatus: res.status };
  }
}
