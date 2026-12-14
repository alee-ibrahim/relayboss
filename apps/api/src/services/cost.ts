import type { ProviderCost } from "@relayboss/providers";
import { smsInfo, type Channel } from "@relayboss/shared";
import { and, asc, eq, gte, isNotNull, lt, sql } from "drizzle-orm";
import { CostRatesSchema, type CostRates, type CostRatesView } from "../admin/schemas";
import { parseFxRates, type Config } from "../config";
import { deliveries, settings, smsBalanceSamples, type CostDetail } from "../db/schema";
import type { Deps } from "../deps";
import { ApiError } from "../lib/errors";

/**
 * Per-delivery cost. Recorded when a delivery is sent and updated when the provider reports billing:
 *   SMS       segments x per-segment rate, or the amount MsgOwl reports (none documented today)
 *   WhatsApp  Evolution: per-message rate (0). Meta: rate of the pricing category from the status webhook;
 *             non-billable messages cost 0 (source "provider")
 *   Email     per-1,000 rate after the free emails of the calendar month (UTC)
 * Changing the rates does not touch recorded costs until an admin runs recalculateEstimates().
 */

type DeliveryRow = typeof deliveries.$inferSelect;

export interface CostRecord {
  amount: number;
  currency: string;
  source: "provider" | "estimated";
  units: number;
  detail: CostDetail;
}

const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

export function envRates(c: Config): CostRates {
  return {
    display_currency: c.COST_DISPLAY_CURRENCY,
    fx: parseFxRates(c.COST_FX_RATES),
    sms: { per_segment: c.COST_SMS_PER_SEGMENT, currency: c.COST_SMS_CURRENCY },
    whatsapp_evolution: { per_message: c.COST_WHATSAPP_EVOLUTION_PER_MESSAGE, currency: c.COST_WHATSAPP_EVOLUTION_CURRENCY },
    whatsapp_meta: {
      marketing: c.COST_META_MARKETING,
      utility: c.COST_META_UTILITY,
      authentication: c.COST_META_AUTHENTICATION,
      service: c.COST_META_SERVICE,
      currency: c.COST_META_CURRENCY,
    },
    email: { per_1000: c.COST_EMAIL_PER_1000, free_per_month: c.COST_EMAIL_FREE_PER_MONTH, currency: c.COST_EMAIL_CURRENCY },
  };
}

/** Meta pricing categories mapped onto the four rates (authentication_international counts as authentication). */
export function metaCategoryRate(rates: CostRates, category: string | undefined): number {
  const c = (category ?? "service").toLowerCase();
  if (c.startsWith("authentication")) return rates.whatsapp_meta.authentication;
  if (c.startsWith("marketing")) return rates.whatsapp_meta.marketing;
  if (c.startsWith("utility")) return rates.whatsapp_meta.utility;
  return rates.whatsapp_meta.service;
}

export interface CostInput {
  channel: Channel;
  provider: string | null;
  /** SMS: the text as sent (segments are counted from it). */
  smsText?: string;
  /** Units already known (recalculation, or an earlier estimate). */
  units?: number | null;
  /** Earlier detail (encoding, Meta category), kept on recalculation. */
  detail?: CostDetail | null;
  /** What the provider reported. */
  reported?: ProviderCost;
  /** WhatsApp sent as an approved template (Meta bills those; free-form text in the service window is free). */
  template?: boolean;
  /** Email: 1-based position among the emails of its calendar month. */
  emailMonthIndex?: number;
}

