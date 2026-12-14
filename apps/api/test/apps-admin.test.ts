import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import { pingWebhook } from "../src/jobs/notify";
import { signWebhook } from "../src/lib/crypto";
import { testDeps } from "../src/test-deps";

/**
 * A chainable stand-in for Drizzle: selects resolve to the next queued select result, updates/deletes to the next
 * queued write result. Writes and audit inserts are recorded.
 */
function fakeDb(selects: unknown[][] = [], writes: unknown[][] = []) {
  const inserts: Record<string, unknown>[] = [];
  const updates: unknown[] = [];
  const deletes: number[] = [];
  const chain = (result: () => unknown, onSet?: (v: unknown) => void): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, fail);
        if (prop === "set" && onSet) return (v: unknown) => (onSet(v), p);
        return () => p;
      },
    });
    return p;
  };
  const db = {
    select: () => chain(() => selects.shift() ?? []),
    update: () => chain(() => writes.shift() ?? [], (v) => updates.push(v)),
    delete: () => {
      deletes.push(1);
      return chain(() => writes.shift() ?? []);
    },
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserts.push(v);
        return chain(() => []);
      },
    }),
  };
  return { db: db as unknown as Db, inserts, updates, deletes };
}

const appRow = (over: Record<string, unknown> = {}) => ({
  id: "helpdesk",
  name: "Helpdesk",
  statusWebhookUrl: "https://helpdesk.example.com/hooks",
  webhookSecret: "old-secret",
  rateLimitPerMinute: 120,
  whatsappSender: null,
  emailLayout: null,
  disabled: false,
  createdAt: new Date(),
  ...over,
});

const keyRow = (over: Record<string, unknown> = {}) => ({
  id: "6f1c2b9e-0000-4000-8000-000000000001",
  appId: "helpdesk",
  name: "production",
  prefix: "rb_helpdesk_abcd",
  keyHash: "h",
  scopes: ["messages:send"],
  allowedChannels: null,
  createdAt: new Date(),
  lastUsedAt: null,
  revokedAt: null,
  ...over,
});

