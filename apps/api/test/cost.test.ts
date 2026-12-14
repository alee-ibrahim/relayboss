import type { SmsProvider } from "@relayboss/providers";
import { drizzle } from "drizzle-orm/node-postgres";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { parseFxRates } from "../src/config";
import type { Db } from "../src/db/client";
import * as schema from "../src/db/schema";
import { checkSmsBalance } from "../src/jobs/deliver";
import {
  balanceBurn,
  computeCost,
  costAtSend,
  costFromReport,
  daysLeft,
  envRates,
  recalculateEstimates,
  resetRatesCache,
  toDisplay,
} from "../src/services/cost";
import {
  costPointsQuery,
  lastDays,
  monthWindow,
  previousMonth,
  projectMonth,
  smsCreditsQuery,
  toCsv,
  zonedMonthStart,
} from "../src/services/cost-analytics";
import { resolveRange } from "../src/services/analytics";
import { testDeps } from "../src/test-deps";

/** A chainable stand-in for Drizzle: every select resolves to the next queued result; updates are recorded. */
function fakeDb(selects: unknown[][] = []) {
  const inserts: unknown[] = [];
  const updates: unknown[] = [];
  const chain = (result: unknown): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result).then(ok, fail);
        return () => p;
      },
    });
    return p;
  };
  const db = {
    select: () => chain(selects.shift() ?? []),
    update: () => ({
      set: (v: unknown) => {
        updates.push(v);
        return chain([]);
      },
    }),
    delete: () => chain([]),
    insert: () => ({
      values: (v: unknown) => {
        inserts.push(v);
        return chain([]);
      },
    }),
  };
  return { db: db as unknown as Db, inserts, updates };
}

const sqlDb = drizzle.mock({ schema }) as unknown as Db;
const rates = envRates(testDeps().config);

beforeEach(() => resetRatesCache());

describe("cost of a delivery", () => {
  it("counts SMS segments: GSM-7 160/153, UCS-2 (Thaana) 70/67", () => {
    const sms = (text: string) => computeCost(rates, { channel: "sms", provider: "msgowl", smsText: text });
    expect(sms("a".repeat(160))).toMatchObject({ units: 1, amount: 0.2, currency: "MVR", source: "estimated", detail: { encoding: "gsm7" } });
    expect(sms("a".repeat(161)).units).toBe(2);
    expect(sms("a".repeat(307)).units).toBe(3);
    expect(sms("ހ".repeat(70))).toMatchObject({ units: 1, detail: { encoding: "ucs2" } });
    expect(sms("ހ".repeat(71))).toMatchObject({ units: 2, amount: 0.4 });
    expect(sms("ހ".repeat(135)).units).toBe(3);
  });

  it("prefers what MsgOwl reports when it reports a cost or part count", () => {
    expect(computeCost(rates, { channel: "sms", provider: "msgowl", units: 2, reported: { amount: 0.55 } })).toMatchObject({
      amount: 0.55,
      source: "provider",
      units: 2,
    });
    expect(computeCost(rates, { channel: "sms", provider: "msgowl", units: 1, reported: { units: 3 } })).toMatchObject({
      amount: 0.6,
      source: "estimated",
      units: 3,
    });
  });

  it("prices WhatsApp: Evolution free, Meta by category, non-billable as a provider-reported 0", () => {
    const meta = { ...rates, whatsapp_meta: { ...rates.whatsapp_meta, utility: 0.0113, marketing: 0.0732, authentication: 0.0113 } };
    expect(computeCost(meta, { channel: "whatsapp", provider: "evolution" })).toMatchObject({ amount: 0, source: "estimated", units: 1 });
    expect(computeCost(meta, { channel: "whatsapp", provider: "meta" })).toMatchObject({ amount: 0, detail: { category: "service" } });
    expect(computeCost(meta, { channel: "whatsapp", provider: "meta", template: true })).toMatchObject({ amount: 0.0113, currency: "USD" });
    expect(
      computeCost(meta, { channel: "whatsapp", provider: "meta", reported: { billable: true, units: 1, category: "marketing", pricing_model: "PMP" } }),
    ).toMatchObject({ amount: 0.0732, source: "estimated", detail: { category: "marketing", pricing_model: "PMP", rate: 0.0732 } });
    expect(computeCost(meta, { channel: "whatsapp", provider: "meta", reported: { category: "authentication_international", billable: true } }).amount).toBe(0.0113);
    expect(computeCost(meta, { channel: "whatsapp", provider: "meta", reported: { billable: false, units: 0, category: "service" } })).toMatchObject({
      amount: 0,
      source: "provider",
      units: 0,
    });
  });

  it("gives every calendar month 3,000 free emails, then $0.35 per 1,000", () => {
    expect(computeCost(rates, { channel: "email", provider: "cloudflare", emailMonthIndex: 3000 })).toMatchObject({
      amount: 0,
      detail: { free_tier: true, month_index: 3000 },
    });
    expect(computeCost(rates, { channel: "email", provider: "cloudflare", emailMonthIndex: 3001 })).toMatchObject({
      amount: 0.00035,
      currency: "USD",
      detail: { free_tier: false },
    });
  });

  it("converts to the display currency", () => {
    expect(toDisplay(rates, 1, "USD")).toBeCloseTo(15.42);
    expect(toDisplay(rates, 2, "MVR")).toBe(2);
    expect(toDisplay(rates, 2, "EUR")).toBeNull();
    expect(parseFxRates(" usd=15.42, EUR = 16.6")).toEqual({ USD: 15.42, EUR: 16.6 });
    expect(() => parseFxRates("USD:15")).toThrow(/COST_FX_RATES/);
  });
});

