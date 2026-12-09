import { deliveryError, type DeliveryError } from "./errors";
import { requestJson } from "./http";
import type { FetchLike } from "./types";

/**
 * Cloudflare Email Service delivery events, read from a Cloudflare Queue with the Queues HTTP pull consumer API.
 *
 * Cloudflare publishes Email Sending events (message.delivered, .deferred, .bounced, .failed, .rejected, .complained)
 * for a sending domain to a queue through an event subscription
 * (https://developers.cloudflare.com/email-service/reference/event-subscriptions/). RelayBoss runs outside Workers, so
 * it pulls batches and acknowledges them over HTTP
 * (https://developers.cloudflare.com/queues/configuration/pull-consumers/). The token needs Queues Read and Write on
 * the account (acknowledging changes the queue).
 */
export interface CloudflareQueueConfig {
  accountId: string;
  queueId: string;
  apiToken: string;
  apiBase?: string;
  fetch?: FetchLike;
}

export interface PulledMessage {
  /** Ephemeral id of the queue message. */
  id: string;
  /** Lease to acknowledge or retry the message with. */
  leaseId: string;
  attempts: number;
  timestampMs: number;
  body: unknown;
}

interface PullResponse {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result?: {
    message_backlog_count?: number;
    messages?: Array<{ id: string; lease_id: string; attempts?: number; timestamp_ms?: number; body: unknown }>;
  } | null;
}

const PROVIDER = "cloudflare-queues";

function describeQueuesError(body: unknown) {
  const e = (body as PullResponse | null)?.errors?.[0];
  return { message: e?.message, code: e?.code };
}

/** Queue bodies are JSON, but may arrive as a JSON string or base64 (content type "bytes"/"v8"). */
export function decodeQueueBody(body: unknown): unknown {
  if (typeof body !== "string") return body;
  try {
    return JSON.parse(body);
  } catch {
    // not JSON text: try base64
  }
  try {
    return JSON.parse(Buffer.from(body, "base64").toString("utf8"));
  } catch {
    return body;
  }
}

export class CloudflareQueueConsumer {
  private readonly fetchFn: FetchLike;
  private readonly base: string;

  constructor(private readonly config: CloudflareQueueConfig) {
    this.fetchFn = config.fetch ?? fetch;
    const api = config.apiBase ?? "https://api.cloudflare.com/client/v4";
    this.base = `${api}/accounts/${encodeURIComponent(config.accountId)}/queues/${encodeURIComponent(config.queueId)}/messages`;
  }

  private headers() {
    return { authorization: `Bearer ${this.config.apiToken}`, "content-type": "application/json" };
  }

  /** Pull up to `batchSize` (max 100) messages; they stay leased for `visibilityTimeoutMs`. */
  async pull(batchSize = 100, visibilityTimeoutMs = 60_000): Promise<{ messages: PulledMessage[]; backlog: number | null }> {
    const res = await requestJson<PullResponse>(
      PROVIDER,
      this.fetchFn,
      `${this.base}/pull`,
      {
        operation: "queue.pull",
        timeoutMs: 15_000,
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ batch_size: Math.min(100, Math.max(1, batchSize)), visibility_timeout_ms: visibilityTimeoutMs }),
      },
      describeQueuesError,
    );
    const list = res.result?.messages ?? [];
    return {
      backlog: res.result?.message_backlog_count ?? null,
      messages: list.map((m) => ({
        id: m.id,
        leaseId: m.lease_id,
        attempts: m.attempts ?? 0,
        timestampMs: m.timestamp_ms ?? 0,
        body: decodeQueueBody(m.body),
      })),
    };
  }

  /** Acknowledge (remove) and/or retry (release for redelivery) pulled messages by lease id. */
  async ack(acks: string[], retries: string[] = []): Promise<void> {
    if (!acks.length && !retries.length) return;
    await requestJson<PullResponse>(
      PROVIDER,
      this.fetchFn,
      `${this.base}/ack`,
      {
        operation: "queue.ack",
        timeoutMs: 15_000,
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ acks: acks.map((lease_id) => ({ lease_id })), retries: retries.map((lease_id) => ({ lease_id })) }),
      },
      describeQueuesError,
    );
  }
}

