import { eq } from "drizzle-orm";
import { apps } from "../db/schema";
import type { Deps } from "../deps";
import { signWebhook } from "../lib/crypto";
import { getMessage, messageView } from "../services/messages";

/**
 * POST a status change to the app's webhook. Signed with the app's secret:
 * header `RelayBoss-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.
 * Non-2xx responses throw so pg-boss retries with backoff.
 */
export async function notifyApp(
  deps: Pick<Deps, "db">,
  data: { messageId: string; deliveryId: string; status: string },
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const full = await getMessage(deps, data.messageId);
  if (!full) return;
  const [app] = await deps.db.select().from(apps).where(eq(apps.id, full.message.appId));
  if (!app?.statusWebhookUrl) return;
  const delivery = full.deliveries.find((d) => d.id === data.deliveryId);
  const body = JSON.stringify({
    type: "message.status",
    message: messageView(full.message, full.deliveries),
    delivery: delivery ? { id: delivery.id, channel: delivery.channel, status: data.status } : null,
  });
  const res = await fetchFn(app.statusWebhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "relayboss-signature": signWebhook(app.webhookSecret, body) },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`webhook ${app.id} answered HTTP ${res.status}`);
}
