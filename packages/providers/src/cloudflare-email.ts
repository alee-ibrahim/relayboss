import { ProviderError, requestJson, toBase64 } from "./http";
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

function describe(body: unknown) {
  const e = (body as SendResponse | null)?.errors?.[0];
  return { message: e?.message, code: e?.code };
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
      throw new ProviderError(this.name, "message exceeds the 25 MiB limit", { code: "too_big" });
    }
    const res = await requestJson<SendResponse>(
      this.name,
      this.fetchFn,
      this.url,
      {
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
      describe,
    );
    const r = res.result;
    if (!res.success || !r?.message_id) {
      throw new ProviderError(this.name, describe(res).message ?? "send failed", { body: res });
    }
    const to = message.to.toLowerCase();
    const has = (list?: string[]) => (list ?? []).some((x) => x.toLowerCase() === to);
    if (has(r.permanent_bounces)) return { providerMessageId: r.message_id, status: "failed", error: "permanent bounce" };
    if (has(r.suppressed_recipients)) return { providerMessageId: r.message_id, status: "failed", error: "recipient suppressed" };
    if (has(r.delivered)) return { providerMessageId: r.message_id, status: "delivered" };
    return { providerMessageId: r.message_id, status: "sent" };
  }
}
