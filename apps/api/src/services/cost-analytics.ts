import { ADDRESS_CHANNELS, type AddressChannel, type Channel } from "@relayboss/shared";

/** Channels that cost money (push is free) and appear in cost reports. */
const isBilled = (c: Channel): c is AddressChannel => c !== "push";
import { and, eq, gte, isNotNull, sql } from "drizzle-orm";
import type { AnalyticsInput, CostRates, CostSummary } from "../admin/schemas";
import type { Db } from "../db/client";
import { apps, deliveries, messages } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";
import { BUCKET_FORMAT, bucketKeys, inRange, isTimeZone, resolveRange, totalsQuery, type Range } from "./analytics";
import { balanceBurn, BURN_WINDOW_DAYS, daysLeft, getRates, readBalanceSamples, readSmsBalance, toDisplay } from "./cost";

/**
 * Cost analytics: deliveries' recorded costs summed per currency in SQL, then converted to the display currency
 * with the rate table's FX rates. Ranges are on messages.created_at, like the other analytics.
 */

const DAY_MS = 86_400_000;
const TOP_LIMIT = 10;
/** Balance history returned for the chart. */
const HISTORY_DAYS = 30;

const costSum = sql<string>`coalesce(sum(${deliveries.costAmount}), 0)::float8`;
const estimatedSum = sql<string>`coalesce(sum(${deliveries.costAmount}) filter (where ${deliveries.costSource} = 'estimated'), 0)::float8`;
const unitSum = sql<number>`coalesce(sum(${deliveries.units}), 0)::int`;
const costedCount = sql<number>`count(*)::int`;

/** Sender of a delivery: the app's SMS sender ID / email from-address / WhatsApp instance, or "default". */
export const senderExpr = sql<string>`coalesce(case ${deliveries.channel}
  when 'sms' then ${messages.senders}->>'sms'
  when 'email' then ${messages.senders}->'email'->>'address'
  else ${messages.senders}->>'whatsapp' end, 'default')`;

function costedIn(r: Pick<Range, "from" | "to" | "app">) {
  return and(inRange(r), isNotNull(deliveries.costSource));
}

export function costPointsQuery(db: Db, r: Range) {
  const bucket = sql<string>`to_char(timezone(${r.tz}::text, ${messages.createdAt}), ${sql.raw(`'${BUCKET_FORMAT[r.bucket]}'`)})`;
  return db
    .select({ t: bucket, channel: deliveries.channel, currency: deliveries.costCurrency, cost: costSum })
    .from(deliveries)
    .innerJoin(messages, eq(messages.id, deliveries.messageId))
    .where(costedIn(r))
    .groupBy(sql`1`, sql`2`, sql`3`);
}

export function costByChannelQuery(db: Db, r: Pick<Range, "from" | "to" | "app">) {
  return db
    .select({ channel: deliveries.channel, currency: deliveries.costCurrency, cost: costSum, estimated: estimatedSum, units: unitSum, n: costedCount })
    .from(deliveries)
    .innerJoin(messages, eq(messages.id, deliveries.messageId))
    .where(costedIn(r))
    .groupBy(deliveries.channel, deliveries.costCurrency);
}

export function costByAppQuery(db: Db, r: Pick<Range, "from" | "to" | "app">) {
  return db
    .select({ app: messages.appId, channel: deliveries.channel, currency: deliveries.costCurrency, cost: costSum, units: unitSum, n: costedCount })
    .from(deliveries)
    .innerJoin(messages, eq(messages.id, deliveries.messageId))
    .where(costedIn(r))
    .groupBy(messages.appId, deliveries.channel, deliveries.costCurrency);
}

export function costBySenderQuery(db: Db, r: Range) {
  return db
    .select({ channel: deliveries.channel, sender: senderExpr, currency: deliveries.costCurrency, cost: costSum, units: unitSum, n: costedCount })
    .from(deliveries)
    .innerJoin(messages, eq(messages.id, deliveries.messageId))
    .where(costedIn(r))
    .groupBy(sql`1`, sql`2`, sql`3`);
}