/** The cost of one delivery under a rate table. Pure. */
export function computeCost(rates: CostRates, input: CostInput): CostRecord {
  const reported = input.reported;
  if (input.channel === "sms") {
    const info = input.smsText !== undefined ? smsInfo(input.smsText) : null;
    const units = reported?.units ?? input.units ?? info?.segments ?? 1;
    const encoding = info?.encoding ?? input.detail?.encoding;
    if (reported?.amount !== undefined) {
      return {
        amount: round6(reported.amount),
        currency: rates.sms.currency,
        source: "provider",
        units,
        detail: { ...(encoding ? { encoding } : {}), provider_amount: reported.amount },
      };
    }
    return {
      amount: round6(units * rates.sms.per_segment),
      currency: rates.sms.currency,
      source: "estimated",
      units,
      detail: { ...(encoding ? { encoding } : {}), rate: rates.sms.per_segment },
    };
  }
  if (input.channel === "whatsapp") {
    if (input.provider === "meta") {
      const category = reported?.category ?? input.detail?.category ?? (input.template ? "utility" : "service");
      const billable = reported?.billable ?? input.detail?.billable;
      const pricing = {
        ...(reported?.pricing_model ? { pricing_model: reported.pricing_model } : {}),
        ...(reported?.type ? { pricing_type: reported.type } : {}),
      };
      if (billable === false) {
        // Meta said this one is free: that is the provider's own figure, not an estimate.
        return { amount: 0, currency: rates.whatsapp_meta.currency, source: "provider", units: 0, detail: { category, billable, ...pricing } };
      }
      const rate = metaCategoryRate(rates, category);
      const units = reported?.units ?? input.units ?? 1;
      return {
        amount: round6(units * rate),
        currency: rates.whatsapp_meta.currency,
        source: "estimated",
        units,
        detail: { category, ...(billable !== undefined ? { billable } : {}), ...pricing, rate },
      };
    }
    const units = input.units ?? 1;
    const rate = rates.whatsapp_evolution.per_message;
    return { amount: round6(units * rate), currency: rates.whatsapp_evolution.currency, source: "estimated", units, detail: { rate } };
  }
  const index = input.emailMonthIndex ?? input.detail?.month_index ?? 1;
  const free = index <= rates.email.free_per_month;
  const rate = rates.email.per_1000 / 1000;
  return {
    amount: free ? 0 : round6(rate),
    currency: rates.email.currency,
    source: "estimated",
    units: 1,
    detail: { month_index: index, free_tier: free, rate: round6(rate) },
  };
}

/** Amount in the display currency, or null when there is no FX rate for its currency. */
export function toDisplay(rates: Pick<CostRates, "display_currency" | "fx">, amount: number, currency: string | null): number | null {
  if (!currency || currency === rates.display_currency) return amount;
  const fx = rates.fx[currency];
  return fx ? amount * fx : null;
}

/** Deliveries columns for a cost record. */
export function costColumns(c: CostRecord): Pick<DeliveryRow, "costAmount" | "costCurrency" | "costSource" | "units" | "costDetail"> {
  return { costAmount: c.amount, costCurrency: c.currency, costSource: c.source, units: c.units, costDetail: c.detail };
}

// --- Rate table (env defaults, admin overrides) ------------------------------------------------------------------

const RATES_KEY = "cost_rates";
const CACHE_MS = 30_000;
let cache: { at: number; view: CostRatesView } | null = null;

/** Forget the cached rates (tests, and after an admin change). */
export function resetRatesCache() {
  cache = null;
}

export async function getRatesView(deps: Pick<Deps, "db" | "config">, now = Date.now()): Promise<CostRatesView> {
  if (cache && now - cache.at < CACHE_MS) return cache.view;
  const defaults = envRates(deps.config);
  const [row] = await deps.db.select().from(settings).where(eq(settings.key, RATES_KEY));
  const parsed = row ? CostRatesSchema.safeParse(row.value) : null;
  const view: CostRatesView = parsed?.success
    ? { rates: parsed.data, defaults, source: "settings", updated_at: row!.updatedAt.toISOString(), updated_by: row!.updatedBy ?? null }
    : { rates: defaults, defaults, source: "env", updated_at: null, updated_by: null };
  cache = { at: now, view };
  return view;
}

export async function getRates(deps: Pick<Deps, "db" | "config">): Promise<CostRates> {
  return (await getRatesView(deps)).rates;
}

export async function saveRates(deps: Pick<Deps, "db" | "config">, rates: CostRates, by: string): Promise<CostRatesView> {
  if (rates.fx[rates.display_currency] !== undefined) {
    throw new ApiError(400, "invalid_request", `fx must not list the display currency ${rates.display_currency}`);
  }
  const value = rates as unknown as Record<string, unknown>;
  await deps.db
    .insert(settings)
    .values({ key: RATES_KEY, value, updatedBy: by, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedBy: by, updatedAt: new Date() } });
  resetRatesCache();
  return getRatesView(deps);
}

/** Back to the COST_* environment defaults. */
export async function resetRates(deps: Pick<Deps, "db" | "config">): Promise<CostRatesView> {
  await deps.db.delete(settings).where(eq(settings.key, RATES_KEY));
  resetRatesCache();
  return getRatesView(deps);
}

// --- Recording ---------------------------------------------------------------------------------------------------

