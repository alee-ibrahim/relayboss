import { and, inArray, isNull, lt, notInArray, sql } from "drizzle-orm";
import { deliveries, inboxItems, messages } from "../db/schema";
import type { Deps } from "../deps";

const DAY_MS = 86_400_000;

/**
 * Oldest message whose content and sent bodies are still kept. With MESSAGE_CONTENT_REDACT the bodies were
 * never stored, and the content (needed until delivery ends) are cleared a day after sending.
 */
export function contentCutoff(config: Pick<Deps["config"], "MESSAGE_CONTENT_RETENTION_DAYS" | "MESSAGE_CONTENT_REDACT">, now: Date): Date {
  const days = config.MESSAGE_CONTENT_REDACT ? Math.min(1, config.MESSAGE_CONTENT_RETENTION_DAYS) : config.MESSAGE_CONTENT_RETENTION_DAYS;
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * Retention for the message log: clear the content and the bodies of what was sent (email HTML, SMS and WhatsApp
 * text) once messages are older than the cutoff. Recipients, senders, statuses and timings stay for analytics.
 * Messages still in flight are left alone. Works in batches; returns the number of messages redacted.
 */
export async function redactExpiredContent(deps: Pick<Deps, "db" | "config">, now = new Date(), batch = 1000): Promise<number> {
  const cutoff = contentCutoff(deps.config, now);
  let total = 0;
  for (;;) {
    const due = deps.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(isNull(messages.redactedAt), lt(messages.createdAt, cutoff), notInArray(messages.status, ["queued", "sending"])))
      .limit(batch);
    const done = await deps.db
      .update(messages)
      .set({ content: null, redactedAt: now })
      .where(inArray(messages.id, due))
      .returning({ id: messages.id });
    if (done.length) {
      await deps.db
        .update(deliveries)
        .set({
          content: sql`${deliveries.content} || '{"subject":null,"text":null,"html":null,"whatsapp_template":null,"redacted":true}'::jsonb`,
        })
        .where(
          inArray(
            deliveries.messageId,
            done.map((d) => d.id),
          ),
        );
    }
    total += done.length;
    if (done.length < batch) return total;
  }
}

/**
 * Retention for the inbox: clear the title and text of items older than MESSAGE_CONTENT_RETENTION_DAYS (the inbox
 * shows them as removed). Items stay, with their read state. Returns the number of items cleared.
 */
export async function redactExpiredInbox(deps: Pick<Deps, "db" | "config">, now = new Date(), batch = 1000): Promise<number> {
  const cutoff = new Date(now.getTime() - deps.config.MESSAGE_CONTENT_RETENTION_DAYS * DAY_MS);
  let total = 0;
  for (;;) {
    const due = deps.db
      .select({ id: inboxItems.id })
      .from(inboxItems)
      .where(and(isNull(inboxItems.redactedAt), lt(inboxItems.createdAt, cutoff)))
      .limit(batch);
    const done = await deps.db
      .update(inboxItems)
      .set({ title: null, text: null, redactedAt: now })
      .where(inArray(inboxItems.id, due))
      .returning({ id: inboxItems.id });
    total += done.length;
    if (done.length < batch) return total;
  }
}