describe("recording cost", () => {
  it("numbers an email within its month at send time", async () => {
    const { db } = fakeDb([[], [{ n: 3000 }]]);
    const cost = await costAtSend({ ...testDeps(), db }, { channel: "email", provider: "cloudflare" }, new Date("2026-03-10T00:00:00Z"));
    expect(cost).toMatchObject({ amount: 0.00035, detail: { month_index: 3001 } });
  });

  it("uses rates an admin saved over the environment defaults", async () => {
    const saved = { ...rates, sms: { per_segment: 0.25, currency: "MVR" } };
    const { db } = fakeDb([[{ key: "cost_rates", value: saved, updatedBy: "Admin", updatedAt: new Date() }]]);
    const cost = await costAtSend({ ...testDeps(), db }, { channel: "sms", provider: "msgowl", smsText: "hello" });
    expect(cost).toMatchObject({ amount: 0.25, units: 1 });
  });

  it("applies a Meta pricing report once", async () => {
    const deps = { ...testDeps(), db: fakeDb().db };
    const d = { channel: "whatsapp" as const, provider: "meta", units: 1, costDetail: { category: "service" }, costSource: "estimated" as const, costAmount: 0 };
    const free = await costFromReport(deps, d, { billable: false, units: 0, category: "service" });
    expect(free).toMatchObject({ source: "provider", amount: 0 });
    expect(await costFromReport(deps, { ...d, costSource: "provider", units: 0 }, { billable: false, units: 0, category: "service" })).toBeUndefined();
    expect(await costFromReport(deps, d, undefined)).toBeUndefined();
  });

  it("stores the SMS balance on the hourly check", async () => {
    const { db, inserts } = fakeDb();
    const sms = { name: "msgowl", getBalance: async () => 130.63 } as unknown as SmsProvider;
    expect(await checkSmsBalance({ ...testDeps({ providers: { sms } }), db }, Date.now() + 10 * 3_600_000)).toBe(130.63);
    expect(inserts).toEqual([
      expect.objectContaining({ key: "sms_balance", value: expect.objectContaining({ provider: "msgowl", balance: 130.63 }) }),
      expect.objectContaining({ provider: "msgowl", balance: 130.63, checkedAt: expect.any(Date) }),
    ]);
  });

  it("alerts when the balance lasts fewer than SMS_BALANCE_ALERT_DAYS at the account burn rate", async () => {
    const now = Date.now() + 50 * 3_600_000;
    const day = 86_400_000;
    // Other systems share the account: 1,000 credits a day gone, whatever RelayBoss sends.
    const { db } = fakeDb([
      [0, 1, 2, 3].map((i) => ({ checkedAt: new Date(now - (3 - i) * day), balance: 8_000 - i * 1_000 })),
    ]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const sms = { name: "msgowl", getBalance: async () => 5_000 } as unknown as SmsProvider;
    expect(await checkSmsBalance({ ...testDeps({ providers: { sms } }), db }, now)).toBe(5_000);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("1000 credits a day, the msgowl balance lasts about 5 days, fewer than the alert threshold of 14 days"));
    errors.mockRestore();
  });

  it("alerts in SMS credits when the balance is below SMS_BALANCE_ALERT_BELOW", async () => {
    const { db } = fakeDb();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const sms = { name: "msgowl", getBalance: async () => 15_000 } as unknown as SmsProvider;
    const deps = testDeps({ providers: { sms } });
    deps.config.SMS_BALANCE_ALERT_BELOW = 20_000;
    // The hourly throttle is module state: run later than the previous test's 50 h.
    expect(await checkSmsBalance({ ...deps, db }, Date.now() + 90 * 3_600_000)).toBe(15_000);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("15000 SMS credits left, below the alert threshold of 20000 credits"));
    errors.mockRestore();
  });

  it("re-prices estimates, fills missing costs and keeps provider costs", async () => {
    const sentAt = new Date("2026-03-02T00:00:00Z");
    const row = (over: Record<string, unknown>) => ({
      id: "d",
      channel: "sms",
      provider: "msgowl",
      sentAt,
      units: null,
      costSource: null,
      costAmount: null,
      costDetail: null,
      text: null,
      ...over,
    });
    const { db, updates } = fakeDb([
      [],
      [
        row({ id: "1", units: 2, costSource: "estimated", costAmount: 0.3, costDetail: { rate: 0.15 } }),
        row({ id: "2", text: "ހ".repeat(71) }),
        row({ id: "3", costSource: "provider", costAmount: 0.5, units: 1 }),
        row({ id: "4", channel: "email", provider: "cloudflare" }),
        row({ id: "5", units: 1, costSource: "estimated", costAmount: 0.2, costDetail: { rate: 0.2 } }),
      ],
    ]);
    const res = await recalculateEstimates({ ...testDeps(), db }, { from: "2026-03-15T00:00:00Z" }, new Date("2026-04-01T00:00:00Z"));
    expect(res).toEqual({ updated: 1, filled: 2, provider_kept: 1, from: "2026-03-01T00:00:00.000Z", to: "2026-04-01T00:00:00.000Z" });
    expect(updates).toEqual([
      expect.objectContaining({ costAmount: 0.4, units: 2, costSource: "estimated" }),
      expect.objectContaining({ costAmount: 0.4, units: 2, costDetail: expect.objectContaining({ encoding: "ucs2" }) }),
      expect.objectContaining({ costAmount: 0, costCurrency: "USD", costDetail: expect.objectContaining({ month_index: 1 }) }),
    ]);
  });
});

