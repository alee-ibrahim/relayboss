import { randomUUID } from "node:crypto";
import { describeNetworkError, urlHost } from "@relayboss/providers";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { appWebhookHealth, apps, webhookDeliveries } from "../db/schema";
import type { Deps } from "../deps";
import { alertWebhookFailing } from "../lib/alerts";
import { signWebhook } from "../lib/crypto";
import type { ChannelView, MessageView } from "../services/message-view";
import { getMessage, viewMessage, WEBHOOK_EVENTS, type InboxEventType, type InboxNotifyJob, type NotifyJob, type WebhookEventType } from "../services/messages";
import { inboxItemsByIds, type InboxItemView } from "../services/notifications";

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

/** Body of an inbox webhook (to the front app): the item and the person's unread count, for the badge. */
export interface InboxWebhookEvent {
  id: string;
  object: "event";
  type: InboxEventType;
  created_at: string;
  data: { user: string; item: InboxItemView; unread_count: number };
}

export function buildInboxEvent(job: InboxNotifyJob, item: InboxItemView): InboxWebhookEvent {
  return { id: job.eventId, object: "event", type: job.type, created_at: job.at, data: { user: job.user, item, unread_count: job.unreadCount } };
}

const isInboxJob = (data: NotifyJob | InboxNotifyJob | LegacyJob): data is InboxNotifyJob =>
  "type" in data && typeof data.type === "string" && data.type.startsWith("inbox.");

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
export function webhookHeaders(secret: string, event: { id: string; type: string }, body: string, now = new Date()) {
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


/** pg-boss retries of a status webhook (with backoff from 30 s up to 1 h: about 4 h in all). */
export const NOTIFY_RETRY_LIMIT = 8;
/** A 4xx (other than 408/429) is the app refusing the event: stop after this many attempts. */
export const NOTIFY_4XX_ATTEMPTS = 3;
/** Alert operators once an app's webhook has been failing this long. */
export const WEBHOOK_ALERT_AFTER_MS = 60 * 60 * 1000;
/** Webhook delivery log rows are kept this long. */
export const WEBHOOK_LOG_DAYS = 30;

/**
 * A status webhook attempt that failed because of the app (HTTP error, unreachable, timeout). Expected: the
 * delivery log records it and pg-boss retries; it is never reported to error tracking (see jobs/queue.ts).
 */
export class WebhookDeliveryError extends Error {
  readonly expected = true;
  constructor(
    readonly appId: string,
    readonly host: string,
    readonly detail: string,
    readonly statusCode: number | null,
  ) {
    super(`webhook ${appId} (${host}): ${detail}`);
    this.name = "WebhookDeliveryError";
  }
}

/** Retry again, or give up on this event. `attempt` is 1-based. */
export function webhookRetryDecision(statusCode: number | null, attempt: number): "retry" | "give_up" {
  if (attempt > NOTIFY_RETRY_LIMIT) return "give_up";
  const permanent = statusCode !== null && statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429;
  if (permanent && attempt >= NOTIFY_4XX_ATTEMPTS) return "give_up";
  return "retry";
}

/**
 * POST a status event to the app's webhook, signed with the app's secret:
 * `RelayBoss-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (t is also in RelayBoss-Timestamp).
 * Every attempt is recorded in webhook_deliveries. Failures throw WebhookDeliveryError so pg-boss retries with
 * backoff (5xx, timeouts, network errors; 4xx only a few times); the event id stays the same across retries.
 * `retryCount` is pg-boss's (0 on the first attempt).
 */
export async function notifyApp(
  deps: Pick<Deps, "db" | "config">,
  data: NotifyJob | InboxNotifyJob | LegacyJob,
  retryCount = 0,
  fetchFn: typeof fetch = fetch,
  now: () => Date = () => new Date(),
): Promise<void> {
  let event: WebhookEvent | InboxWebhookEvent;
  let appId: string;
  let job: NotifyJob | InboxNotifyJob;
  if (isInboxJob(data)) {
    // Inbox events go to the front app named in the job, not to the sending app.
    const [item] = await inboxItemsByIds(deps, [data.itemId]);
    if (!item) return;
    job = data;
    appId = data.appId;
    event = buildInboxEvent(data, item);
  } else {
    const normalized = normalizeJob(data);
    if (!normalized) return;
    const full = await getMessage(deps, normalized.messageId);
    if (!full) return;
    job = normalized;
    appId = full.message.appId;
    event = buildWebhookEvent(normalized, viewMessage(deps, full));
  }
  const [app] = await deps.db.select().from(apps).where(eq(apps.id, appId));
  if (!app?.statusWebhookUrl) return;
  const body = JSON.stringify(event);
  const url = app.statusWebhookUrl;
  const host = urlHost(url);
  const attempt = retryCount + 1;

  let statusCode: number | null = null;
  let detail: string | null = null;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: webhookHeaders(app.webhookSecret, event, body),
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    statusCode = res.status;
    if (!res.ok) detail = `HTTP ${res.status}`;
    await res.body?.cancel().catch(() => undefined);
  } catch (err) {
    detail = describeNetworkError(err);
  }

  const at = now();
  const ok = detail === null;
  const decision = ok ? null : webhookRetryDecision(statusCode, attempt);
  const status = ok ? "delivered" : decision === "retry" ? "retrying" : "failed";
  const row = {
    eventId: job.eventId,
    appId: app.id,
    eventType: job.type,
    messageId: job.messageId,
    url,
    status,
    attempts: attempt,
    lastStatusCode: statusCode,
    lastError: detail,
    updatedAt: at,
  } as const;
  await deps.db
    .insert(webhookDeliveries)
    .values(row)
    .onConflictDoUpdate({
      target: webhookDeliveries.eventId,
      set: { status, attempts: attempt, url, lastStatusCode: statusCode, lastError: detail, updatedAt: at },
    });
  await recordWebhookHealth(deps, app.id, url, ok ? null : detail, at, fetchFn);

  if (!ok && decision === "retry") throw new WebhookDeliveryError(app.id, host, detail!, statusCode);
}

