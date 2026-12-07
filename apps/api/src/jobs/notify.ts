import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { apps } from "../db/schema";
import type { Deps } from "../deps";
import { signWebhook } from "../lib/crypto";
import type { ChannelView, MessageView } from "../services/message-view";
import { getMessage, viewMessage, WEBHOOK_EVENTS, type NotifyJob, type WebhookEventType } from "../services/messages";

/** Body of a status webhook. Every event type has the same shape. */
export interface WebhookEvent {
  id: string;
  object: "event";
  type: WebhookEventType;
  created_at: string;
  data: {
    /** The channel whose change triggered the event (for message.fallback: the new SMS). */
    channel: ChannelView | null;
    /** The whole message, as GET /v1/messages/{id} returns it now. */
    message: MessageView;
  };
}

/** Jobs queued before event ids existed carried only a status. */
type LegacyJob = { messageId: string; deliveryId: string; status?: string };

function normalizeJob(data: NotifyJob | LegacyJob): NotifyJob | null {
  if ("type" in data && data.type) return data;
  const type = `message.${(data as LegacyJob).status}` as WebhookEventType;
  if (!(WEBHOOK_EVENTS as readonly string[]).includes(type)) return null;
  return { eventId: `evt_${randomUUID()}`, type, messageId: data.messageId, deliveryId: data.deliveryId, at: new Date().toISOString() };
}

export function buildWebhookEvent(job: NotifyJob, message: MessageView): WebhookEvent {
  return {
    id: job.eventId,
    object: "event",
    type: job.type,
    created_at: job.at,
    data: { channel: message.channels.find((c) => c.id === job.deliveryId) ?? null, message },
  };
}

/** Headers of a signed webhook request. */
export function webhookHeaders(secret: string, event: Pick<WebhookEvent, "id" | "type">, body: string, now = new Date()) {
  const signature = signWebhook(secret, body, now);
  return {
    "content-type": "application/json",
    "user-agent": "RelayBoss-Webhooks/1",
    "relayboss-event-id": event.id,
    "relayboss-event-type": event.type,
    "relayboss-timestamp": String(Math.floor(now.getTime() / 1000)),
    "relayboss-signature": signature,
  };
}

/**
 * POST a status event to the app's webhook, signed with the app's secret:
 * `RelayBoss-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (t is also in RelayBoss-Timestamp).
 * Non-2xx answers throw so pg-boss retries with backoff; the event id stays the same across retries.
 */
export async function notifyApp(
  deps: Pick<Deps, "db" | "config">,
  data: NotifyJob | LegacyJob,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const job = normalizeJob(data);
  if (!job) return;
  const full = await getMessage(deps, job.messageId);
  if (!full) return;
  const [app] = await deps.db.select().from(apps).where(eq(apps.id, full.message.appId));
  if (!app?.statusWebhookUrl) return;
  const event = buildWebhookEvent(job, viewMessage(deps, full));
  const body = JSON.stringify(event);
  const res = await fetchFn(app.statusWebhookUrl, {
    method: "POST",
    headers: webhookHeaders(app.webhookSecret, event, body),
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`webhook ${app.id} answered HTTP ${res.status}`);
}