describe("cost analytics", () => {
  const NOW = new Date("2026-03-16T00:00:00Z");

  it("finds calendar months in a time zone and projects the month", () => {
    expect(zonedMonthStart(2026, 3, "Asia/Karachi").toISOString()).toBe("2026-02-28T19:00:00.000Z");
    expect(zonedMonthStart(2026, 13, "UTC").toISOString()).toBe("2027-01-01T00:00:00.000Z");
    const w = monthWindow(NOW, "UTC");
    expect(w).toMatchObject({ month: "2026-03" });
    expect(w.prev.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(projectMonth(150, w.start, w.next, NOW)).toEqual({ projected: 310, days_elapsed: 15, days_in_month: 31 });
    expect(previousMonth(new Date("2026-01-05T00:00:00Z"), "UTC")).toBe("2025-12");
    expect(daysLeft(100, 12.5)).toBe(8);
    expect(daysLeft(100, null)).toBeNull();
    expect(daysLeft(188_799, 1_000)).toBe(188.8);
    expect(lastDays(NOW, "Asia/Karachi", 3)).toEqual(["2026-03-14", "2026-03-15", "2026-03-16"]);
    expect(lastDays(NOW, "UTC", 2)).toEqual(["2026-03-15", "2026-03-16"]);
  });

  it("takes the account burn from the balance's drops, leaving top-ups out", () => {
    const hour = 3_600_000;
    const t0 = NOW.getTime() - 7 * 24 * hour;
    // 50 credits an hour (1,200 a day) for 7 days, with a 10,000 credit top-up half way.
    const samples = Array.from({ length: 169 }, (_, i) => ({ t: t0 + i * hour, balance: 20_000 - i * 50 + (i >= 84 ? 10_000 : 0) }));
    const burn = balanceBurn([...samples].reverse())!;
    expect(burn).toBeGreaterThan(1_170);
    expect(burn).toBeLessThanOrEqual(1_200);
    expect(balanceBurn(samples.slice(0, 2))).toBeNull(); // 1 hour of history is too little
    expect(balanceBurn([{ t: t0, balance: 500 }])).toBeNull();
    expect(balanceBurn([{ t: t0, balance: 500 }, { t: t0 + 24 * hour, balance: 500 }])).toBe(0);
    expect(balanceBurn([{ t: t0, balance: 500 }, { t: t0 + 12 * hour, balance: 400 }])).toBeCloseTo(200);
  });

  it("counts SMS credits from recorded segments per local day", () => {
    const q = smsCreditsQuery(sqlDb, NOW, "Asia/Karachi").toSQL();
    expect(q.sql).toMatch(/sum\([^)]*"units"\)/);
    expect(q.sql).toMatch(/"channel" = \$\d/);
    expect(q.sql).toMatch(/group by 1/);
  });

  it("only sums deliveries that have a cost", () => {
    const r = resolveRange({ from: "2026-03-01T00:00:00Z", to: "2026-03-04T00:00:00Z" }, NOW);
    const q = costPointsQuery(sqlDb, r).toSQL();
    expect(q.sql).toMatch(/"cost_source" is not null/);
    expect(q.sql).toMatch(/group by 1, 2, 3/);
  });

  it("returns cost in the display currency with month totals and SMS balance burn", async () => {
    const { db } = fakeDb([
      [], // rates (env)
      [
        { t: "2026-03-01", channel: "sms", currency: "MVR", cost: 2 },
        { t: "2026-03-01", channel: "email", currency: "USD", cost: 1 },
        { t: "2026-03-02", channel: "whatsapp", currency: "EUR", cost: 5 },
      ],
      [
        { channel: "sms", currency: "MVR", cost: 2, estimated: 2, units: 10, n: 8 },
        { channel: "email", currency: "USD", cost: 1, estimated: 1, units: 4000, n: 4000 },
        { channel: "whatsapp", currency: "EUR", cost: 5, estimated: 5, units: 1, n: 1 },
      ],
      [
        { app: "helpdesk", channel: "sms", currency: "MVR", cost: 2, units: 10, n: 8 },
        { app: "hr", channel: "email", currency: "USD", cost: 1, units: 4000, n: 4000 },
      ],
      [{ channel: "sms", sender: "Example", currency: "MVR", cost: 2, units: 10, n: 8 }],
      [{ total: 100, delivered: 90, partial: 0, failed: 10, inFlight: 0 }],
      [{ currency: "MVR", mtd: 15, prev: 40 }],
      [{ key: "sms_balance", value: { provider: "msgowl", balance: 7_000, checked_at: "2026-03-15T23:00:00.000Z" }, updatedAt: NOW }],
      [
        { day: "2026-03-14", credits: 300 },
        { day: "2026-03-15", credits: 400 },
      ], // SMS credits over 7 days -> 100 a day
      // Balance samples (30 days): the one 8 days ago is outside the 7-day burn window (the rise after it is a top-up).
      [
        [8, 3_000],
        [6, 10_000],
        [4, 9_000],
        [2, 8_000],
      ].map(([d, balance]) => ({ checkedAt: new Date(Date.now() - d! * 86_400_000), balance })), // -> 500 a day
    ]);
    const res = await createApp(testDeps({ db })).request(
      "/admin/api/analytics/cost?from=2026-03-01T00:00:00Z&to=2026-03-04T00:00:00Z",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { channels: unknown[]; month: Record<string, number> };
    expect(body).toMatchObject({
      display_currency: "MVR",
      points: [
        { t: "2026-03-01", sms: 2, email: 15.42, total: 17.42 },
        { t: "2026-03-02", whatsapp: 0, total: 0 },
        { t: "2026-03-03", total: 0 },
      ],
      totals: { cost: 17.42, messages: 100, delivered_messages: 90, cost_per_message: 0.1742, cost_per_delivered_message: 0.1936 },
      apps: [
        { app: "hr", cost: 15.42 },
        { app: "helpdesk", cost: 2 },
      ],
      senders: [{ channel: "sms", sender: "Example", cost: 2 }],
      sms_balance: {
        unit: "credits",
        balance: 7_000,
        currency: "MVR",
        daily_credits: 100,
        daily_spend: 20,
        estimated_value: 1_400,
        // Other systems use the same account: the balance drops 500 a day, RelayBoss sends 100 of them.
        account_daily_burn: 500,
        account_days_left: 14,
        days_left: 14,
        days_left_basis: "account",
        relayboss_daily: 100,
        relayboss_share: 0.2,
        alert_days: 14,
      },
      unconverted: [{ currency: "EUR", amount: 5 }],
    });
    expect((body as unknown as { sms_balance: { history: unknown[] } }).sms_balance.history).toHaveLength(4);
    expect(body.channels).toContainEqual({ channel: "email", cost: 15.42, units: 4000, deliveries: 4000, cost_per_delivery: 0.0039 });
    expect(body.month.month_to_date).toBe(15);
    expect(body.month.previous_month).toBe(40);
  });

  it("reads a money balance when MSGOWL_BALANCE_UNIT=currency", async () => {
    const { db } = fakeDb([
      [], // rates (env)
      [],
      [],
      [],
      [],
      [{ total: 0, delivered: 0, partial: 0, failed: 0, inFlight: 0 }],
      [],
      [{ key: "sms_balance", value: { provider: "msgowl", balance: 70, checked_at: "2026-03-15T23:00:00.000Z" }, updatedAt: NOW }],
      [{ day: "2026-03-15", credits: 350 }],
      [{ cost: 70 }], // SMS spend over 7 days -> 10 a day
    ]);
    const deps = testDeps({ db });
    deps.config.MSGOWL_BALANCE_UNIT = "currency";
    const res = await createApp(deps).request("/admin/api/analytics/cost?from=2026-03-01T00:00:00Z&to=2026-03-04T00:00:00Z");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sms_balance: { credits_by_day: unknown[] } };
    expect(body.sms_balance).toMatchObject({ unit: "currency", balance: 70, daily_credits: 50, daily_spend: 10, days_left: 7, estimated_value: null });
    // No balance history yet: days left fall back to RelayBoss's own spend.
    expect(body.sms_balance).toMatchObject({ days_left_basis: "relayboss", account_daily_burn: null, relayboss_daily: 10, relayboss_share: null, history: [] });
    expect(body.sms_balance.credits_by_day).toHaveLength(7);
  });

  it("exports a month's cost per app as CSV", async () => {
    const { db } = fakeDb([
      [],
      [
        { app: "helpdesk", channel: "sms", currency: "MVR", cost: 2, units: 10, n: 8 },
        { app: "helpdesk", channel: "whatsapp", currency: "USD", cost: 0, units: 30, n: 30 },
        { app: "hr", channel: "email", currency: "USD", cost: 1, units: 4000, n: 4000 },
      ],
      [
        { id: "helpdesk", name: "Helpdesk, tier 1" },
        { id: "hr", name: "=HR" },
      ],
    ]);
    const res = await createApp(testDeps({ db })).request("/admin/api/analytics/cost/export.csv?month=2026-02");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/csv/);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="relayboss-cost-2026-02.csv"');
    expect((await res.text()).split("\r\n")).toEqual([
      "month,app,app_name,whatsapp_messages,whatsapp_cost_MVR,sms_segments,sms_cost_MVR,emails,email_cost_MVR,total_cost_MVR,notes",
      '2026-02,helpdesk,"Helpdesk, tier 1",30,0.00,10,2.00,0,0.00,2.00,',
      "2026-02,hr,'=HR,0,0.00,0,0.00,4000,15.42,15.42,",
      "2026-02,TOTAL,,30,0.00,10,2.00,4000,15.42,17.42,",
      "",
    ]);
    expect(toCsv([["a\"b"]])).toBe('"a""b"\r\n');
  });

  it("validates and saves rates, and rejects the display currency in fx", async () => {
    const { db, inserts } = fakeDb([[{ key: "cost_rates", value: rates, updatedBy: "Local development", updatedAt: NOW }]]);
    const app = createApp(testDeps({ db }));
    const put = (body: unknown) =>
      app.request("/admin/api/settings/cost-rates", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await put({ ...rates, sms: { per_segment: -1, currency: "MVR" } })).status).toBe(400);
    expect((await put({ ...rates, fx: { MVR: 1 } })).status).toBe(400);
    const ok = await put(rates);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ source: "settings", updated_by: "Local development" });
    expect(inserts).toContainEqual(expect.objectContaining({ key: "cost_rates" }));
  });

  it("documents the cost endpoints in the OpenAPI document", async () => {
    const doc = (await (await createApp(testDeps()).request("/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        "/admin/api/analytics/cost",
        "/admin/api/analytics/cost/export.csv",
        "/admin/api/settings/cost-rates",
        "/admin/api/costs/recalculate",
      ]),
    );
  });
});