/** SMS spend of the whole account (all apps) since `since`, in one currency, for the balance burn rate. */
export function smsSpendQuery(db: Db, since: Date, currency: string) {
  return db
    .select({ cost: costSum })
    .from(deliveries)
    .where(and(eq(deliveries.channel, "sms"), eq(deliveries.costCurrency, currency), gte(deliveries.sentAt, since)));
}

/**
 * SMS credits used by the whole account (all apps) since `since`, per local day in `tz`: the segments recorded on
 * each sent SMS delivery (MsgOwl takes one credit per segment).
 */
export function smsCreditsQuery(db: Db, since: Date, tz: string) {
  return db
    .select({ day: sql<string>`to_char(timezone(${tz}::text, ${deliveries.sentAt}), 'YYYY-MM-DD')`, credits: unitSum })
    .from(deliveries)
    .where(and(eq(deliveries.channel, "sms"), gte(deliveries.sentAt, since)))
    .groupBy(sql`1`);
}

/** The local dates (YYYY-MM-DD in `tz`) of the `n` days up to and including `now`, oldest first. */
export function lastDays(now: Date, tz: string, n: number): string[] {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  return Array.from({ length: n }, (_, i) => fmt.format(new Date(now.getTime() - (n - 1 - i) * DAY_MS)));
}

// --- Calendar months in a time zone -----------------------------------------------------------------------------

function zonedParts(d: Date, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), s: Number(p.second) };
}

/** The instant local midnight of the 1st of month `m` (1-12; may over/underflow) starts in `tz`. */
export function zonedMonthStart(y: number, m: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, 1);
  let t = guess;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(t), tz);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
    t = guess - (asUtc - t);
  }
  return new Date(t);
}

export function monthWindow(now: Date, tz: string) {
  const p = zonedParts(now, tz);
  const start = zonedMonthStart(p.y, p.m, tz);
  const next = zonedMonthStart(p.y, p.m + 1, tz);
  const prev = zonedMonthStart(p.y, p.m - 1, tz);
  return { month: `${p.y}-${String(p.m).padStart(2, "0")}`, start, next, prev };
}

/** Month-to-date extended to the whole month at the same pace. */
export function projectMonth(monthToDate: number, start: Date, next: Date, now: Date) {
  const total = next.getTime() - start.getTime();
  const elapsed = Math.max(0, Math.min(total, now.getTime() - start.getTime()));
  const projected = elapsed > 0 ? (monthToDate * total) / elapsed : 0;
  return {
    projected,
    days_elapsed: Math.round((elapsed / DAY_MS) * 10) / 10,
    days_in_month: Math.round(total / DAY_MS),
  };
}

// --- Summary -----------------------------------------------------------------------------------------------------

/** Sums amounts per key in the display currency; amounts without an FX rate go to `unconverted`. */
class Converter {
  readonly unconverted = new Map<string, number>();
  constructor(private readonly rates: Pick<CostRates, "display_currency" | "fx">) {}
  add(amount: unknown, currency: string | null): number {
    const n = Number(amount ?? 0);
    const v = toDisplay(this.rates, n, currency);
    if (v === null) {
      this.unconverted.set(currency!, (this.unconverted.get(currency!) ?? 0) + n);
      return 0;
    }
    return v;
  }
}

const r4 = (n: number) => Math.round(n * 10_000) / 10_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const perUnit = (cost: number, n: number) => (n > 0 ? r4(cost / n) : null);

