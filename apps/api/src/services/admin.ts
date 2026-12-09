import { normalizeEmail, normalizePhone } from "@relayboss/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { apiKeys, apps, optOuts } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";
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
    emailLayout: a.emailLayout ?? null,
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

export function normaliseOptOut(deps: Pick<Deps, "config">, kind: "phone" | "email", value: string): string {
  const normalized =
    kind === "email"
      ? normalizeEmail(value)
      : normalizePhone(value, { defaultCountryCode: deps.config.DEFAULT_COUNTRY_CODE, localLength: deps.config.LOCAL_NUMBER_LENGTH });
  if (!normalized) throw new ApiError(422, "invalid_value", "not a valid phone number");
  return normalized;
}

export async function addOptOut(deps: Pick<Deps, "db" | "config">, kind: "phone" | "email", value: string, reason?: string) {
  const normalized = normaliseOptOut(deps, kind, value);
  await deps.db.insert(optOuts).values({ kind, value: normalized, reason: reason ?? null }).onConflictDoNothing();
  return { kind, value: normalized };
}

export async function removeOptOut(deps: Pick<Deps, "db" | "config">, kind: "phone" | "email", value: string) {
  // Accept the value as stored or as typed.
  let normalized = value;
  try {
    normalized = normaliseOptOut(deps, kind, value);
  } catch {
    // keep as given
  }
  const removed = await deps.db
    .delete(optOuts)
    .where(and(eq(optOuts.kind, kind), inArray(optOuts.value, [...new Set([value, normalized])])))
    .returning();
  return { kind, value: normalized, removed: removed.length };
}
