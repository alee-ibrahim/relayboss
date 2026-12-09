import { desc, eq } from "drizzle-orm";
import { appWebhookHealth, webhookDeliveries } from "../db/schema";
import type { Deps } from "../deps";

/** An app's status webhook health and its latest deliveries (admin app detail). */
export async function webhookLog(deps: Pick<Deps, "db">, appId: string, limit = 25) {
  const [health] = await deps.db.select().from(appWebhookHealth).where(eq(appWebhookHealth.appId, appId));
  const items = await deps.db
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.appId, appId))
    .orderBy(desc(webhookDeliveries.createdAt))
    .limit(limit);
  return {
    failingSince: health?.failingSince?.toISOString() ?? null,
    alertedAt: health?.alertedAt?.toISOString() ?? null,
    lastSuccessAt: health?.lastSuccessAt?.toISOString() ?? null,
    items: items.map((d) => ({
      eventId: d.eventId,
      eventType: d.eventType,
      messageId: d.messageId,
      status: d.status,
      attempts: d.attempts,
      lastStatusCode: d.lastStatusCode,
      lastError: d.lastError,
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    })),
  };
}