export async function getCostSummary(deps: Pick<Deps, "db" | "config">, q: AnalyticsInput, now = new Date()): Promise<CostSummary> {
  const r = resolveRange(q, now);
  const rates = await getRates(deps);
  const month = monthWindow(now, r.tz);
  const monthRange = { from: month.prev, to: now, app: r.app };
  const [points, channels, appRows, senderRows, totals, monthRows, balance] = await Promise.all([
    costPointsQuery(deps.db, r),
    costByChannelQuery(deps.db, r),
    costByAppQuery(deps.db, r),
    costBySenderQuery(deps.db, r),
    totalsQuery(deps.db, r),
    deps.db
      .select({
        currency: deliveries.costCurrency,
        mtd: sql<string>`coalesce(sum(${deliveries.costAmount}) filter (where ${messages.createdAt} >= ${month.start.toISOString()}::timestamptz), 0)::float8`,
        prev: sql<string>`coalesce(sum(${deliveries.costAmount}) filter (where ${messages.createdAt} < ${month.start.toISOString()}::timestamptz), 0)::float8`,
      })
      .from(deliveries)
      .innerJoin(messages, eq(messages.id, deliveries.messageId))
      .where(costedIn(monthRange))
      .groupBy(deliveries.costCurrency),
    readSmsBalance(deps),
  ]);
  const fx = new Converter(rates);

  const byKey = new Map(bucketKeys(r).map((t) => [t, { t, whatsapp: 0, sms: 0, email: 0, total: 0 }]));
  for (const row of points) {
    if (!isBilled(row.channel)) continue;
    let p = byKey.get(row.t);
    if (!p) {
      p = { t: row.t, whatsapp: 0, sms: 0, email: 0, total: 0 };
      byKey.set(row.t, p);
    }
    // Unconverted amounts are collected once, from the per-channel rows below.
    const v = toDisplay(rates, Number(row.cost), row.currency) ?? 0;
    p[row.channel] += v;
    p.total += v;
  }

  const ch = new Map<Channel, { cost: number; estimated: number; units: number; n: number }>();
  for (const row of channels) {
    const c = ch.get(row.channel) ?? { cost: 0, estimated: 0, units: 0, n: 0 };
    c.cost += fx.add(row.cost, row.currency);
    c.estimated += toDisplay(rates, Number(row.estimated), row.currency) ?? 0;
    c.units += Number(row.units);
    c.n += Number(row.n);
    ch.set(row.channel, c);
  }
  const totalCost = [...ch.values()].reduce((a, c) => a + c.cost, 0);
  const estimatedCost = [...ch.values()].reduce((a, c) => a + c.estimated, 0);

  const appMap = new Map<string, { cost: number; units: number; n: number }>();
  for (const row of appRows) {
    const a = appMap.get(row.app) ?? { cost: 0, units: 0, n: 0 };
    a.cost += toDisplay(rates, Number(row.cost), row.currency) ?? 0;
    a.units += Number(row.units);
    a.n += Number(row.n);
    appMap.set(row.app, a);
  }
  const senderMap = new Map<string, { channel: Channel; sender: string; cost: number; units: number; n: number }>();
  for (const row of senderRows) {
    const key = `${row.channel}\u0000${row.sender}`;
    const s = senderMap.get(key) ?? { channel: row.channel, sender: row.sender, cost: 0, units: 0, n: 0 };
    s.cost += toDisplay(rates, Number(row.cost), row.currency) ?? 0;
    s.units += Number(row.units);
    s.n += Number(row.n);
    senderMap.set(key, s);
  }

  let mtd = 0;
  let prev = 0;
  for (const row of monthRows) {
    mtd += toDisplay(rates, Number(row.mtd), row.currency) ?? 0;
    prev += toDisplay(rates, Number(row.prev), row.currency) ?? 0;
  }
  const projection = projectMonth(mtd, month.start, month.next, now);

  let smsBalance: CostSummary["sms_balance"] = null;
  if (balance) {
    const since = new Date(now.getTime() - 7 * DAY_MS);
    const unit = deps.config.MSGOWL_BALANCE_UNIT;
    const creditRows = await smsCreditsQuery(deps.db, since, r.tz);
    const used = new Map(creditRows.map((row) => [row.day, Number(row.credits)]));
    // Rolling 7 x 24 hours, so the partial day at the start of the window counts too.
    const dailyCredits = creditRows.reduce((a, row) => a + Number(row.credits), 0) / 7;
    let dailySpend: number;
    if (unit === "credits") {
      dailySpend = dailyCredits * rates.sms.per_segment;
    } else {
      const [spend] = await smsSpendQuery(deps.db, since, rates.sms.currency);
      dailySpend = spend ? Number(spend.cost) / 7 : 0;
    }
    // The account can be shared with other systems: the balance's own drop is the real burn rate.
    const samples = await readBalanceSamples(deps, new Date(now.getTime() - HISTORY_DAYS * DAY_MS));
    const burnSince = now.getTime() - BURN_WINDOW_DAYS * DAY_MS;
    const burn = balanceBurn(samples.filter((s) => s.t >= burnSince));
    const ownDaily = unit === "credits" ? dailyCredits : dailySpend;
    const accountDaysLeft = daysLeft(balance.balance, burn);
    const ownDaysLeft = daysLeft(balance.balance, ownDaily);
    smsBalance = {
      provider: balance.provider,
      unit,
      balance: balance.balance,
      currency: rates.sms.currency,
      checked_at: balance.checked_at,
      daily_credits: dailyCredits > 0 ? r4(dailyCredits) : null,
      credits_by_day: lastDays(now, r.tz, 7).map((day) => ({ day, credits: used.get(day) ?? 0 })),
      daily_spend: dailySpend > 0 ? r4(dailySpend) : null,
      days_left: accountDaysLeft ?? ownDaysLeft,
      days_left_basis: accountDaysLeft !== null ? "account" : ownDaysLeft !== null ? "relayboss" : null,
      estimated_value: unit === "credits" ? r4(balance.balance * rates.sms.per_segment) : null,
      account_daily_burn: burn === null ? null : r4(burn),
      account_days_left: accountDaysLeft,
      relayboss_daily: ownDaily > 0 ? r4(ownDaily) : null,
      relayboss_share: burn ? r4(Math.min(1, ownDaily / burn)) : null,
      alert_days: deps.config.SMS_BALANCE_ALERT_DAYS,
      history: samples.map((s) => ({ t: new Date(s.t).toISOString(), balance: s.balance })),
    };
  }

  const messagesTotal = Number(totals[0]?.total ?? 0);
  const delivered = Number(totals[0]?.delivered ?? 0);
  return {
    from: r.from.toISOString(),
    to: r.to.toISOString(),
    tz: r.tz,
    bucket: r.bucket,
    display_currency: rates.display_currency,
    points: [...byKey.values()]
      .sort((a, b) => a.t.localeCompare(b.t))
      .map((p) => ({ t: p.t, whatsapp: r4(p.whatsapp), sms: r4(p.sms), email: r4(p.email), total: r4(p.total) })),
    totals: {
      cost: r4(totalCost),
      estimated_cost: r4(estimatedCost),
      messages: messagesTotal,
      delivered_messages: delivered,
      cost_per_message: perUnit(totalCost, messagesTotal),
      cost_per_delivered_message: perUnit(totalCost, delivered),
    },
    channels: ADDRESS_CHANNELS.map((channel) => {
      const c = ch.get(channel) ?? { cost: 0, estimated: 0, units: 0, n: 0 };
      return { channel, cost: r4(c.cost), units: c.units, deliveries: c.n, cost_per_delivery: perUnit(c.cost, c.n) };
    }),
    apps: [...appMap.entries()]
      .map(([app, a]) => ({ app, cost: r4(a.cost), units: a.units, deliveries: a.n }))
      .sort((a, b) => b.cost - a.cost || b.deliveries - a.deliveries)
      .slice(0, TOP_LIMIT),
    senders: [...senderMap.values()]
      .map((s) => ({ channel: s.channel, sender: s.sender, cost: r4(s.cost), units: s.units, deliveries: s.n }))
      .sort((a, b) => b.cost - a.cost || b.deliveries - a.deliveries)
      .slice(0, TOP_LIMIT),
    month: {
      month: month.month,
      month_to_date: r4(mtd),
      previous_month: r4(prev),
      projected: r4(projection.projected),
      days_elapsed: projection.days_elapsed,
      days_in_month: projection.days_in_month,
    },
    sms_balance: smsBalance,
    unconverted: [...fx.unconverted.entries()].map(([currency, amount]) => ({ currency, amount: r4(amount) })),
  };
}

