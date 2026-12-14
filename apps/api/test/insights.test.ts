import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import * as schema from "../src/db/schema";
import { sentContent } from "../src/jobs/deliver";
import {
  bucketKeys,
  channelStatsQuery,
  getChannelStats,
  failuresQuery,
  ratio,
  resolveRange,
  topAppsQuery,
  volumeQuery,
} from "../src/services/analytics";
import { decodeCursor, displayStatus, encodeCursor, messageListQuery } from "../src/services/message-log";
import { contentCutoff } from "../src/services/retention";
import { testDeps } from "../src/test-deps";

/** A chainable stand-in for Drizzle: every select resolves to the next queued result. */
function fakeDb(selects: unknown[][] = []) {
  const inserts: unknown[] = [];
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
    update: () => chain(undefined),
    delete: () => chain([]),
    insert: () => ({
      values: (v: unknown) => {
        inserts.push(v);
        return chain([]);
      },
    }),
  };
  return { db: db as unknown as Db, inserts };
}

/** Builds SQL without a connection, to check the shape of the aggregate queries. */
const sqlDb = drizzle.mock({ schema }) as unknown as Db;

const NOW = new Date("2026-03-10T12:00:00Z");
const range = resolveRange({ from: "2026-03-01T00:00:00Z", to: "2026-03-04T00:00:00Z", app: "helpdesk" }, NOW);

describe("analytics ranges and buckets", () => {
  it("defaults to the last 30 days in UTC with daily buckets", () => {
    const r = resolveRange({}, NOW);
    expect(r.to).toEqual(NOW);
    expect(r.from).toEqual(new Date("2026-02-08T12:00:00Z"));
    expect(r.tz).toBe("UTC");
    expect(r.bucket).toBe("day");
  });

  it("uses hourly buckets up to two days and validates input", () => {
    expect(resolveRange({ from: "2026-03-09T12:00:00Z" }, NOW).bucket).toBe("hour");
    expect(() => resolveRange({ from: "2026-03-10T00:00:00Z", to: "2026-03-09T00:00:00Z" }, NOW)).toThrow(/before/);
    expect(() => resolveRange({ from: "2024-01-01T00:00:00Z" }, NOW)).toThrow(/at most/);
    expect(() => resolveRange({ tz: "Mars/Olympus" }, NOW)).toThrow(/time zone/);
  });

  it("lists every bucket, in the requested time zone", () => {
    expect(bucketKeys(range)).toEqual(["2026-03-01", "2026-03-02", "2026-03-03"]);
    // UTC+5: the first UTC day starts at 05:00 local, the last ends at 04:59 local on the 4th.
    expect(bucketKeys({ ...range, tz: "Indian/Maldives" })).toEqual(["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"]);
    const hours = bucketKeys({ from: new Date("2026-03-01T22:00:00Z"), to: new Date("2026-03-02T01:00:00Z"), tz: "UTC", bucket: "hour" });
    expect(hours).toEqual(["2026-03-01 22:00", "2026-03-01 23:00", "2026-03-02 00:00"]);
  });

  it("rounds rates and avoids dividing by zero", () => {
    expect(ratio(1, 3)).toBe(0.3333);
    expect(ratio(0, 0)).toBeNull();
  });
});

