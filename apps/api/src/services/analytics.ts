import { CHANNELS, type Channel } from "@relayboss/shared";
import { and, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import type { AnalyticsInput, Breakdown, ChannelStats, Volume } from "../admin/schemas";
import type { Db } from "../db/client";
import { deliveries, messages } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";

/**
 * Aggregates over the message log for the admin analytics page and MCP. Every query is bounded by a
 * created_at range on messages (index messages_created_id_idx, or messages_app_created_idx with an app)
 * and joins deliveries through deliveries_message_idx.
 */

const DAY_MS = 86_400_000;
export const MAX_RANGE_DAYS = 400;
const TOP_LIMIT = 10;
const FAILURE_LIMIT = 20;

export interface Range {
  from: Date;
  to: Date;
  tz: string;
  app?: string;
  bucket: "hour" | "day";
}

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Validate the filters and fill in defaults: the last 30 days, UTC, hourly buckets up to two days. */
export function resolveRange(q: AnalyticsInput, now = new Date()): Range {
  const to = q.to ? new Date(q.to) : now;
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * DAY_MS);
  if (!(from < to)) throw new ApiError(400, "invalid_range", "from must be before to");
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY_MS) {
    throw new ApiError(400, "invalid_range", `the range may span at most ${MAX_RANGE_DAYS} days`);
  }
  const tz = q.tz || "UTC";
  if (!isTimeZone(tz)) throw new ApiError(400, "invalid_tz", `unknown time zone ${tz}`);
  return { from, to, tz, app: q.app, bucket: to.getTime() - from.getTime() <= 2 * DAY_MS ? "hour" : "day" };
}

export function inRange(r: Pick<Range, "from" | "to" | "app">): SQL {
  const conds = [gte(messages.createdAt, r.from), lt(messages.createdAt, r.to)];
  if (r.app) conds.push(eq(messages.appId, r.app));
  return and(...conds)!;
}

/** Bucket key as Postgres formats it: local "YYYY-MM-DD" or "YYYY-MM-DD HH:00". */
export const BUCKET_FORMAT = { day: "YYYY-MM-DD", hour: "YYYY-MM-DD HH24:00" } as const;

/** Same keys, computed in JS, for every bucket in the range (empty buckets included). */
export function bucketKeys(r: Pick<Range, "from" | "to" | "tz" | "bucket">): string[] {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: r.tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const keys: string[] = [];
  const seen = new Set<string>();
  // Step through whole UTC hours: every local hour and day of the range is hit at least once.
  const start = Math.floor(r.from.getTime() / 3_600_000) * 3_600_000;
  for (let t = start; t < r.to.getTime(); t += 3_600_000) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(Math.max(t, r.from.getTime()))).map((x) => [x.type, x.value]));
    const key = r.bucket === "day" ? `${p.year}-${p.month}-${p.day}` : `${p.year}-${p.month}-${p.day} ${p.hour}:00`;
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

export function volumeQuery(db: Db, r: Range) {
  const bucket = sql<string>`to_char(timezone(${r.tz}::text, ${messages.createdAt}), ${sql.raw(`'${BUCKET_FORMAT[r.bucket]}'`)})`;
  return db
    .select({ t: bucket, channel: deliveries.channel, n: sql<number>`count(*)::int` })
    .from(deliveries)
    .innerJoin(messages, eq(messages.id, deliveries.messageId))
    .where(and(inRange(r), sql`${deliveries.status} not in ('skipped', 'cancelled')`))
    .groupBy(sql`1`, sql`2`);
}

export async function getVolume(deps: Pick<Deps, "db">, q: AnalyticsInput, now = new Date()): Promise<Volume> {
  const r = resolveRange(q, now);
  const rows = await volumeQuery(deps.db, r);
  const byKey = new Map(bucketKeys(r).map((t) => [t, { t, whatsapp: 0, sms: 0, email: 0, push: 0, total: 0 }]));
  for (const row of rows) {
    let p = byKey.get(row.t);
    if (!p) {
      // A bucket the JS calendar missed (should not happen); keep the data anyway.
      p = { t: row.t, whatsapp: 0, sms: 0, email: 0, push: 0, total: 0 };
      byKey.set(row.t, p);
    }
    p[row.channel] += Number(row.n);
    p.total += Number(row.n);
  }
  return {
    from: r.from.toISOString(),
    to: r.to.toISOString(),
    tz: r.tz,
    bucket: r.bucket,
    points: [...byKey.values()].sort((a, b) => a.t.localeCompare(b.t)),
  };
}

export function channelStatsQuery(db: Db, r: Range) {
  const seconds = sql`extract(epoch from (${deliveries.deliveredAt} - ${deliveries.createdAt}))::float8`;
  return db
    .select({
      channel: deliveries.channel,
      total: sql<number>`count(*) filter (where ${deliveries.status} not in ('skipped', 'cancelled'))::int`,
      delivered: sql<number>`count(*) filter (where ${deliveries.status} in ('delivered', 'read'))::int`,
      read: sql<number>`count(*) filter (where ${deliveries.status} = 'read')::int`,
      accepted: sql<number>`count(*) filter (where ${deliveries.status} = 'sent')::int`,
      settled: sql<number>`count(*) filter (where ${deliveries.status} in ('sent', 'delivered', 'read', 'failed'))::int`,
      failed: sql<number>`count(*) filter (where ${deliveries.status} = 'failed')::int`,
      inFlight: sql<number>`count(*) filter (where ${deliveries.status} in ('pending', 'sent') and ${deliveries.supersededBy} is null)::int`,
      skipped: sql<number>`count(*) filter (where ${deliveries.status} in ('skipped', 'cancelled'))::int`,
      fallback: sql<number>`count(*) filter (where ${deliveries.supersededBy} is not null)::int`,
      median: sql<number | null>`(percentile_cont(0.5) within group (order by ${seconds}) filter (where ${deliveries.deliveredAt} is not null))::float8`,
      p90: sql<number | null>`(percentile_cont(0.9) within group (order by ${seconds}) filter (where ${deliveries.deliveredAt} is not null))::float8`,
    })
    .from(deliveries)
    .innerJoin(messages, eq(messages.id, deliveries.messageId))
    .where(inRange(r))
    .groupBy(deliveries.channel);
}

