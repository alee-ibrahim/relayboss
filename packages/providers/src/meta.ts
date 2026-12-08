import { createHmac, timingSafeEqual } from "node:crypto";
import { classifyHttpStatus, deliveryError, type DeliveryError, type DeliveryErrorCode } from "./errors";
import { malformedResponse, requestJson, type ErrorDescription } from "./http";
import type {
  ConnectionStatus,
  FetchLike,
  MediaFile,
  ProviderCost,
  ProviderStatus,
  SendResult,
  StatusUpdate,
  WhatsAppMessage,
  WhatsAppProvider,
} from "./types";

export interface MetaConfig {
  accessToken: string;
  phoneNumberId: string;
  /** Graph API version, e.g. "v25.0". */
  apiVersion: string;
  /** App secret used to verify X-Hub-Signature-256 on webhooks. */
  appSecret?: string;
  graphUrl?: string;
  fetch?: FetchLike;
}

/**
 * Meta WhatsApp Cloud API error codes (https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes)
 * mapped onto RelayBoss delivery errors.
 */
const META_CODES: Array<[DeliveryErrorCode, number[], string?]> = [
  ["provider_auth_failed", [0, 3, 10, 190, 131005], "Meta rejected the access token, or it lacks the WhatsApp permissions."],
  ["provider_rate_limited", [4, 80007, 130429, 131056]],
  ["provider_account_restricted", [368, 130497, 131031, 131048, 131064]],
  ["recipient_not_on_whatsapp", [131026], "The number is not on WhatsApp (or its app is too old to receive the message)."],
  ["recipient_unreachable", [131049, 131030], "Meta did not deliver to this number (engagement limit, or not an allowed test number)."],
  ["whatsapp_template_required", [131047, 470], "More than 24 hours since the recipient last replied: WhatsApp only allows an approved template."],
  ["recipient_opted_out", [131050, 130403], "The recipient opted out of marketing messages or blocked the business."],
  ["recipient_invalid", [131021], "The recipient is the sending number itself."],
  ["provider_unavailable", [1, 2, 131000, 131016, 133004, 131057, 2494100]],
  ["provider_not_configured", [33, 131045, 133006, 133010], "The WhatsApp business number is not registered with the Cloud API."],
  ["sender_not_approved", [131037], "The WhatsApp business number has no approved display name."],
  ["provider_balance_low", [131042], "The WhatsApp Business Account has a payment problem."],
  ["content_rejected", [131051]],
  ["attachment_rejected", [131053]],
  ["provider_bad_request", [100, 131008, 131009, 135000]],
];

const META_CODE_MAP = new Map<number, { kind: DeliveryErrorCode; reason?: string }>(
  META_CODES.flatMap(([kind, codes, reason]) => codes.map((c) => [c, { kind, reason }] as const)),
);

/** Classify a Meta error code (send error or failed status webhook). */
export function classifyMetaError(code: number | undefined, httpStatus?: number): { kind: DeliveryErrorCode; reason?: string } {
  if (code !== undefined) {
    const hit = META_CODE_MAP.get(code);
    if (hit) return hit;
    if (code >= 200 && code <= 299) return { kind: "provider_auth_failed", reason: META_CODE_MAP.get(10)!.reason };
    // 132xxx: template errors (does not exist, not approved, paused, wrong language, parameter mismatch).
    if (code >= 132000 && code <= 132999) return { kind: "whatsapp_template_invalid" };
  }
  if (httpStatus === undefined) return { kind: code === undefined ? "delivery_failed" : "unknown_provider_error" };
  return { kind: classifyHttpStatus(httpStatus) };
}

/** A failed status from the webhook, in RelayBoss terms. */
export function metaStatusError(err: { code?: number; title?: string; message?: string; error_data?: { details?: string } } | undefined): DeliveryError {
  const { kind, reason } = classifyMetaError(err?.code);
  return deliveryError(kind, {
    reason,
    provider_code: err?.code ?? null,
    provider_message: err?.error_data?.details ?? err?.message ?? err?.title ?? null,
  });
}

export function describeMetaError(body: unknown, status: number): ErrorDescription {
  const e = (body as { error?: { message?: string; code?: number; error_data?: { details?: string } } } | null)?.error;
  const { kind, reason } = classifyMetaError(e?.code, status);
  return { message: e?.error_data?.details ?? e?.message ?? (typeof body === "string" ? body : undefined), code: e?.code, kind, reason };
}

type MetaMediaType = "image" | "video" | "audio" | "document";

function mediaType(contentType: string): MetaMediaType {
  if (contentType === "image/jpeg" || contentType === "image/png") return "image";
  if (contentType === "video/mp4" || contentType === "video/3gpp") return "video";
  if (contentType.startsWith("audio/")) return "audio";
  return "document";
}

/** The `pricing` object of a Meta status webhook (sent, delivered and read statuses). */
export interface MetaPricing {
  billable?: boolean;
  /** marketing, utility, authentication, authentication_international, service, referral_conversion, ... */
  category?: string;
  /** "CBP" (conversation-based, before July 2025) or "PMP" (per-message). */
  pricing_model?: string;
  /** PMP: "regular", "free_customer_service" or "free_entry_point". */
  type?: string;
}

/**
 * Billing information from a status's `pricing` object. A message is free when `billable` is false or its PMP
 * `type` starts with "free"; otherwise it is one billed unit (a message under PMP, a conversation under CBP).
 */