const json = (method: string, body?: unknown) => ({
  method,
  headers: { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

describe("admin: edit apps", () => {
  it("updates app settings, returns the app without its secret and audits the changes", async () => {
    const before = appRow();
    const after = appRow({ name: "Support desk", statusWebhookUrl: null, rateLimitPerMinute: 60, disabled: true });
    const { db, inserts, updates } = fakeDb([[before]], [[after]]);
    const app = createApp(testDeps({ db }));
    const res = await app.request(
      "/admin/api/apps/helpdesk",
      json("PATCH", { name: "Support desk", statusWebhookUrl: null, rateLimitPerMinute: 60, disabled: true }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ id: "helpdesk", name: "Support desk", statusWebhookUrl: null, rateLimitPerMinute: 60, disabled: true });
    expect(body).not.toHaveProperty("webhookSecret");
    expect(updates).toEqual([{ name: "Support desk", statusWebhookUrl: null, rateLimitPerMinute: 60, disabled: true }]);
    expect(inserts).toEqual([
      expect.objectContaining({
        action: "PATCH /admin/api/apps/helpdesk",
        status: 200,
        detail: {
          app: "helpdesk",
          changes: {
            name: { from: "Helpdesk", to: "Support desk" },
            statusWebhookUrl: { from: "https://helpdesk.example.com/hooks", to: null },
            rateLimitPerMinute: { from: 120, to: 60 },
            disabled: { from: false, to: true },
          },
        },
      }),
    ]);
  });

  it("validates the patch", async () => {
    for (const body of [
      {},
      { statusWebhookUrl: "http://helpdesk.example.com/hooks" },
      { statusWebhookUrl: "not a url" },
      { rateLimitPerMinute: 0 },
      { name: "  " },
    ]) {
      const { db, updates } = fakeDb([[appRow()]]);
      const res = await createApp(testDeps({ db })).request("/admin/api/apps/helpdesk", json("PATCH", body));
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
      expect(await res.json()).toMatchObject({ code: "validation_failed" });
      expect(updates).toHaveLength(0);
    }
  });

  it("returns 404 for an unknown app", async () => {
    const { db } = fakeDb([[]]);
    const res = await createApp(testDeps({ db })).request("/admin/api/apps/nope", json("PATCH", { name: "x" }));
    expect(res.status).toBe(404);
  });

  it("only creates apps with an https webhook", async () => {
    const { db } = fakeDb();
    const res = await createApp(testDeps({ db })).request(
      "/admin/api/apps",
      json("POST", { id: "helpdesk", name: "Helpdesk", statusWebhookUrl: "http://helpdesk.example.com" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "validation_failed" });
  });

  it("rotates the webhook secret, shows it once and never logs it", async () => {
    const { db, inserts, updates } = fakeDb([], [[{ id: "helpdesk" }]]);
    const res = await createApp(testDeps({ db })).request("/admin/api/apps/helpdesk/webhook-secret", json("POST"));
    expect(res.status).toBe(200);
    const { webhookSecret } = (await res.json()) as { webhookSecret: string };
    expect(webhookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(updates).toEqual([{ webhookSecret }]);
    expect(JSON.stringify(inserts)).not.toContain(webhookSecret);
    expect(inserts).toEqual([expect.objectContaining({ detail: { app: "helpdesk", rotated: "webhook_secret" } })]);
  });

  it("refuses to test a webhook the app does not have", async () => {
    const { db } = fakeDb([[appRow({ statusWebhookUrl: null })]]);
    const res = await createApp(testDeps({ db })).request("/admin/api/apps/helpdesk/webhook-test", json("POST"));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "no_webhook" });
  });

  it("deletes an app without messages, and refuses one with messages", async () => {
    const unused = fakeDb([[{ id: "helpdesk" }], []]);
    const ok = await createApp(testDeps({ db: unused.db })).request("/admin/api/apps/helpdesk", json("DELETE"));
    expect(ok.status).toBe(200);
    expect(unused.deletes).toHaveLength(1);

    const used = fakeDb([[{ id: "helpdesk" }], [{ id: "m1" }]]);
    const refused = await createApp(testDeps({ db: used.db })).request("/admin/api/apps/helpdesk", json("DELETE"));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "has_messages" });
    expect(used.deletes).toHaveLength(0);
  });

  it("keeps app changes away from admin tokens", async () => {
    const token = {
      id: "t1",
      name: "agent",
      prefix: "rba_x",
      tokenHash: "h",
      scopes: ["admin:read", "admin:write"],
      createdBy: "u",
      createdByName: "U",
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
      lastUsedAt: new Date(),
      revokedAt: null,
    };
    for (const [method, path] of [
      ["PATCH", "/admin/api/apps/helpdesk"],
      ["DELETE", "/admin/api/apps/helpdesk"],
      ["POST", "/admin/api/apps/helpdesk/webhook-secret"],
      ["PATCH", "/admin/api/apps/helpdesk/keys/6f1c2b9e-0000-4000-8000-000000000001"],
    ] as const) {
      const { db, updates } = fakeDb([[token]]);
      const res = await createApp(testDeps({ db })).request(path, {
        method,
        headers: { authorization: "Bearer rba_x", "content-type": "application/json" },
        body: JSON.stringify({ name: "x" }),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(updates).toHaveLength(0);
    }
  });
});

describe("admin: edit keys and senders", () => {
  it("changes a key's name, scopes and channels", async () => {
    const before = keyRow();
    const after = keyRow({ name: "prod", scopes: ["messages:send", "messages:read"], allowedChannels: ["sms"] });
    const { db, inserts, updates } = fakeDb([[before]], [[after]]);
    const res = await createApp(testDeps({ db })).request(
      `/admin/api/apps/helpdesk/keys/${before.id}`,
      json("PATCH", { name: "prod", scopes: ["messages:send", "messages:read", "messages:read"], allowedChannels: ["sms"] }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: before.id,
      name: "prod",
      prefix: "rb_helpdesk_abcd",
      scopes: ["messages:send", "messages:read"],
      allowedChannels: ["sms"],
    });
    expect(updates).toEqual([{ name: "prod", scopes: ["messages:send", "messages:read"], allowedChannels: ["sms"] }]);
    expect(inserts[0]).toMatchObject({ detail: { app: "helpdesk", key: "rb_helpdesk_abcd" } });
  });

  it("refuses to edit a revoked key, an unknown scope or an empty patch", async () => {
    const revoked = fakeDb([[keyRow({ revokedAt: new Date() })]]);
    const id = keyRow().id;
    expect((await createApp(testDeps({ db: revoked.db })).request(`/admin/api/apps/helpdesk/keys/${id}`, json("PATCH", { name: "x" }))).status).toBe(409);
    for (const body of [{}, { scopes: ["admin:write"] }, { scopes: [] }, { allowedChannels: ["fax"] }]) {
      const { db } = fakeDb([[keyRow()]]);
      const res = await createApp(testDeps({ db })).request(`/admin/api/apps/helpdesk/keys/${id}`, json("PATCH", body));
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
      expect(await res.json()).toMatchObject({ code: "validation_failed" });
    }
    const missing = fakeDb([[]]);
    expect((await createApp(testDeps({ db: missing.db })).request(`/admin/api/apps/helpdesk/keys/${id}`, json("PATCH", { name: "x" }))).status).toBe(404);
  });

  it("edits an email sender's display name and reply-to", async () => {
    const sender = { id: "s1", appId: "helpdesk", channel: "email", value: "hr@example.com", displayName: null, replyTo: null, isDefault: true, createdAt: new Date() };
    const { db, updates } = fakeDb([[sender]], [[{ ...sender, displayName: "HR", replyTo: "help@example.com" }]]);
    const res = await createApp(testDeps({ db })).request(
      "/admin/api/apps/helpdesk/senders/s1",
      json("PATCH", { displayName: " HR ", replyTo: "Help@Example.com" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ value: "hr@example.com", displayName: "HR", replyTo: "help@example.com" });
    expect(updates).toEqual([{ displayName: "HR", replyTo: "help@example.com" }]);
  });

  it("refuses a bad reply-to and SMS sender edits", async () => {
    const email = { id: "s1", appId: "helpdesk", channel: "email", value: "hr@example.com", displayName: null, replyTo: null, isDefault: true };
    const bad = fakeDb([[email]]);
    expect((await createApp(testDeps({ db: bad.db })).request("/admin/api/apps/helpdesk/senders/s1", json("PATCH", { replyTo: "nope" }))).status).toBe(422);
    const sms = fakeDb([[{ ...email, channel: "sms", value: "Example" }]]);
    const res = await createApp(testDeps({ db: sms.db })).request("/admin/api/apps/helpdesk/senders/s1", json("PATCH", { displayName: "x" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "not_editable" });
  });
});

describe("webhook ping", () => {
  it("posts a signed ping event and reports the answer", async () => {
    let seen: { url: string; headers: Record<string, string>; body: string } | null = null;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen = { url, headers: init.headers as Record<string, string>, body: String(init.body) };
      return new Response("nope", { status: 503 });
    }) as unknown as typeof fetch;
    const now = new Date();
    const result = await pingWebhook({ id: "helpdesk", statusWebhookUrl: "https://helpdesk.example.com/hooks", webhookSecret: "s3cret" }, fetchFn, now);
    expect(result).toMatchObject({ ok: false, status: 503, error: null });
    expect(seen!.url).toBe("https://helpdesk.example.com/hooks");
    const event = JSON.parse(seen!.body);
    expect(event).toMatchObject({ object: "event", type: "ping", data: { app: "helpdesk" } });
    expect(seen!.headers["relayboss-event-type"]).toBe("ping");
    expect(seen!.headers["relayboss-signature"]).toBe(signWebhook("s3cret", seen!.body, now));
  });

  it("reports a failed request without throwing", async () => {
    const fetchFn = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await pingWebhook({ id: "helpdesk", statusWebhookUrl: "https://helpdesk.example.com/hooks", webhookSecret: "s" }, fetchFn);
    expect(result).toMatchObject({ ok: false, status: null, error: "connect ECONNREFUSED" });
  });
});