export function ratio(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null;
}

const num = (v: unknown) => Number(v ?? 0);
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);

export async function getChannelStats(deps: Pick<Deps, "db">, q: AnalyticsInput, now = new Date()): Promise<ChannelStats> {
  const r = resolveRange(q, now);
  const rows = await channelStatsQuery(deps.db, r);
  return {
    from: r.from.toISOString(),
    to: r.to.toISOString(),
    channels: CHANNELS.map((channel: Channel) => {
      const row = rows.find((x) => x.channel === channel);
      const total = num(row?.total);
      const delivered = num(row?.delivered);
      const accepted = num(row?.accepted);
      const settled = num(row?.settled);
      const failed = num(row?.failed);
      const fallback = num(row?.fallback);
      return {
        channel,
        total,
        delivered,
        read: num(row?.read),
        accepted,
        settled,
        failed,
        in_flight: num(row?.inFlight),
        skipped: num(row?.skipped),
        fallback,
        // Over deliveries the provider has answered for (sent, delivered, read or failed); still pending, skipped and
        // cancelled ones are left out. "sent" (accepted, no receipt yet; email before its delivery event) is neither.
        delivery_rate: ratio(delivered, settled),
        accepted_rate: ratio(delivered + accepted, settled),
        failure_rate: ratio(failed, settled),
        fallback_rate: channel === "whatsapp" ? ratio(fallback, total) : null,
        median_seconds_to_deliver: numOrNull(row?.median),
        p90_seconds_to_deliver: numOrNull(row?.p90),
      };
    }),
  };
}

const messageCounts = {
  total: sql<number>`count(*)::int`,
  delivered: sql<number>`count(*) filter (where ${messages.status} = 'delivered')::int`,
  sent: sql<number>`count(*) filter (where ${messages.status} = 'sent')::int`,
  partial: sql<number>`count(*) filter (where ${messages.status} = 'partial')::int`,
  failed: sql<number>`count(*) filter (where ${messages.status} = 'failed')::int`,
};

export function totalsQuery(db: Db, r: Range) {
  return db
    .select({ ...messageCounts, inFlight: sql<number>`count(*) filter (where ${messages.status} in ('queued', 'sending'))::int` })
    .from(messages)
    .where(inRange(r));
}

export function topAppsQuery(db: Db, r: Range) {
  return db
    .select({ app: messages.appId, ...messageCounts })
    .from(messages)
    .where(inRange(r))
    .groupBy(messages.appId)
    .orderBy(sql`count(*) desc`)
    .limit(TOP_LIMIT);
}

export function failuresQuery(db: Db, r: Range) {
  // Skip reasons and normalized error codes are short codes; older rows only have free-text errors, so group on
  // their first 120 characters.
  return db
    .select({
      channel: deliveries.channel,
      reason: sql<string>`coalesce(${deliveries.reason}, ${deliveries.errorCode}, left(${deliveries.error}, 120), 'unknown')`,
      n: sql<number>`count(*)::int`,
    })
    .from(deliveries)
    .innerJoin(messages, eq(messages.id, deliveries.messageId))
    .where(and(inRange(r), sql`${deliveries.status} in ('failed', 'skipped')`))
    .groupBy(sql`1`, sql`2`)
    .orderBy(sql`3 desc`)
    .limit(FAILURE_LIMIT);
}

const counts = (row: { total: unknown; delivered: unknown; sent: unknown; partial: unknown; failed: unknown } | undefined) => ({
  total: num(row?.total),
  delivered: num(row?.delivered),
  sent: num(row?.sent),
  partial: num(row?.partial),
  failed: num(row?.failed),
});

export async function getBreakdown(deps: Pick<Deps, "db">, q: AnalyticsInput, now = new Date()): Promise<Breakdown> {
  const r = resolveRange(q, now);
  const [totals, appRows, failureRows] = await Promise.all([
    totalsQuery(deps.db, r),
    topAppsQuery(deps.db, r),
    failuresQuery(deps.db, r),
  ]);
  return {
    from: r.from.toISOString(),
    to: r.to.toISOString(),
    totals: { ...counts(totals[0]), in_flight: num(totals[0]?.inFlight) },
    apps: appRows.map((a) => ({ app: a.app, ...counts(a) })),
    failures: failureRows.map((f) => ({ channel: f.channel, reason: f.reason, count: num(f.n) })),
  };
}

/** Everything at once, for the MCP analytics_summary tool. */
export async function getAnalyticsSummary(deps: Pick<Deps, "db">, q: AnalyticsInput, now = new Date()) {
  const [volume, channels, breakdown] = await Promise.all([getVolume(deps, q, now), getChannelStats(deps, q, now), getBreakdown(deps, q, now)]);
  return { ...breakdown, channels: channels.channels, volume: { tz: volume.tz, bucket: volume.bucket, points: volume.points } };
}
