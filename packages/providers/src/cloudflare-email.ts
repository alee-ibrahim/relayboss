import { deliveryError, type DeliveryErrorCode } from "./errors";
import { malformedResponse, ProviderError, requestJson, toBase64, type ErrorDescription } from "./http";
import type { EmailMessage, EmailProvider, FetchLike, SendResult } from "./types";

export interface CloudflareEmailConfig {
  accountId: string;
  apiToken: string;
  apiBase?: string;
  fetch?: FetchLike;
}

/** Cloudflare caps the whole message (including base64 attachments) at 25 MiB. */
export const CLOUDFLARE_EMAIL_MAX_BYTES = 25 * 1024 * 1024;

interface SendResponse {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result?: {
    message_id?: string;
    delivered?: string[];
    permanent_bounces?: string[];
    queued?: string[];
    suppressed_recipients?: string[];
  } | null;
}

/** Cloudflare Email Sending error codes (https://developers.cloudflare.com/email-service/api/send-emails/rest-api/). */
const CLOUDFLARE_CODES: Record<number, { kind: DeliveryErrorCode; reason?: string; retryable?: boolean }> = {
  10001: { kind: "provider_bad_request" },
  10200: { kind: "attachment_too_large", reason: "The email with its attachments is over Cloudflare's 25 MiB limit." },
  10201: { kind: "provider_bad_request" },
  10202: { kind: "content_rejected", reason: "Cloudflare rejected the email content as invalid." },
  10205: { kind: "recipient_suppressed", reason: "The recipient (or sender) is on Cloudflare's suppression list." },
  10101: { kind: "provider_auth_failed", reason: "Cloudflare rejected the API token." },
  10103: { kind: "provider_auth_failed", reason: "The Cloudflare API token is the wrong type for Email Sending." },
  10102: { kind: "provider_auth_failed", reason: "The Cloudflare API token lacks the Email Sending permission." },
  10105: { kind: "provider_account_restricted", reason: "The Cloudflare account is not entitled to Email Sending." },
  10203: { kind: "provider_account_restricted", reason: "Email Sending is disabled for this zone or account." },
  10204: { kind: "sender_not_approved", reason: "The sender domain is not set up for Cloudflare Email Sending." },
  10207: { kind: "provider_account_restricted", reason: "Cloudflare paused Email Sending for this account." },
  10208: { kind: "recipient_invalid", reason: "The Cloudflare plan only allows sending to verified destination addresses." },
  10000: { kind: "provider_bad_request" },
  10206: { kind: "provider_not_configured", reason: "Cloudflare Email Sending setup is still in progress; RelayBoss retries later.", retryable: true },
  10004: { kind: "provider_rate_limited" },
  10002: { kind: "provider_unavailable" },
  10003: { kind: "provider_bad_request" },
  10100: { kind: "provider_unavailable" },
};

export function describeCloudflareError(body: unknown, _status: number): ErrorDescription {
  const e = (body as SendResponse | null)?.errors?.[0];
  const hit = e?.code !== undefined ? CLOUDFLARE_CODES[e.code] : undefined;
  return { message: e?.message, code: e?.code, kind: hit?.kind, reason: hit?.reason, retryable: hit?.retryable };
}

export function estimateEmailBytes(message: EmailMessage): number {
  const b64 = (n: number) => Math.ceil(n / 3) * 4;
  const attachments = (message.attachments ?? []).reduce((sum, a) => sum + b64(a.size) + a.filename.length + 64, 0);
  const text = Buffer.byteLength(message.text) + Buffer.byteLength(message.html ?? "") + Buffer.byteLength(message.subject);
  return attachments + text + 2048;
}

/**
 * Cloudflare Email Service, REST API:
 * POST https://api.cloudflare.com/client/v4/accounts/{account_id}/email/sending/send
 * (Bearer API token with Email Sending permission).
 */
export class CloudflareEmailProvider implements EmailProvider {
  readonly name = "cloudflare-email";
  private readonly fetchFn: FetchLike;
  private readonly url: string;

  constructor(private readonly config: CloudflareEmailConfig) {
    this.fetchFn = config.fetch ?? fetch;
    const base = config.apiBase ?? "https://api.cloudflare.com/client/v4";
    this.url = `${base}/accounts/${encodeURIComponent(config.accountId)}/email/sending/send`;
  }

  async send(message: EmailMessage): Promise<SendResult> {
    if (estimateEmailBytes(message) > CLOUDFLARE_EMAIL_MAX_BYTES) {
      throw new ProviderError(this.name, "message exceeds the 25 MiB limit", {
        code: "too_big",
        kind: "attachment_too_large",
        reason: "The email with its attachments is over Cloudflare's 25 MiB limit.",
      });
    }
    const res = await requestJson<SendResponse>(
      this.name,
      this.fetchFn,
      this.url,
      {
        operation: "send",
        method: "POST",
        headers: { authorization: `Bearer ${this.config.apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          to: message.to,
          from: message.fromName ? { address: message.from, name: message.fromName } : message.from,
          ...(message.replyTo ? { reply_to: message.replyTo } : {}),
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
          ...(message.attachments?.length
            ? {
                attachments: message.attachments.map((a) => ({
                  content: toBase64(a.data),
                  filename: a.filename,
                  type: a.contentType,
                  disposition: "attachment",
                })),
              }
            : {}),
        }),
        timeoutMs: 60_000,
      },
      describeCloudflareError,
    );
    const r = res.result;
    // success without a message id is a malformed response: the email may have gone out, so never retry it.
    if (res.success && !r?.message_id) throw malformedResponse(this.name, "response has no message id", res);
    if (!res.success || !r?.message_id) {
      const info = describeCloudflareError(res, 200);
      throw new ProviderError(this.name, info.message ?? "send failed", {
        kind: info.kind ?? "unknown_provider_error",
        reason: info.reason,
        code: info.code,
        body: res,
      });
    }
    const to = message.to.toLowerCase();
    const has = (list?: string[]) => (list ?? []).some((x) => x.toLowerCase() === to);
    if (has(r.permanent_bounces)) {
      return {
        providerMessageId: r.message_id,
        status: "failed",
        error: deliveryError("recipient_bounced", { provider_code: "permanent_bounces" }),
      };
    }
    if (has(r.suppressed_recipients)) {
      return {
        providerMessageId: r.message_id,
        status: "failed",
        error: deliveryError("recipient_suppressed", { provider_code: "suppressed_recipients" }),
      };
    }
    if (has(r.delivered)) return { providerMessageId: r.message_id, status: "delivered" };
    return { providerMessageId: r.message_id, status: "sent" };
  }
}