/** Track when an app's webhook started failing; alert operators once when it has failed for over an hour. */
async function recordWebhookHealth(
  deps: Pick<Deps, "db" | "config">,
  appId: string,
  url: string,
  failure: string | null,
  at: Date,
  fetchFn: typeof fetch,
) {
  if (!failure) {
    await deps.db
      .insert(appWebhookHealth)
      .values({ appId, failingSince: null, alertedAt: null, lastSuccessAt: at })
      .onConflictDoUpdate({ target: appWebhookHealth.appId, set: { failingSince: null, alertedAt: null, lastSuccessAt: at } });
    return;
  }
  const [health] = await deps.db
    .insert(appWebhookHealth)
    .values({ appId, failingSince: at })
    .onConflictDoUpdate({
      target: appWebhookHealth.appId,
      set: { failingSince: sql`coalesce(${appWebhookHealth.failingSince}, excluded.failing_since)` },
    })
    .returning();
  if (!health?.failingSince || health.alertedAt) return;
  if (at.getTime() - health.failingSince.getTime() < WEBHOOK_ALERT_AFTER_MS) return;
  // Claim the alert so only one worker sends it.
  const claimed = await deps.db
    .update(appWebhookHealth)
    .set({ alertedAt: at })
    .where(and(eq(appWebhookHealth.appId, appId), isNull(appWebhookHealth.alertedAt)))
    .returning({ appId: appWebhookHealth.appId });
  if (!claimed.length) return;
  await alertWebhookFailing(
    deps.config,
    {
      type: "app.webhook_failing",
      app_id: appId,
      url,
      failing_since: health.failingSince.toISOString(),
      last_error: failure,
      at: at.toISOString(),
    },
    fetchFn,
  );
}

/** Delete webhook delivery log rows older than WEBHOOK_LOG_DAYS. */
export async function pruneWebhookDeliveries(deps: Pick<Deps, "db">, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - WEBHOOK_LOG_DAYS * 86_400_000);
  const rows = await deps.db
    .delete(webhookDeliveries)
    .where(lt(webhookDeliveries.updatedAt, before))
    .returning({ id: webhookDeliveries.eventId });
  return rows.length;
}

export interface WebhookPingResult {
  ok: boolean;
  /** HTTP status the app answered with; null when the request failed. */
  status: number | null;
  durationMs: number;
  error: string | null;
}

/**
 * POST a signed `ping` event to an app's webhook URL (admin "Send test"), once, without retries:
 * `{ id, object: "event", type: "ping", created_at, data: { app } }`, signed like every status event.
 */
export async function pingWebhook(
  app: { id: string; statusWebhookUrl: string; webhookSecret: string },
  fetchFn: typeof fetch = fetch,
  now = new Date(),
): Promise<WebhookPingResult> {
  const event = { id: `evt_${randomUUID()}`, object: "event", type: "ping", created_at: now.toISOString(), data: { app: app.id } };
  const body = JSON.stringify(event);
  const started = Date.now();
  try {
    const res = await fetchFn(app.statusWebhookUrl, {
      method: "POST",
      headers: webhookHeaders(app.webhookSecret, event, body, now),
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel().catch(() => {});
    return { ok: res.ok, status: res.status, durationMs: Date.now() - started, error: null };
  } catch (err) {
    const e = err as Error;
    const error = e.name === "TimeoutError" ? "no answer within 10 seconds" : e.message;
    return { ok: false, status: null, durationMs: Date.now() - started, error };
  }
}
