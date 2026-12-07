import { ProviderError, requestJson, trimSlash } from "./http";
import type { FetchLike, ProviderStatus, SendResult, SmsMessage, SmsProvider, SmsSenderId, StatusUpdate } from "./types";

export interface MsgOwlConfig {
  accessKey: string;
  senderId: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

interface MsgOwlMessage {
  id: number | string;
  status?: number;
  recipients?: Array<{ phone_number?: string; delivery_status?: number; sms_status?: number; delivered_on?: string | null }>;
}

/**
 * MsgOwl delivery_status: 1 delivered, 3 scheduled, 5 retry, 6 failed, 7 delivered (duplicate), 8 scam.
 * sms_status (operator report): 1 delivered, 5 failed, 6 invalid.
 */
export function mapMsgOwlStatus(deliveryStatus?: number, smsStatus?: number): ProviderStatus {
  if (smsStatus === 5 || smsStatus === 6) return "failed";
  switch (deliveryStatus) {
    case 1:
    case 7:
      return "delivered";
    case 6:
    case 8:
      return "failed";
    default:
      return "sent";
  }
}

function describe(body: unknown) {
  const b = body as { message?: string; retry_after?: number } | null;
  return { message: typeof body === "string" ? body : b?.message, retryAfter: b?.retry_after };
}

/**
 * MsgOwl SMS gateway (Maldives). No status webhook: poll getStatus().
 * POST is limited to 50 requests a minute per account; a 429 carries Retry-After.
 */
export class MsgOwlProvider implements SmsProvider {
  readonly name = "msgowl";
  private readonly base: string;
  private readonly fetchFn: FetchLike;

  constructor(private readonly config: MsgOwlConfig) {
    this.base = trimSlash(config.baseUrl ?? "https://rest.msgowl.com");
    this.fetchFn = config.fetch ?? fetch;
  }

  private get headers() {
    return { authorization: `AccessKey ${this.config.accessKey}`, accept: "application/json" };
  }

  async send(message: SmsMessage): Promise<SendResult> {
    const res = await requestJson<{ id?: number | string; message?: string }>(
      this.name,
      this.fetchFn,
      `${this.base}/messages`,
      {
        method: "POST",
        headers: { ...this.headers, "content-type": "application/json" },
        body: JSON.stringify({ recipients: message.to, sender_id: message.senderId || this.config.senderId, body: message.body }),
      },
      describe,
    );
    if (res.id === undefined || res.id === null) throw new ProviderError(this.name, "response has no message id", { body: res });
    return { providerMessageId: String(res.id), status: "sent" };
  }

  /** GET /sms_headers: the account's sender IDs (needs the sms_headers.read scope on the key). */
  async listSenderIds(): Promise<SmsSenderId[]> {
    const res = await requestJson<Array<{ name?: string; status?: string | null }>>(
      this.name,
      this.fetchFn,
      `${this.base}/sms_headers`,
      { method: "GET", headers: this.headers },
      describe,
    );
    return (Array.isArray(res) ? res : [])
      .filter((h) => typeof h.name === "string" && h.name.length > 0)
      .map((h) => ({ name: h.name!, status: h.status ?? "unknown" }));
  }

  async getStatus(providerMessageId: string): Promise<StatusUpdate> {
    const res = await requestJson<MsgOwlMessage>(
      this.name,
      this.fetchFn,
      `${this.base}/messages/${encodeURIComponent(providerMessageId)}`,
      { method: "GET", headers: this.headers },
      describe,
    );
    const r = res.recipients?.[0];
    const status = mapMsgOwlStatus(r?.delivery_status, r?.sms_status);
    return {
      providerMessageId,
      status,
      recipient: r?.phone_number,
      error: status === "failed" ? `delivery_status=${r?.delivery_status} sms_status=${r?.sms_status}` : undefined,
      at: r?.delivered_on ? new Date(r.delivered_on) : undefined,
    };
  }
}