// --- Monthly CSV per app (billing) ------------------------------------------------------------------------------

function csvCell(v: string | number): string {
  const s = String(v);
  // Quote when needed; neutralise spreadsheet formulas in text cells.
  const safe = typeof v === "string" && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function toCsv(rows: Array<Array<string | number>>): string {
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** The previous calendar month in tz as YYYY-MM. */
export function previousMonth(now: Date, tz: string): string {
  const p = zonedParts(now, tz);
  const y = p.m === 1 ? p.y - 1 : p.y;
  const m = p.m === 1 ? 12 : p.m - 1;
  return `${y}-${String(m).padStart(2, "0")}`;
}

type AppCost = Record<AddressChannel, { cost: number; units: number }> & { unconverted: Set<string> };
const emptyAppCost = (): AppCost => ({
  whatsapp: { cost: 0, units: 0 },
  sms: { cost: 0, units: 0 },
  email: { cost: 0, units: 0 },
  unconverted: new Set<string>(),
});

/**
 * Cost per app for one calendar month: one row per app, with WhatsApp messages, SMS segments and emails and their
 * cost, in the display currency. For billing departments.
 */
export async function costMonthCsv(
  deps: Pick<Deps, "db" | "config">,
  q: { month?: string; tz?: string },
  now = new Date(),
): Promise<{ filename: string; csv: string }> {
  const tz = q.tz || "UTC";
  if (!isTimeZone(tz)) throw new ApiError(400, "invalid_tz", `unknown time zone ${tz}`);
  const month = q.month ?? previousMonth(now, tz);
  const [y, m] = month.split("-").map(Number) as [number, number];
  const from = zonedMonthStart(y, m, tz);
  const to = zonedMonthStart(y, m + 1, tz);
  const rates = await getRates(deps);
  const [rows, appRows] = await Promise.all([
    costByAppQuery(deps.db, { from, to }),
    deps.db.select({ id: apps.id, name: apps.name }).from(apps),
  ]);
  const names = new Map(appRows.map((a) => [a.id, a.name]));
  const per = new Map<string, AppCost>();
  for (const row of rows) {
    if (!isBilled(row.channel)) continue;
    const a = per.get(row.app) ?? emptyAppCost();
    const v = toDisplay(rates, Number(row.cost), row.currency);
    if (v === null && row.currency) a.unconverted.add(row.currency);
    a[row.channel].cost += v ?? 0;
    a[row.channel].units += Number(row.units);
    per.set(row.app, a);
  }
  const cur = rates.display_currency;
  const out: Array<Array<string | number>> = [
    [
      "month",
      "app",
      "app_name",
      "whatsapp_messages",
      `whatsapp_cost_${cur}`,
      "sms_segments",
      `sms_cost_${cur}`,
      "emails",
      `email_cost_${cur}`,
      `total_cost_${cur}`,
      "notes",
    ],
  ];
  const sum = { whatsapp: [0, 0], sms: [0, 0], email: [0, 0], total: 0 };
  for (const [app, a] of [...per.entries()].sort(([x], [y2]) => x.localeCompare(y2))) {
    const total = a.whatsapp.cost + a.sms.cost + a.email.cost;
    for (const c of ADDRESS_CHANNELS) {
      sum[c][0]! += a[c].units;
      sum[c][1]! += a[c].cost;
    }
    sum.total += total;
    out.push([
      month,
      app,
      names.get(app) ?? "",
      a.whatsapp.units,
      r2(a.whatsapp.cost).toFixed(2),
      a.sms.units,
      r2(a.sms.cost).toFixed(2),
      a.email.units,
      r2(a.email.cost).toFixed(2),
      r2(total).toFixed(2),
      a.unconverted.size ? `no FX rate for ${[...a.unconverted].join(" ")}` : "",
    ]);
  }
  out.push([
    month,
    "TOTAL",
    "",
    sum.whatsapp[0]!,
    r2(sum.whatsapp[1]!).toFixed(2),
    sum.sms[0]!,
    r2(sum.sms[1]!).toFixed(2),
    sum.email[0]!,
    r2(sum.email[1]!).toFixed(2),
    r2(sum.total).toFixed(2),
    "",
  ]);
  return { filename: `relayboss-cost-${month}.csv`, csv: toCsv(out) };
}
