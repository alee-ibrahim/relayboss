import { deliveryError } from "./errors";
import { ProviderError, requestJson, toBase64, trimSlash, type ErrorDescription } from "./http";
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

export interface EvolutionConfig {
  /** Base URL of the Evolution API server, e.g. http://evolution:8080 */
  baseUrl: string;
  apiKey: string;
  instance: string;
  fetch?: FetchLike;
}

interface EvolutionSendResponse {
  key?: { id?: string; remoteJid?: string };
  status?: string;
}

type EvolutionMediaType = "image" | "video" | "audio" | "document";

function mediaType(contentType: string): EvolutionMediaType {
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("video/")) return "video";
  if (contentType.startsWith("audio/")) return "audio";
  return "document";
}

const STATUS_MAP: Record<string, ProviderStatus> = {
  PENDING: "sent",
  SERVER_ACK: "sent",
  DELIVERY_ACK: "delivered",
  READ: "read",
  PLAYED: "read",
  ERROR: "failed",
};

/**
 * Evolution API v2 error bodies look like `{ status, error, response: { message } }` where `message` is a string,
 * a list of strings, or (for unknown numbers) a list of `{ exists: false, jid, number }`.
 */
export function describeEvolutionError(body: unknown, status: number): ErrorDescription {
  const b = body as { response?: { message?: unknown }; message?: unknown; error?: unknown } | null;
  const msg = b?.response?.message ?? b?.message ?? b?.error ?? (typeof body === "string" ? body : undefined);
  const message = msg === undefined ? undefined : typeof msg === "string" ? msg : JSON.stringify(msg);
  const text = (message ?? "").toLowerCase();
  const list = Array.isArray(msg) ? (msg as unknown[]) : [];
  if (list.some((m) => typeof m === "object" && m !== null && (m as { exists?: unknown }).exists === false)) {
    return { message, kind: "recipient_not_on_whatsapp", reason: "The number is not on WhatsApp." };
  }
  if (status === 401 || status === 403) {
    return { message, kind: "provider_auth_failed", reason: "Evolution API rejected the API key." };
  }
  if (/instance.*(does not exist|not found)|not.?connected|connection closed|logged ?out/.test(text)) {
    return status >= 500 || /connection closed|not.?connected/.test(text)
      ? { message, kind: "provider_unavailable", reason: "The WhatsApp instance is not connected; RelayBoss retries later." }
      : { message, kind: "provider_not_configured", reason: "The Evolution instance does not exist." };
  }
  if (status === 413 || /too large|payload/.test(text)) return { message, kind: "attachment_too_large" };
  return { message };
}

/**
 * Evolution API v2 (self-hosted WhatsApp Web bridge).
 * Delivery and read receipts arrive on the MESSAGES_UPDATE webhook.
 */
export class EvolutionProvider implements WhatsAppProvider {
  readonly name = "evolution" as const;
  private readonly base: string;
  private readonly fetchFn: FetchLike;

  constructor(private readonly config: EvolutionConfig) {
    this.base = trimSlash(config.baseUrl);
    this.fetchFn = config.fetch ?? fetch;
  }

  private post<T>(path: string, body: unknown, instance = this.config.instance): Promise<T> {
    return requestJson<T>(
      this.name,
      this.fetchFn,
      `${this.base}${path}/${encodeURIComponent(instance)}`,
      {
        method: "POST",
        headers: { apikey: this.config.apiKey, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      describeEvolutionError,
    );
  }

  private async sendMedia(instance: string, to: string, file: MediaFile): Promise<EvolutionSendResponse> {
    return this.post<EvolutionSendResponse>(
      "/message/sendMedia",
      {
        number: to,
        mediatype: mediaType(file.contentType),
        mimetype: file.contentType,
        fileName: file.filename,
        media: toBase64(file.data),
      },
      instance,
    );
  }

  async send(message: WhatsAppMessage): Promise<SendResult> {
    const instance = message.from || this.config.instance;
    const media = message.media ?? [];
    let last: EvolutionSendResponse | undefined;
    // Media first; the text goes last so the tracked id is the one the recipient reads.
    for (const file of media) last = await this.sendMedia(instance, message.to, file);
    if (message.text) {
      last = await this.post<EvolutionSendResponse>("/message/sendText", { number: message.to, text: message.text }, instance);
    }
    const id = last?.key?.id;
    if (!id) throw new ProviderError(this.name, "response has no message id", { body: last });
    return { providerMessageId: id, status: "sent" };
  }

  async checkNumbers(phones: string[]): Promise<Record<string, boolean | null>> {
    if (phones.length === 0) return {};
    const rows = await this.post<Array<{ exists?: boolean; number?: string; jid?: string }>>("/chat/whatsappNumbers", {
      numbers: phones,
    });
    const out: Record<string, boolean | null> = Object.fromEntries(phones.map((p) => [p, null]));
    for (const row of rows ?? []) {
      const number = (row.number ?? row.jid?.split("@")[0] ?? "").replace(/\D/g, "");
      if (number in out) out[number] = Boolean(row.exists);
    }
    return out;
  }

  async connection(): Promise<ConnectionStatus> {
    try {
      const res = await requestJson<{ instance?: { state?: string } }>(
        this.name,
        this.fetchFn,
        `${this.base}/instance/connectionState/${encodeURIComponent(this.config.instance)}`,
        { method: "GET", headers: { apikey: this.config.apiKey } },
        describeEvolutionError,
      );
      const state = res.instance?.state ?? "unknown";
      return { provider: this.name, connected: state === "open", state, detail: { instance: this.config.instance } };
    } catch (err) {
      return { provider: this.name, connected: false, state: "unreachable", detail: { error: (err as Error).message } };
    }
  }

  /** Parse a MESSAGES_UPDATE webhook (single object or array in `data`). */
  parseWebhook(body: unknown): StatusUpdate[] {
    const b = body as { event?: string; data?: unknown } | null;
    if (!b || typeof b !== "object") return [];
    const event = (b.event ?? "").toLowerCase().replace("_", ".");
    if (event !== "messages.update") return [];
    const items = Array.isArray(b.data) ? b.data : [b.data];
    const updates: StatusUpdate[] = [];
    for (const item of items) {
      const d = item as {
        keyId?: string;
        key?: { id?: string };
        remoteJid?: string;
        status?: string;
        update?: { status?: string };
        fromMe?: boolean;
      } | null;
      if (!d) continue;
      const id = d.keyId ?? d.key?.id;
      const raw = String(d.status ?? d.update?.status ?? "").toUpperCase();
      const status = STATUS_MAP[raw];
      if (!id || !status || d.fromMe === false) continue;
      updates.push({
        providerMessageId: id,
        status,
        recipient: d.remoteJid?.split("@")[0],
        error: status === "failed" ? deliveryError("delivery_failed", { provider_code: raw, reason: "WhatsApp reported the message as failed." }) : undefined,
        raw: { status: raw },
      });
    }
    return updates;
  }
}