export type EmailEventType = "delivered" | "deferred" | "bounced" | "failed" | "rejected" | "complained";

/** One Email Sending event in RelayBoss terms. */
export interface EmailEvent {
  type: EmailEventType;
  /** Cloudflare's message id: the one the send API returned. */
  messageId: string;
  recipient: string | null;
  /** Delivery status to apply: delivered or failed; null for events that do not change it (deferred, complained). */
  status: "delivered" | "failed" | null;
  error?: DeliveryError;
  at: string | null;
  /** What Cloudflare said, kept for the admin message view. */
  raw: Record<string, unknown>;
}

const EVENT_TYPE = /^(?:cf\.email\.sending\.)?message\.(delivered|deferred|bounced|failed|rejected|complained)$/;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Message ids compare without the angle brackets some APIs put around them. */
export function normalizeEmailMessageId(id: string): string {
  return id.trim().replace(/^<(.*)>$/, "$1").toLowerCase();
}

/** Parse a queue message body into an email event, or null when it is not an Email Sending event. */
export function parseEmailEvent(body: unknown): EmailEvent | null {
  const b = obj(body);
  const m = EVENT_TYPE.exec(str(b?.type) ?? "");
  const payload = obj(b?.payload);
  const messageId = str(payload?.messageId);
  if (!b || !m || !payload || !messageId) return null;
  const type = m[1] as EmailEventType;
  const delivery = obj(payload.delivery);
  const bounce = obj(payload.bounce);
  const rejection = obj(payload.rejection);
  const failure = obj(payload.failure);
  const complaint = obj(payload.complaint);
  const smtp = str(delivery?.smtpResponse);
  const code = str(delivery?.smtpEnhancedStatusCode) ?? str(delivery?.smtpStatusCode) ?? null;
  let status: EmailEvent["status"] = null;
  let error: DeliveryError | undefined;
  switch (type) {
    case "delivered":
      status = "delivered";
      break;
    case "bounced":
      status = "failed";
      error = deliveryError(bounce?.type === "soft" ? "recipient_unreachable" : "recipient_bounced", {
        reason:
          bounce?.type === "soft"
            ? "The recipient's mail server kept refusing the email for now, and Cloudflare stopped retrying."
            : undefined,
        provider_code: code,
        provider_message: str(bounce?.reason) ?? smtp ?? null,
      });
      break;
    case "rejected": {
      status = "failed";
      const reason = str(rejection?.reason);
      error = deliveryError(reason === "suppressed" ? "recipient_suppressed" : "content_rejected", {
        reason: reason === "suppressed" ? undefined : "Cloudflare rejected the email before delivery (policy, validation or spam).",
        provider_code: reason ?? null,
        provider_message: str(rejection?.detail) ?? null,
      });
      break;
    }
    case "failed":
      status = "failed";
      error = deliveryError("delivery_failed", {
        reason: "Cloudflare could not deliver the email (an internal or non-SMTP error).",
        provider_code: str(failure?.reason) ?? null,
      });
      break;
    case "deferred":
    case "complained":
      status = null;
      break;
  }
  const meta = obj(b.metadata);
  const raw: Obj = {
    event: type,
    ...(str(payload.eventId) ? { event_id: payload.eventId } : {}),
    ...(delivery ? { delivery } : {}),
    ...(bounce ? { bounce } : {}),
    ...(rejection ? { rejection } : {}),
    ...(failure ? { failure } : {}),
    ...(complaint ? { complaint } : {}),
    ...(str(meta?.eventTimestamp) ? { at: meta?.eventTimestamp } : {}),
  };
  return { type, messageId, recipient: str(payload.recipient) ?? null, status, error, at: str(meta?.eventTimestamp) ?? null, raw };
}