describe("analytics SQL", () => {
  it("buckets deliveries by local time and channel within the range", () => {
    const q = volumeQuery(sqlDb, { ...range, tz: "Indian/Maldives" }).toSQL();
    expect(q.sql).toContain("to_char(timezone($1::text, \"messages\".\"created_at\"), 'YYYY-MM-DD')");
    expect(q.sql).toContain("inner join \"messages\"");
    expect(q.sql).toContain("group by 1, 2");
    expect(q.sql).toContain("not in ('skipped', 'cancelled')");
    expect(q.params).toEqual(expect.arrayContaining(["Indian/Maldives", "helpdesk"]));
  });

  it("computes rates, fallback and time to deliver per channel in one pass", () => {
    const q = channelStatsQuery(sqlDb, range).toSQL();
    expect(q.sql).toContain("percentile_cont(0.5) within group");
    expect(q.sql).toContain("\"deliveries\".\"superseded_by\" is not null");
    expect(q.sql).toContain("group by \"deliveries\".\"channel\"");
    expect(q.sql).toMatch(/"messages"\."created_at" >= \$\d/);
    expect(q.sql).toMatch(/"messages"\."created_at" < \$\d/);
  });

  it("rates deliveries over those a provider answered for: sent counts as accepted, not failed", async () => {
    const q = channelStatsQuery(sqlDb, range).toSQL().sql;
    expect(q).toContain("in ('sent', 'delivered', 'read', 'failed')");
    const rows = [
      { channel: "whatsapp", total: 4, delivered: 3, read: 1, accepted: 0, settled: 3, failed: 0, inFlight: 1, skipped: 0, fallback: 0, median: 3.9, p90: 5 },
      { channel: "email", total: 4, delivered: 1, read: 0, accepted: 2, settled: 4, failed: 1, inFlight: 2, skipped: 0, fallback: 0, median: 4, p90: 4 },
    ];
    const { db } = fakeDb([rows]);
    const stats = await getChannelStats({ db }, { from: "2026-03-01T00:00:00Z", to: "2026-03-02T00:00:00Z", tz: "Indian/Maldives" }, NOW);
    const wa = stats.channels.find((c) => c.channel === "whatsapp")!;
    const email = stats.channels.find((c) => c.channel === "email")!;
    const sms = stats.channels.find((c) => c.channel === "sms")!;
    expect(wa).toMatchObject({ delivery_rate: 1, failure_rate: 0, median_seconds_to_deliver: 3.9 });
    expect(email).toMatchObject({ accepted: 2, settled: 4, delivery_rate: 0.25, accepted_rate: 0.75, failure_rate: 0.25 });
    expect(sms).toMatchObject({ total: 0, delivery_rate: null, accepted_rate: null });
  });

  it("ranks apps and groups failures by reason", () => {
    expect(topAppsQuery(sqlDb, range).toSQL().sql).toContain("order by count(*) desc limit");
    const f = failuresQuery(sqlDb, range).toSQL().sql;
    expect(f).toContain("coalesce(\"deliveries\".\"reason\", \"deliveries\".\"error_code\", left(\"deliveries\".\"error\", 120), 'unknown')");
    expect(f).toContain("in ('failed', 'skipped')");
  });
});

describe("message log query", () => {
  const deps = testDeps();

  it("pages with a (created_at, id) cursor and filters deliveries with EXISTS", () => {
    const cursor = encodeCursor("2026-03-01T10:00:00.123456Z", "6f1c2b9e-0000-4000-8000-000000000000");
    const q = messageListQuery(sqlDb, deps, { limit: 50, cursor, channel: "sms", delivery_status: "failed", app: "helpdesk" }).toSQL();
    expect(q.sql).toContain('("messages"."created_at", "messages"."id") < (');
    expect(q.sql).toContain("exists (select 1 from \"deliveries\"");
    expect(q.sql).toContain("order by \"messages\".\"created_at\" desc, \"messages\".\"id\" desc");
    expect(q.params).toEqual(expect.arrayContaining(["2026-03-01T10:00:00.123456Z", "sms", "failed", "helpdesk"]));
  });

  it("searches by exact id, email, phone or idempotency key", () => {
    const byId = messageListQuery(sqlDb, deps, { limit: 10, q: "6F1C2B9E-0000-4000-8000-000000000000" }).toSQL();
    expect(byId.params).toContain("6f1c2b9e-0000-4000-8000-000000000000");
    expect(messageListQuery(sqlDb, deps, { limit: 10, q: "Someone@Example.com" }).toSQL().params).toContain("someone@example.com");
    expect(messageListQuery(sqlDb, deps, { limit: 10, q: "7771234" }).toSQL().params).toContain("9607771234");
    expect(messageListQuery(sqlDb, deps, { limit: 10, q: "order-42" }).toSQL().params).toContain("order-42");
  });

  it("round-trips cursors and rejects tampered ones", () => {
    const c = encodeCursor("2026-03-01T10:00:00.123456Z", "6f1c2b9e-0000-4000-8000-000000000000");
    expect(decodeCursor(c)).toEqual({ createdAt: "2026-03-01T10:00:00.123456Z", id: "6f1c2b9e-0000-4000-8000-000000000000" });
    expect(() => decodeCursor(Buffer.from("x|'; drop table").toString("base64url"))).toThrow(/invalid cursor/);
  });

  it("shows pending as queued and superseded WhatsApp as fallback", () => {
    expect(displayStatus({ status: "pending", supersededBy: null })).toBe("queued");
    expect(displayStatus({ status: "sent", supersededBy: "x" })).toBe("fallback");
    expect(displayStatus({ status: "read", supersededBy: null })).toBe("read");
  });
});

const msgId = "6f1c2b9e-0000-4000-8000-000000000001";
const waId = "6f1c2b9e-0000-4000-8000-0000000000a1";
const smsId = "6f1c2b9e-0000-4000-8000-0000000000a2";
const t0 = new Date("2026-03-01T10:00:00Z");

const messageRow = {
  id: msgId,
  appId: "helpdesk",
  idempotencyKey: "order-42",
  content: { subject: "Visitor", text: "Alex replied to #1042." },
  toPhone: "9607771234",
  toEmail: null,
  toUser: null,
  requestedChannels: "auto",
  smsFallback: true,
  senders: { sms: "Example" },
  attachments: [],
  status: "delivered",
  apiKeyId: "k1",
  adminTokenId: null,
  redactedAt: null,
  createdAt: t0,
  updatedAt: t0,
};

