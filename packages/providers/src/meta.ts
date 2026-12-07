import { createHmac, timingSafeEqual } from "node:crypto";
import { ProviderError, requestJson } from "./http";
import type {
  ConnectionStatus,
  FetchLike,
  MediaFile,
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

/** Meta error codes that mean "this number cannot get WhatsApp" — fall back to SMS straight away. */
export const META_UNDELIVERABLE_CODES = new Set([131026, 131030, 131049, 131047]);

type MetaMediaType = "image" | "video" | "audio" | "document";

function mediaType(contentType: string): MetaMediaType {
  if (contentType === "image/jpeg" || contentType === "image/png") return "image";
  if (contentType === "video/mp4" || contentType === "video/3gpp") return "video";
  if (contentType.startsWith("audio/")) return "audio";
  return "document";
}

function describe(body: unknown) {
  const e = (body as { error?: { message?: string; code?: number; error_data?: { details?: string } } } | null)?.error;
  return { message: e?.error_data?.details ?? e?.message, code: e?.code };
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
      describe,
    );
    const id = res.messages?.[0]?.id;
    if (!id) throw new ProviderError(this.name, "response has no message id", { body: res });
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
      describe,
    );
    if (!res.id) throw new ProviderError(this.name, "media upload returned no id", { body: res });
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
    if (message.template) {
      id = await this.postMessage(from, {
        to: message.to,
        type: "template",
        template: {
          name: message.template.name,
          language: { code: message.template.language },
          components: message.template.params.length
            ? [{ type: "body", parameters: message.template.params.map((text) => ({ type: "text", text })) }]
            : [],
        },
      });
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
        describe,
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
              errors?: Array<{ code?: number; title?: string; message?: string }>;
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
          const err = s.errors?.[0];
          updates.push({
            providerMessageId: s.id,
            status,
            recipient: s.recipient_id,
            error: err ? `${err.code ?? ""} ${err.title ?? err.message ?? ""}`.trim() : undefined,
            at: s.timestamp ? new Date(Number(s.timestamp) * 1000) : undefined,
          });
        }
      }
    }
    return updates;
  }
}