export function monthStartUtc(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/** Emails already sent this calendar month (UTC), for the free tier. */
export async function emailsThisMonth(deps: Pick<Deps, "db">, at: Date): Promise<number> {
  const [row] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(deliveries)
    .where(and(eq(deliveries.channel, "email"), gte(deliveries.sentAt, monthStartUtc(at)), lt(deliveries.sentAt, at)));
  return Number(row?.n ?? 0);
}

/** Cost of a delivery the provider just accepted. Never throws: a cost problem must not fail a send. */
export async function costAtSend(
  deps: Pick<Deps, "db" | "config">,
  input: Omit<CostInput, "emailMonthIndex">,
  at = new Date(),
): Promise<CostRecord | undefined> {
  try {
    const rates = await getRates(deps);
    const emailMonthIndex = input.channel === "email" ? (await emailsThisMonth(deps, at)) + 1 : undefined;
    return computeCost(rates, { ...input, emailMonthIndex });
  } catch (err) {
    console.warn(`cost at send: ${(err as Error).message}`);
    return undefined;
  }
}

/** A provider's billing report (Meta pricing, MsgOwl amount) applied to a delivery; undefined when it has none. */
export async function costFromReport(
  deps: Pick<Deps, "db" | "config">,
  d: Pick<DeliveryRow, "channel" | "provider" | "units" | "costDetail" | "costSource" | "costAmount">,
  reported: ProviderCost | undefined,
): Promise<CostRecord | undefined> {
  if (!reported) return undefined;
  try {
    const next = computeCost(await getRates(deps), {
      channel: d.channel,
      provider: d.provider,
      units: d.units,
      detail: d.costDetail,
      reported,
    });
    // The same report again (Meta repeats pricing on sent, delivered and read): nothing to write.
    if (d.costSource === next.source && d.costAmount === next.amount && d.units === next.units && d.costDetail?.category === next.detail.category) {
      return undefined;
    }
    return next;
  } catch (err) {
    console.warn(`provider cost: ${(err as Error).message}`);
    return undefined;
  }
}

// --- Recalculation -----------------------------------------------------------------------------------------------

const BATCH = 500;

/**
 * Re-price estimated costs with the current rates, and give sent deliveries without a cost one (rows from before
 * cost tracking). Provider-reported costs are kept. Works on whole calendar months (UTC) so the email free tier is
 * counted from the first email of each month.
 */
export async function recalculateEstimates(
  deps: Pick<Deps, "db" | "config">,
  opts: { from?: string; to?: string } = {},
  now = new Date(),
): Promise<{ updated: number; filled: number; provider_kept: number; from: string | null; to: string }> {
  const rates = await getRates(deps);
  const from = opts.from ? monthStartUtc(new Date(opts.from)) : null;
  const to = opts.to ? new Date(opts.to) : now;
  let updated = 0;
  let filled = 0;
  let providerKept = 0;
  let month = "";
  let emailIndex = 0;
  let cursor: { sentAt: Date; id: string } | null = null;

  for (;;) {
    const conds = [isNotNull(deliveries.sentAt), lt(deliveries.sentAt, to)];
    if (from) conds.push(gte(deliveries.sentAt, from));
    if (cursor) conds.push(sql`(${deliveries.sentAt}, ${deliveries.id}) > (${cursor.sentAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`);
    const rows = await deps.db
      .select({
        id: deliveries.id,
        channel: deliveries.channel,
        provider: deliveries.provider,
        sentAt: deliveries.sentAt,
        units: deliveries.units,
        costSource: deliveries.costSource,
        costAmount: deliveries.costAmount,
        costDetail: deliveries.costDetail,
        text: sql<string | null>`${deliveries.content}->>'text'`,
      })
      .from(deliveries)
      .where(and(...conds))
      .orderBy(asc(deliveries.sentAt), asc(deliveries.id))
      .limit(BATCH);
    if (rows.length === 0) break;

    for (const r of rows) {
      if (r.channel === "push") continue; // free: no cost recorded
      const sentAt = r.sentAt!;
      let emailMonthIndex: number | undefined;
      if (r.channel === "email") {
        const key = `${sentAt.getUTCFullYear()}-${sentAt.getUTCMonth()}`;
        // `from` is a month start, so every month is walked from its first email.
        if (key !== month) {
          month = key;
          emailIndex = 0;
        }
        emailIndex += 1;
        emailMonthIndex = emailIndex;
      }
      if (r.costSource === "provider") {
        providerKept += 1;
        continue;
      }
      const next = computeCost(rates, {
        channel: r.channel,
        provider: r.provider,
        units: r.units,
        detail: r.costDetail,
        smsText: r.units == null && r.channel === "sms" && r.text ? r.text : undefined,
        emailMonthIndex,
      });
      if (r.costSource === null) filled += 1;
      else if (r.costAmount === next.amount && r.costDetail?.rate === next.detail.rate && r.costDetail?.month_index === next.detail.month_index) continue;
      else updated += 1;
      await deps.db.update(deliveries).set(costColumns(next)).where(eq(deliveries.id, r.id));
    }
    const last = rows[rows.length - 1]!;
    cursor = { sentAt: last.sentAt!, id: last.id };
    if (rows.length < BATCH) break;
  }
  return { updated, filled, provider_kept: providerKept, from: from?.toISOString() ?? null, to: to.toISOString() };
}

// --- SMS balance -------------------------------------------------------------------------------------------------

const BALANCE_KEY = "sms_balance";

export interface StoredBalance {
  provider: string;
  balance: number;
  checked_at: string;
}

/** Balance samples are kept this long. */
export const BALANCE_HISTORY_DAYS = 90;
/** The account burn rate is the trend over this many days. */
export const BURN_WINDOW_DAYS = 7;
const BALANCE_DAY_MS = 86_400_000;
const MIN_BURN_SPAN_MS = 6 * 3_600_000;

/** Store the balance read by the hourly check: the latest value, a sample for the history, and drop old samples. */
export async function storeSmsBalance(deps: Pick<Deps, "db">, provider: string, balance: number, at = new Date()) {
  const value = { provider, balance, checked_at: at.toISOString() };
  await deps.db
    .insert(settings)
    .values({ key: BALANCE_KEY, value, updatedBy: "balance-check", updatedAt: at })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: at } });
  await deps.db.insert(smsBalanceSamples).values({ provider, balance, checkedAt: at });
  await deps.db
    .delete(smsBalanceSamples)
    .where(lt(smsBalanceSamples.checkedAt, new Date(at.getTime() - BALANCE_HISTORY_DAYS * BALANCE_DAY_MS)));
}

