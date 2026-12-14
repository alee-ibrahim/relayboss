import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import { ApiError } from "../src/lib/errors";
import { effectiveOptOuts, scopeChannel } from "../src/services/opt-outs";
import { testDeps } from "../src/test-deps";

/**
 * A chainable stand-in for Drizzle: selects resolve to the next queued select result, inserts and deletes to the
 * next queued write result. Inserted values are recorded.
 */
function fakeDb(selects: unknown[][] = [], writes: unknown[][] = []) {
  const inserts: Record<string, unknown>[] = [];
  const chain = (result: () => unknown): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, fail);
        return () => p;
      },
    });
    return p;
  };
  const db = {
    select: () => chain(() => selects.shift() ?? []),
    update: () => chain(() => undefined),
    delete: () => chain(() => writes.shift() ?? []),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserts.push(v);
        return chain(() => writes.shift() ?? []);
      },
    }),
  };
  return { db: db as unknown as Db, inserts };
}

const appRow = {
  id: "helpdesk",
  name: "Helpdesk",
  statusWebhookUrl: null,
  webhookSecret: "x",
  rateLimitPerMinute: 100,
  whatsappSender: null,
  emailLayout: null,
  optOutLockedChannels: [] as string[],
  disabled: false,
  createdAt: new Date(),
};
const auth = (scopes: string[]) => ({ app: appRow, keyId: "k1", lastUsedAt: new Date(), scopes, allowedChannels: null });
const optOutId = "2b7e0c1a-4d5f-4e6a-8b9c-0d1e2f3a4b5c";
const row = (over: Record<string, unknown> = {}) => ({
  id: optOutId,
  kind: "phone",
  value: "12025550101",
  appId: "helpdesk",
  channel: "whatsapp",
  reason: null,
  source: "app",
  createdAt: new Date("2026-12-12T08:00:00Z"),
  ...over,
});

const v1 = (db: Db, method: string, path: string, body?: unknown) =>
  createApp(testDeps({ db })).request(path, {
    method,
    headers: { authorization: "Bearer rb_helpdesk_x", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

describe("effectiveOptOuts", () => {
  it("a phone opt-out for every channel blocks WhatsApp and SMS, not email", () => {
    expect(effectiveOptOuts([{ kind: "phone", channel: null }])).toEqual({ whatsapp: true, sms: true, email: false, push: false });
  });

  it("a channel opt-out blocks only that channel", () => {
    expect(effectiveOptOuts([{ kind: "phone", channel: "whatsapp" }])).toEqual({ whatsapp: true, sms: false, email: false, push: false });
    expect(effectiveOptOuts([{ kind: "email", channel: null }])).toEqual({ whatsapp: false, sms: false, email: true, push: false });
  });

  it("the app's locked channels ignore opt-outs", () => {
    expect(effectiveOptOuts([{ kind: "phone", channel: null }, { kind: "email", channel: null }], ["sms"])).toEqual({
      whatsapp: true,
      sms: false,
      email: true,
      push: false,
    });
  });
});

describe("scopeChannel", () => {
  it("stores email opt-outs and 'every channel' as null", () => {
    expect(scopeChannel("email", "email")).toBeNull();
    expect(scopeChannel("phone", undefined)).toBeNull();
    expect(scopeChannel("phone", "sms")).toBe("sms");
  });

  it("refuses a channel the address cannot get", () => {
    expect(() => scopeChannel("phone", "email")).toThrow(ApiError);
    expect(() => scopeChannel("email", "sms")).toThrow(ApiError);
  });
});

describe("/v1/opt-outs", () => {
  it("needs the opt-outs scopes", async () => {
    const { db } = fakeDb([[auth(["messages:send"])], [auth(["messages:send"])]]);
    expect((await v1(db, "GET", "/v1/opt-outs")).status).toBe(403);
    const res = await v1(db, "POST", "/v1/opt-outs", { kind: "phone", value: "2025550101" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "insufficient_scope", required_scope: "opt-outs:write" });
  });

  it("adds an opt-out scoped to the key's app", async () => {
    const { db, inserts } = fakeDb([[auth(["opt-outs:write"])], [appRow]], [[row()]]);
    const res = await v1(db, "POST", "/v1/opt-outs", { kind: "phone", value: "202 555 0101", channel: "whatsapp", reason: "asked" });
    expect(res.status).toBe(201);
    expect(inserts[0]).toMatchObject({ kind: "phone", value: "12025550101", appId: "helpdesk", channel: "whatsapp", source: "app", reason: "asked" });
    expect(await res.json()).toMatchObject({ id: optOutId, app: "helpdesk", channel: "whatsapp", source: "app" });
  });

  it("returns the existing opt-out on a repeat", async () => {
    const { db } = fakeDb([[auth(["opt-outs:write"])], [appRow], [row()]], [[]]);
    const res = await v1(db, "POST", "/v1/opt-outs", { kind: "phone", value: "2025550101", channel: "whatsapp" });
    expect(res.status).toBe(200);
  });

  it("refuses a channel the admin locked for the app", async () => {
    const locked = { ...appRow, optOutLockedChannels: ["sms"] };
    const { db, inserts } = fakeDb([[auth(["opt-outs:write"])], [locked]]);
    const res = await v1(db, "POST", "/v1/opt-outs", { kind: "phone", value: "2025550101", channel: "sms" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "opt_out_locked", locked_channels: ["sms"] });
    expect(inserts).toHaveLength(0);
  });

  it("allows 'every channel' when only some are locked", async () => {
    const locked = { ...appRow, optOutLockedChannels: ["sms"] };
    const { db } = fakeDb([[auth(["opt-outs:write"])], [locked]], [[row({ channel: null })]]);
    expect((await v1(db, "POST", "/v1/opt-outs", { kind: "phone", value: "2025550101" })).status).toBe(201);
  });

  it("refuses a phone opt-out for email", async () => {
    const { db } = fakeDb([[auth(["opt-outs:write"])]]);
    const res = await v1(db, "POST", "/v1/opt-outs", { kind: "phone", value: "2025550101", channel: "email" });
    expect(res.status).toBe(422);
  });

  it("deletes only the app's own opt-outs", async () => {
    const { db } = fakeDb([[auth(["opt-outs:write"])], [auth(["opt-outs:write"])]], [[], [row()]]);
    expect((await v1(db, "DELETE", `/v1/opt-outs/${optOutId}`)).status).toBe(404);
    expect((await v1(db, "DELETE", `/v1/opt-outs/${optOutId}`)).status).toBe(200);
  });

  it("lists with snake_case fields", async () => {
    const { db } = fakeDb([[auth(["opt-outs:read"])], [row()]]);
    const res = await v1(db, "GET", "/v1/opt-outs?value=2025550101");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [
        {
          id: optOutId,
          kind: "phone",
          value: "12025550101",
          app: "helpdesk",
          channel: "whatsapp",
          reason: null,
          source: "app",
          created_at: "2026-12-12T08:00:00.000Z",
        },
      ],
    });
  });

  it("is in the OpenAPI document", async () => {
    const doc = (await (await createApp(testDeps()).request("/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/v1/opt-outs", "/v1/opt-outs/{id}"]));
  });
});