const delivery = (over: Record<string, unknown>) => ({
  messageId: msgId,
  provider: null,
  providerMessageId: null,
  reason: null,
  error: null,
  attempts: 1,
  supersededBy: null,
  content: null,
  providerResponse: null,
  sentAt: null,
  deliveredAt: null,
  costAmount: null,
  costCurrency: null,
  costSource: null,
  units: null,
  costDetail: null,
  createdAt: t0,
  updatedAt: t0,
  ...over,
});

describe("admin read endpoints", () => {
  it("lists a page with channel badges and a next cursor", async () => {
    const rows = [
      { ...messageRow, cursorAt: "2026-03-01T10:00:00.000001Z" },
      { ...messageRow, id: "6f1c2b9e-0000-4000-8000-000000000002", cursorAt: "2026-03-01T09:00:00.000000Z" },
    ];
    const ds = [
      { id: waId, messageId: msgId, channel: "whatsapp", status: "sent", supersededBy: smsId },
      { id: smsId, messageId: msgId, channel: "sms", status: "delivered", supersededBy: null },
    ];
    const { db } = fakeDb([rows, ds]);
    const res = await createApp(testDeps({ db })).request("/admin/api/messages?limit=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ channels: unknown[] }>; next_cursor: string };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.channels).toEqual([
      { delivery_id: waId, channel: "whatsapp", status: "fallback" },
      { delivery_id: smsId, channel: "sms", status: "delivered" },
    ]);
    expect(decodeCursor(body.next_cursor)).toEqual({ createdAt: "2026-03-01T10:00:00.000001Z", id: msgId });
  });

  it("rejects a bad cursor or filter with 400", async () => {
    const app = createApp(testDeps({ db: fakeDb().db }));
    expect((await app.request("/admin/api/messages?cursor=bm9wZQ")).status).toBe(400);
    expect((await app.request("/admin/api/messages?channel=fax")).status).toBe(400);
  });

  it("returns the message as sent, its timeline and request metadata", async () => {
    const content = sentContent(testDeps().config, { to: "9607771234", from: "Example", text: "ޒިޔާރަތްކުރާ މީހާ އައިސްފި" });
    const { db } = fakeDb([
      [{ m: messageRow, key: { id: "k1", name: "helpdesk prod", prefix: "rb_helpdesk_ab" }, token: null }],
      [
        delivery({ id: waId, channel: "whatsapp", status: "sent", supersededBy: smsId }),
        delivery({ id: smsId, channel: "sms", status: "delivered", content, deliveredAt: new Date("2026-03-01T10:11:00Z") }),
      ],
      [
        { id: 1, deliveryId: waId, status: "pending", detail: null, at: t0 },
        { id: 2, deliveryId: smsId, status: "pending", detail: { fallback_for: waId }, at: t0 },
      ],
    ]);
    const res = await createApp(testDeps({ db })).request(`/admin/api/messages/${msgId}`);
    expect(res.status).toBe(200);
    const m = (await res.json()) as Record<string, unknown> & { deliveries: Array<Record<string, unknown>>; events: unknown[] };
    expect(m).toMatchObject({ idempotency_key: "order-42", api_key: { name: "helpdesk prod" }, content: { text: "Alex replied to #1042." }, redacted: false });
    expect(m.deliveries[0]).toMatchObject({ display_status: "fallback", superseded_by: smsId });
    expect(m.deliveries[1]).toMatchObject({ fallback_for: waId, delivered_at: "2026-03-01T10:11:00.000Z", content: { text: content.text } });
    expect(m.events).toEqual([expect.objectContaining({ channel: "whatsapp" }), expect.objectContaining({ channel: "sms" })]);
  });

  it("hides the content when content redaction is on", async () => {
    const deps = testDeps();
    const { db } = fakeDb([[{ m: messageRow, key: null, token: null }], []]);
    const res = await createApp({ ...deps, db, config: { ...deps.config, MESSAGE_CONTENT_REDACT: true } }).request(`/admin/api/messages/${msgId}`);
    expect(await res.json()).toMatchObject({ content: null, redacted: true, api_key: null });
  });

  it("404s an unknown message", async () => {
    const res = await createApp(testDeps({ db: fakeDb([[]]).db })).request(`/admin/api/messages/${msgId}`);
    expect(res.status).toBe(404);
  });

  it("fills empty buckets in the volume series", async () => {
    const { db } = fakeDb([
      [
        { t: "2026-03-01", channel: "whatsapp", n: 4 },
        { t: "2026-03-01", channel: "sms", n: 1 },
        { t: "2026-03-03", channel: "email", n: 2 },
      ],
    ]);
    const res = await createApp(testDeps({ db })).request(
      "/admin/api/analytics/volume?from=2026-03-01T00:00:00Z&to=2026-03-04T00:00:00Z",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      bucket: "day",
      points: [
        { t: "2026-03-01", whatsapp: 4, sms: 1, email: 0, total: 5 },
        { t: "2026-03-02", whatsapp: 0, sms: 0, email: 0, total: 0 },
        { t: "2026-03-03", whatsapp: 0, sms: 0, email: 2, total: 2 },
      ],
    });
  });

  it("derives per-channel rates, fallback rate and medians", async () => {
    const { db } = fakeDb([
      [
        { channel: "whatsapp", total: 10, delivered: 6, read: 3, accepted: 3, settled: 10, failed: 1, inFlight: 1, skipped: 2, fallback: 2, median: 4.24, p90: 30 },
        { channel: "sms", total: 4, delivered: 3, read: 0, accepted: 0, settled: 4, failed: 1, inFlight: 0, skipped: 0, fallback: 0, median: 12, p90: 20 },
      ],
    ]);
    const res = await createApp(testDeps({ db })).request("/admin/api/analytics/channels");
    const body = (await res.json()) as { channels: Array<Record<string, unknown>> };
    expect(body.channels).toEqual([
      expect.objectContaining({ channel: "whatsapp", delivery_rate: 0.6, failure_rate: 0.1, fallback_rate: 0.2, median_seconds_to_deliver: 4.2 }),
      expect.objectContaining({ channel: "sms", delivery_rate: 0.75, fallback_rate: null }),
      expect.objectContaining({ channel: "email", total: 0, delivery_rate: null, median_seconds_to_deliver: null }),
      expect.objectContaining({ channel: "push", total: 0, delivery_rate: null }),
    ]);
  });

  it("returns totals, top apps and failures", async () => {
    const { db } = fakeDb([
      [{ total: 9, delivered: 6, sent: 0, partial: 1, failed: 1, inFlight: 1 }],
      [{ app: "helpdesk", total: 9, delivered: 6, partial: 1, failed: 1 }],
      [{ channel: "whatsapp", reason: "not_on_whatsapp", n: 2 }],
    ]);
    const res = await createApp(testDeps({ db })).request("/admin/api/analytics/breakdown?app=helpdesk");
    expect(await res.json()).toMatchObject({
      totals: { total: 9, in_flight: 1 },
      apps: [{ app: "helpdesk", delivered: 6 }],
      failures: [{ channel: "whatsapp", reason: "not_on_whatsapp", count: 2 }],
    });
  });

  it("lets an admin token with admin:read read analytics", async () => {
    const tokenRow = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "agent",
      prefix: "rba_abc",
      tokenHash: "h",
      scopes: ["admin:read"],
      createdBy: "u1",
      createdByName: "Admin",
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
      lastUsedAt: new Date(),
      revokedAt: null,
    };
    const { db, inserts } = fakeDb([[tokenRow], []]);
    const res = await createApp(testDeps({ db })).request("/admin/api/analytics/channels", { headers: { authorization: "Bearer rba_x" } });
    expect(res.status).toBe(200);
    expect(inserts).toEqual([expect.objectContaining({ actorKind: "token", action: "GET /admin/api/analytics/channels" })]);
  });

  it("documents the admin read endpoints in the OpenAPI document", async () => {
    const doc = (await (await createApp(testDeps()).request("/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        "/admin/api/messages",
        "/admin/api/messages/{id}",
        "/admin/api/analytics/volume",
        "/admin/api/analytics/channels",
        "/admin/api/analytics/breakdown",
      ]),
    );
  });
});

describe("content retention", () => {
  it("stores bodies unless redaction is on", () => {
    const c = { to: "a@example.com", from: "hr@example.com", subject: "Hi", text: "Hello", html: "<p>Hello</p>" };
    expect(sentContent({ MESSAGE_CONTENT_REDACT: false }, c)).toMatchObject({ subject: "Hi", html: "<p>Hello</p>", redacted: false });
    expect(sentContent({ MESSAGE_CONTENT_REDACT: true }, c)).toEqual({
      to: "a@example.com",
      from: "hr@example.com",
      from_name: null,
      reply_to: null,
      subject: null,
      text: null,
      html: null,
      whatsapp_template: null,
      redacted: true,
    });
  });

  it("keeps content for the retention period, or a day when redacting", () => {
    expect(contentCutoff({ MESSAGE_CONTENT_RETENTION_DAYS: 90, MESSAGE_CONTENT_REDACT: false }, NOW)).toEqual(new Date("2025-12-10T12:00:00Z"));
    expect(contentCutoff({ MESSAGE_CONTENT_RETENTION_DAYS: 90, MESSAGE_CONTENT_REDACT: true }, NOW)).toEqual(new Date("2026-03-09T12:00:00Z"));
  });
});
