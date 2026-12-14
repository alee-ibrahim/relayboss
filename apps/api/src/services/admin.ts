import { asc, desc } from "drizzle-orm";
import { apiKeys, apps } from "../db/schema";
import type { Deps } from "../deps";
import { listSenders, senderView } from "./senders";

/** Logic shared by the admin API and the MCP endpoint. */

/** An app's settings as the admin API shows them (never the webhook secret). */
export function appView(a: typeof apps.$inferSelect) {
  return {
    id: a.id,
    name: a.name,
    statusWebhookUrl: a.statusWebhookUrl,
    rateLimitPerMinute: a.rateLimitPerMinute,
    whatsappSender: a.whatsappSender,
    linkOrigin: a.linkOrigin ?? null,
    emailLayout: a.emailLayout ?? null,
    optOutLockedChannels: a.optOutLockedChannels ?? [],
    disabled: a.disabled,
  };
}

export async function listAppsWithSenders(deps: Pick<Deps, "db">) {
  const as = await deps.db.select().from(apps).orderBy(asc(apps.id));
  const ks = await deps.db.select().from(apiKeys).orderBy(desc(apiKeys.createdAt));
  const ss = await listSenders(deps);
  return as.map((a) => ({
    ...appView(a),
    senders: ss.filter((s) => s.appId === a.id).map(senderView),
    keys: ks
      .filter((k) => k.appId === a.id)
      .map((k) => ({
        id: k.id,
        name: k.name,
        prefix: k.prefix,
        scopes: k.scopes,
        allowedChannels: k.allowedChannels,
        createdAt: k.createdAt.toISOString(),
        lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
        revokedAt: k.revokedAt?.toISOString() ?? null,
      })),
  }));
}