export function metaPricingCost(p: MetaPricing | undefined): ProviderCost | undefined {
  if (!p || typeof p !== "object") return undefined;
  const free = p.billable === false || (typeof p.type === "string" && p.type.startsWith("free"));
  return {
    billable: !free,
    units: free ? 0 : 1,
    ...(p.category ? { category: p.category } : {}),
    ...(p.pricing_model ? { pricing_model: p.pricing_model } : {}),
    ...(p.type ? { type: p.type } : {}),
  };
}

const STATUS_MAP: Record<string, ProviderStatus> = {
  sent: "sent",
  delivered: "delivered",
  read: "read",
  failed: "failed",
};

/** Meta WhatsApp Cloud API. Statuses arrive on the (public) webhook. */
export class MetaProvider implements WhatsAppProvider {
  readonly name = "meta" as const;
  private readonly fetchFn: FetchLike;
  private readonly base: string;

  constructor(private readonly config: MetaConfig) {
    this.fetchFn = config.fetch ?? fetch;
    this.base = `${config.graphUrl ?? "https://graph.facebook.com"}/${config.apiVersion}`;
  }

  private get auth() {
    return { authorization: `Bearer ${this.config.accessToken}` };
  }

  private async postMessage(phoneNumberId: string, payload: Record<string, unknown>): Promise<string> {
    const res = await requestJson<{ messages?: Array<{ id: string }> }>(
      this.name,
      this.fetchFn,
      `${this.base}/${encodeURIComponent(phoneNumberId)}/messages`,
      {
        method: "POST",
        headers: { ...this.auth, "content-type": "application/json" },
        body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", ...payload }),
      },
      describeMetaError,
    );
    const id = res.messages?.[0]?.id;
    if (!id) throw malformedResponse(this.name, "response has no message id", res);
    return id;
  }

  /** Upload media and return its Meta media id. */
  async uploadMedia(file: MediaFile, phoneNumberId = this.config.phoneNumberId): Promise<string> {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", file.contentType);
    form.append("file", new Blob([file.data.slice()], { type: file.contentType }), file.filename);
    const res = await requestJson<{ id?: string }>(
      this.name,
      this.fetchFn,
      `${this.base}/${encodeURIComponent(phoneNumberId)}/media`,
      { method: "POST", headers: this.auth, body: form },
      describeMetaError,
    );
    if (!res.id) throw malformedResponse(this.name, "media upload returned no id", res, "Meta accepted the media upload but returned no media id.");
    return res.id;
  }

  async send(message: WhatsAppMessage): Promise<SendResult> {
    const from = message.from || this.config.phoneNumberId;
    for (const file of message.media ?? []) {
      const id = await this.uploadMedia(file, from);
      const type = mediaType(file.contentType);
      const media: Record<string, string> = { id };
      if (type === "document") media.filename = file.filename;
      await this.postMessage(from, { to: message.to, type, [type]: media });
    }
    let id: string;
    if (message.meta?.template) {
      // Relayed exactly as the app gave it, in the Cloud API's own shape.
      id = await this.postMessage(from, { to: message.to, type: "template", template: message.meta.template });
    } else {
      id = await this.postMessage(from, { to: message.to, type: "text", text: { body: message.text, preview_url: false } });
    }
    return { providerMessageId: id, status: "sent" };
  }

  /** The Cloud API has no contact lookup; undeliverable numbers show up as failed statuses. */
  async checkNumbers(phones: string[]): Promise<Record<string, boolean | null>> {
    return Object.fromEntries(phones.map((p) => [p, null]));
  }

  async connection(): Promise<ConnectionStatus> {
    try {
      const res = await requestJson<Record<string, unknown>>(
        this.name,
        this.fetchFn,
        `${this.base}/${this.config.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,name_status`,
        { method: "GET", headers: this.auth },
        describeMetaError,
      );
      return { provider: this.name, connected: true, state: "connected", detail: res };
    } catch (err) {
      return { provider: this.name, connected: false, state: "error", detail: { error: (err as Error).message } };
    }
  }

  /** Verify the X-Hub-Signature-256 header against the raw request body. */
  verifySignature(rawBody: string | Uint8Array, header: string | null | undefined): boolean {
    if (!this.config.appSecret || !header?.startsWith("sha256=")) return false;
    const expected = createHmac("sha256", this.config.appSecret).update(rawBody).digest();
    const given = Buffer.from(header.slice("sha256=".length), "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  parseWebhook(body: unknown): StatusUpdate[] {
    const b = body as {
      object?: string;
      entry?: Array<{
        changes?: Array<{
          field?: string;
          value?: {
            statuses?: Array<{
              id: string;
              status: string;
              timestamp?: string;
              recipient_id?: string;
              errors?: Array<{ code?: number; title?: string; message?: string; error_data?: { details?: string } }>;
              pricing?: MetaPricing;
            }>;
          };
        }>;
      }>;
    } | null;
    if (b?.object !== "whatsapp_business_account") return [];
    const updates: StatusUpdate[] = [];
    for (const entry of b.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const s of change.value?.statuses ?? []) {
          const status = STATUS_MAP[s.status];
          if (!status) continue;
          updates.push({
            providerMessageId: s.id,
            status,
            recipient: s.recipient_id,
            error: status === "failed" ? metaStatusError(s.errors?.[0]) : undefined,
            raw: { status: s.status, errors: s.errors ?? null, ...(s.pricing ? { pricing: s.pricing } : {}) },
            at: s.timestamp ? new Date(Number(s.timestamp) * 1000) : undefined,
            // Meta does not charge for messages that fail.
            cost: status === "failed" ? { billable: false, units: 0 } : metaPricingCost(s.pricing),
          });
        }
      }
    }
    return updates;
  }
}
