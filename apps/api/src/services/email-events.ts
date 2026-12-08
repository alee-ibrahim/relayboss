import { normalizeEmailMessageId, parseEmailEvent, type PulledMessage } from "@relayboss/providers";
import { and, eq, inArray } from "drizzle-orm";
import { deliveries } from "../db/schema";
import type { Deps } from "../deps";
import { applyDeliveryStatus } from "./messages";

/** Up to this many batches of 100 per run (the cron runs every minute). */
const MAX_BATCHES = 10;
/** An event for a message RelayBoss cannot find yet is retried this long (the send may still be saving its id). */
const UNKNOWN_GRACE_MS = 10 * 60_000;

export interface EmailEventsResult {
  pulled: number;
  applied: number;
  unknown: number;
  ignored: number;
}

/** The ways a Cloudflare message id may have been stored at send time (with or without angle brackets). */
function idVariants(id: string): string[] {
  const bare = id.trim().replace(/^<(.*)>$/, "$1");
  return [...new Set([bare, `<${bare}>`, id.trim()])];
}

async function findEmailDelivery(deps: Pick<Deps, "db">, providerName: string, messageId: string) {
  const rows = await deps.db
    .select()
    .from(deliveries)
    .where(and(eq(deliveries.provider, providerName), inArray(deliveries.providerMessageId, idVariants(messageId))));
  const want = normalizeEmailMessageId(messageId);
  return rows.find((r) => r.providerMessageId && normalizeEmailMessageId(r.providerMessageId) === want) ?? null;
}

/**
 * Handle one queue message: apply the event to its delivery. Returns what to do with the queue message: ack it
 * (applied, or nothing to do) or retry it (the delivery is not known yet, within the grace period).
 */
export async function handleEmailEvent(
  deps: Deps,
  m: PulledMessage,
  now = Date.now(),
): Promise<"applied" | "ignored" | "unknown" | "retry"> {
  const event = parseEmailEvent(m.body);
  if (!event) return "ignored";
  const providerName = deps.providers.email?.name ?? "cloudflare-email";
  const d = await findEmailDelivery(deps, providerName, event.messageId);
  if (!d) return now - m.timestampMs < UNKNOWN_GRACE_MS ? "retry" : "unknown";
  if (d.channel !== "email") return "ignored";
  await applyDeliveryStatus(deps, d, event.status ?? d.status, {
    error: event.error,
    raw: event.raw,
    at: event.at ? new Date(event.at) : undefined,
    detail: { source: "cloudflare_event", event: event.type },
  });
  return "applied";
}

/**
 * Pull Cloudflare Email Sending events from the queue, apply them and acknowledge them. Runs every minute from
 * pg-boss. A message that fails to apply is left for redelivery (the queue retries it, up to the consumer's
 * max_retries). Errors pulling are thrown, so the job is reported.
 */
export async function pollEmailEvents(deps: Deps, now = Date.now()): Promise<EmailEventsResult> {
  const queue = deps.providers.emailEvents;
  const out: EmailEventsResult = { pulled: 0, applied: 0, unknown: 0, ignored: 0 };
  if (!queue) return out;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const { messages } = await queue.pull(100, 60_000);
    if (!messages.length) break;
    out.pulled += messages.length;
    const acks: string[] = [];
    const retries: string[] = [];
    for (const m of messages) {
      try {
        const r = await handleEmailEvent(deps, m, now);
        if (r === "retry") {
          retries.push(m.leaseId);
          continue;
        }
        acks.push(m.leaseId);
        if (r === "applied") out.applied += 1;
        else if (r === "unknown") out.unknown += 1;
        else out.ignored += 1;
      } catch (err) {
        console.warn(`email event ${m.id}: ${(err as Error).message}`);
        retries.push(m.leaseId);
      }
    }
    await queue.ack(acks, retries);
    // Only retried messages came back: stop, they are redelivered on a later run.
    if (messages.length < 100 || acks.length === 0) break;
  }
  return out;
}