export interface BalanceSample {
  /** Epoch milliseconds. */
  t: number;
  balance: number;
}

/** Balance samples since `since`, oldest first. */
export async function readBalanceSamples(deps: Pick<Deps, "db">, since: Date): Promise<BalanceSample[]> {
  const rows = await deps.db
    .select({ checkedAt: smsBalanceSamples.checkedAt, balance: smsBalanceSamples.balance })
    .from(smsBalanceSamples)
    .where(gte(smsBalanceSamples.checkedAt, since))
    .orderBy(asc(smsBalanceSamples.checkedAt));
  return rows.map((r) => ({ t: new Date(r.checkedAt).getTime(), balance: Number(r.balance) }));
}

/**
 * Balance used per day by everything sharing the account: the least-squares slope of the cumulative drop of the
 * balance over time, where increases (top-ups) count as no drop. Null with fewer than two samples or less than
 * 6 hours between the first and the last; 0 when the balance did not go down.
 */
export function balanceBurn(samples: BalanceSample[]): number | null {
  const s = [...samples].sort((a, b) => a.t - b.t);
  if (s.length < 2 || s[s.length - 1]!.t - s[0]!.t < MIN_BURN_SPAN_MS) return null;
  let used = 0;
  const pts = s.map((x, i) => {
    if (i > 0) used += Math.max(0, s[i - 1]!.balance - x.balance);
    return { x: (x.t - s[0]!.t) / BALANCE_DAY_MS, y: used };
  });
  const mx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
  const my = pts.reduce((a, p) => a + p.y, 0) / pts.length;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    num += (p.x - mx) * (p.y - my);
    den += (p.x - mx) ** 2;
  }
  return den > 0 ? Math.max(0, num / den) : null;
}

export async function readSmsBalance(deps: Pick<Deps, "db">): Promise<StoredBalance | null> {
  const [row] = await deps.db.select().from(settings).where(eq(settings.key, BALANCE_KEY));
  const v = row?.value as Partial<StoredBalance> | undefined;
  return v && typeof v.balance === "number" && typeof v.provider === "string" && typeof v.checked_at === "string"
    ? { provider: v.provider, balance: v.balance, checked_at: v.checked_at }
    : null;
}

/** Days the balance lasts at the given daily use, in credits or money (null when nothing is being used). */
export function daysLeft(balance: number, dailyUse: number | null): number | null {
  if (!dailyUse || dailyUse <= 0) return null;
  return Math.max(0, Math.round((balance / dailyUse) * 10) / 10);
}
