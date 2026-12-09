import { deliveryError, type DeliveryError } from "./errors";
import { malformedResponse, ProviderError, requestJson, trimSlash, type ErrorDescription } from "./http";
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
  recipients?: Array<
    { phone_number?: string; delivery_status?: number; sms_status?: number; delivered_on?: string | null } & Record<string, unknown>
  >;
  [key: string]: unknown;
}

const COST_KEYS = ["cost", "price", "charge", "amount", "credits", "credits_used"];
const PART_KEYS = ["parts", "segments", "sms_count", "message_parts", "sms_parts"];

function firstNumber(sources: Array<Record<string, unknown> | undefined>, keys: string[]): number | undefined {
  for (const src of sources) {
    for (const k of keys) {
      const v = src?.[k];
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return undefined;
}

/**
 * Cost of a message as MsgOwl reports it. The documented message record (GET /messages/{id}) has no cost, credit or
 * part count today, so this normally returns undefined and RelayBoss estimates from the segment count; if MsgOwl
 * adds such a field (on the recipient or the message), it is used instead.
 */
export function msgOwlCost(res: MsgOwlMessage | null | undefined): { amount?: number; units?: number } | undefined {
  const sources = [res?.recipients?.[0], res ?? undefined];
  const amount = firstNumber(sources, COST_KEYS);
  const units = firstNumber(sources, PART_KEYS);
  if (amount === undefined && units === undefined) return undefined;
  return { ...(amount !== undefined ? { amount } : {}), ...(units !== undefined ? { units } : {}) };
}

/**
 * MsgOwl reports two numbers per recipient (https://msgowl.com/docs#messages-fetch):
 *   delivery_status (MsgOwl's own): 1 delivered, 3 scheduled, 5 retry, 6 failed, 7 delivered (duplicate), 8 scam.
 *   sms_status (operator report):   1 delivered, 5 failed, 6 invalid.
 * Anything else (including a missing recipient row, or the undocumented top-level `status`) means "still going".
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
      // The operator report can arrive before MsgOwl's own status catches up.
      return smsStatus === 1 ? "delivered" : "sent";
  }
}

/** Why a polled MsgOwl message failed, in RelayBoss terms. */
export function msgOwlStatusError(deliveryStatus?: number, smsStatus?: number): DeliveryError {
  const provider_code = `delivery_status=${deliveryStatus ?? "?"} sms_status=${smsStatus ?? "?"}`;
  if (smsStatus === 6) {
    return deliveryError("recipient_invalid", {
      provider_code,
      reason: "The operator reported the number as invalid.",
    });
  }
  if (deliveryStatus === 8) {
    return deliveryError("content_rejected", {
      provider_code,
      reason: "MsgOwl flagged the message as a scam and did not send it.",
    });
  }
  return deliveryError("delivery_failed", {
    provider_code,
    reason: smsStatus === 5 ? "The operator could not deliver the SMS." : "MsgOwl could not deliver the SMS.",
  });
}

/**
 * MsgOwl error bodies are `{ "message": "..." }` only, and HTTP 422 ("resource couldn't be created") covers every
 * refusal: no balance, unknown sender ID, bad recipient, too many recipients. The message text is the only signal,
 * so it is matched loosely here; anything unrecognised stays a permanent `provider_bad_request`.
 */
export function describeMsgOwlError(body: unknown, status: number): ErrorDescription {
  const b = body as { message?: unknown; retry_after?: number; errors?: unknown } | null;
  const raw =
    typeof body === "string"
      ? body
      : typeof b?.message === "string"
        ? b.message
        : b?.errors !== undefined
          ? JSON.stringify(b.errors)
          : undefined;
  const message = raw?.trim() || undefined;
  const text = (message ?? "").toLowerCase();
  const out: ErrorDescription = { message, retryAfter: b?.retry_after };

  if (status === 401 || status === 403 || /access.?key|request not allowed|unauthori[sz]ed|scope|permission/.test(text)) {
    return { ...out, kind: "provider_auth_failed", reason: "MsgOwl rejected the access key, or it lacks the message.write scope." };
  }
  if (status === 429) return { ...out, kind: "provider_rate_limited" };
  if (status === 408 || status >= 500) return { ...out, kind: "provider_unavailable" };
  if (/balance|credit|insufficient|top.?up|fund/.test(text)) {
    return { ...out, kind: "provider_balance_low", reason: "The MsgOwl account has run out of balance." };
  }
  if (/sender|header/.test(text)) {
    return {
      ...out,
      kind: "sender_not_approved",
      reason: "MsgOwl refused the sender ID (unknown, or not approved yet).",
    };
  }
  if (/recipients? exceeds|bulk/.test(text)) return { ...out, kind: "provider_bad_request" };
  if (/recipient|number|phone|mobile/.test(text)) {
    return { ...out, kind: "recipient_invalid", reason: "MsgOwl refused the recipient number." };
  }
  if (/body|content|message.*(blank|empty|long)|spam|scam/.test(text)) {
    return { ...out, kind: "content_rejected", reason: "MsgOwl refused the message text." };
  }
  if (status === 404) return { ...out, kind: "provider_bad_request" };
  return { ...out, kind: status === 422 || status === 400 ? "provider_bad_request" : "unknown_provider_error" };
}

/**
 * MsgOwl SMS gateway (Maldives). No status webhook: poll getStatus().
 * POST is limited to 50 requests a minute per account; a 429 carries Retry-After and `retry_after`.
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
    const res = await requestJson<{ id?: number | string; message?: string } | null>(
      this.name,
      this.fetchFn,
      `${this.base}/messages`,
      {
        operation: "send",
        method: "POST",
        headers: { ...this.headers, "content-type": "application/json" },
        body: JSON.stringify({ recipients: message.to, sender_id: message.senderId || this.config.senderId, body: message.body }),
      },
      describeMsgOwlError,
    );
    // A 2xx without an id has been seen with only a `message`: treat its text like an error body. Either way it is
    // a malformed response, not an outage, and never retryable (the SMS may have gone out; a retry could double-send).
    if (res?.id === undefined || res?.id === null || res.id === "") {
      const info = describeMsgOwlError(res ?? null, 422);
      if (!info.message) throw malformedResponse(this.name, "response has no message id", res);
      throw new ProviderError(this.name, info.message, { kind: info.kind, reason: info.reason, retryable: false, body: res });
    }
    return { providerMessageId: String(res.id), status: "sent" };
  }

  /** GET /sms_headers: the account's sender IDs (needs the sms_headers.read scope on the key). */
  async listSenderIds(): Promise<SmsSenderId[]> {
    const res = await requestJson<Array<{ name?: string; status?: string | null }>>(
      this.name,
      this.fetchFn,
      `${this.base}/sms_headers`,
      { method: "GET", headers: this.headers, operation: "sender_ids", timeoutMs: 15_000 },
      describeMsgOwlError,
    );
    return (Array.isArray(res) ? res : [])
      .filter((h) => typeof h.name === "string" && h.name.length > 0)
      .map((h) => ({ name: h.name!, status: h.status ?? "unknown" }));
  }

  /** GET /balance (needs the account.balance.read scope). The balance comes back as a decimal string. */
  async getBalance(): Promise<number | null> {
    const res = await requestJson<{ balance?: string | number } | null>(
      this.name,
      this.fetchFn,
      `${this.base}/balance`,
      { method: "GET", headers: this.headers, operation: "balance", timeoutMs: 15_000 },
      describeMsgOwlError,
    );
    const n = Number(res?.balance);
    return res?.balance === undefined || !Number.isFinite(n) ? null : n;
  }

  async getStatus(providerMessageId: string): Promise<StatusUpdate> {
    const res = await requestJson<MsgOwlMessage>(
      this.name,
      this.fetchFn,
      `${this.base}/messages/${encodeURIComponent(providerMessageId)}`,
      { method: "GET", headers: this.headers, operation: "status", timeoutMs: 15_000 },
      describeMsgOwlError,
    );
    const r = res?.recipients?.[0];
    const status = mapMsgOwlStatus(r?.delivery_status, r?.sms_status);
    return {
      providerMessageId,
      status,
      recipient: r?.phone_number,
      error: status === "failed" ? msgOwlStatusError(r?.delivery_status, r?.sms_status) : undefined,
      raw: { status: res?.status ?? null, delivery_status: r?.delivery_status ?? null, sms_status: r?.sms_status ?? null },
      at: r?.delivered_on ? new Date(r.delivered_on) : undefined,
      cost: msgOwlCost(res),
    };
  }
}
