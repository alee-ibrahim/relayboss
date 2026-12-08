import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import { generateAdminToken, sha256Hex } from "../src/lib/crypto";
import { ApiError } from "../src/lib/errors";
import { adminScopeFor, assertScope, hasScope } from "../src/lib/scopes";
import { callTool, mcpTools, toolsFor } from "../src/mcp/server";
import { allowedEmailDomains, emailAddressOf, emailNameOf, normaliseSender, resolveSenders, type ResolveSendersInput } from "../src/services/senders";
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

const config = { EMAIL_ALLOWED_DOMAINS: "example.com", EMAIL_FROM: "noreply@example.com" };
const senders: ResolveSendersInput["senders"] = [
  { channel: "email", value: "hr@example.com", displayName: "HR", replyTo: "help@example.com", isDefault: true },
  { channel: "email", value: "it@example.com", displayName: null, replyTo: null, isDefault: false },
  { channel: "sms", value: "Example", displayName: null, replyTo: null, isDefault: true },
  { channel: "sms", value: "ExampleHR", displayName: null, replyTo: null, isDefault: false },
];
const base: ResolveSendersInput = {
  app: { id: "helpdesk", whatsappSender: null },
  senders,
  template: null,
  config,
};

describe("sender resolution", () => {
  it("uses the app defaults", () => {
    expect(resolveSenders(base)).toEqual({
      email: { address: "hr@example.com", name: "HR", replyTo: "help@example.com" },
      sms: "Example",
    });
  });

  it("falls back to the globals when the app has no senders", () => {
    expect(resolveSenders({ ...base, senders: [] })).toEqual({});
  });

  it("honours an allowed from and refuses others", () => {
    expect(resolveSenders({ ...base, from: { email: "IT@example.com", sms: "ExampleHR" } })).toMatchObject({
      email: { address: "it@example.com" },
      sms: "ExampleHR",
    });
    const err = (() => {
      try {
        resolveSenders({ ...base, from: { email: "ceo@example.com" } });
      } catch (e) {
        return e;
      }
    })() as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.code).toBe("sender_not_allowed");
    expect(() => resolveSenders({ ...base, from: { sms: "Spoof" } })).toThrow(/may not send SMS/);
  });

  it("uses a template's pinned sender when the app has it", () => {
    expect(resolveSenders({ ...base, template: { emailSender: "it@example.com", smsSender: "ExampleHR" } })).toMatchObject({
      email: { address: "it@example.com" },
      sms: "ExampleHR",
    });
    // Pinned sender the app does not have: app default.
    expect(resolveSenders({ ...base, template: { emailSender: "x@example.com", smsSender: "Nope" } })).toMatchObject({
      email: { address: "hr@example.com" },
      sms: "Example",
    });
  });

  it("refuses an email sender whose domain is no longer allowed", () => {
    expect(() => resolveSenders({ ...base, config: { EMAIL_ALLOWED_DOMAINS: "example.org", EMAIL_FROM: undefined } })).toThrow(
      /EMAIL_ALLOWED_DOMAINS/,
    );
  });

  it("passes the app's WhatsApp sender through", () => {
    expect(resolveSenders({ ...base, senders: [], app: { id: "helpdesk", whatsappSender: "hr-instance" } })).toEqual({ whatsapp: "hr-instance" });
  });

  it("validates new senders", () => {
    expect(normaliseSender({ channel: "email", value: "HR <HR@Example.com>", displayName: " HR " }, config)).toMatchObject({
      value: "hr@example.com",
      displayName: "HR",
    });
    expect(() => normaliseSender({ channel: "email", value: "hr@evil.test" }, config)).toThrow(/not in EMAIL_ALLOWED_DOMAINS/);
    expect(() => normaliseSender({ channel: "email", value: "not-an-address" }, config)).toThrow(/valid email/);
    expect(normaliseSender({ channel: "sms", value: " Example " }, config).value).toBe("Example");
    expect(() => normaliseSender({ channel: "sms", value: "WayTooLongSender" }, config)).toThrow(/3-11/);
  });

  it("derives allowed domains", () => {
    expect(allowedEmailDomains({ EMAIL_ALLOWED_DOMAINS: " Example.com, @example.org ", EMAIL_FROM: undefined })).toEqual([
      "example.com",
      "example.org",
    ]);
    expect(allowedEmailDomains({ EMAIL_ALLOWED_DOMAINS: "", EMAIL_FROM: "RelayBoss <noreply@mail.example.com>" })).toEqual(["mail.example.com"]);
    expect(allowedEmailDomains({ EMAIL_ALLOWED_DOMAINS: "", EMAIL_FROM: undefined })).toEqual([]);
    expect(emailAddressOf("Name <a@example.com>")).toBe("a@example.com");
    expect(emailNameOf("Example Org <noreply@example.com>")).toBe("Example Org");
    expect(emailNameOf('"Example HR" <hr@example.com>')).toBe("Example HR");
    expect(emailNameOf("noreply@example.com")).toBeUndefined();
  });
});

describe("scopes", () => {
  it("maps admin methods to scopes", () => {
    expect(adminScopeFor("GET")).toBe("admin:read");
    expect(adminScopeFor("PUT")).toBe("admin:write");
    expect(adminScopeFor("DELETE")).toBe("admin:write");
  });
  it("asserts scopes", () => {
    expect(hasScope(["messages:send"], "messages:send")).toBe(true);
    expect(() => assertScope(["messages:read"], "messages:send")).toThrow(/messages:send/);
  });
  it("generates hashed admin tokens", () => {
    const { token, prefix, hash } = generateAdminToken();
    expect(token.startsWith("rba_")).toBe(true);
    expect(token.startsWith(prefix)).toBe(true);
    expect(hash).toBe(sha256Hex(token));
  });
});

const appRow = {
  id: "helpdesk",
  name: "Helpdesk",
  statusWebhookUrl: null,
  webhookSecret: "x",
  rateLimitPerMinute: 100,
  allowedTemplates: null,
  whatsappSender: null,
  disabled: false,
  createdAt: new Date(),
};

describe("API key scopes", () => {
  it("refuses an upload without attachments:write", async () => {
    const { db } = fakeDb([[{ app: appRow, keyId: "k1", lastUsedAt: new Date(), scopes: ["messages:send"], allowedChannels: null }]]);
    const app = createApp(testDeps({ db }));
    const res = await app.request("/v1/attachments", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json" },
      body: JSON.stringify({ url: "https://files.example.com/a.pdf" }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(await res.json()).toMatchObject({ code: "insufficient_scope", status: 403, required_scope: "attachments:write" });
  });

  it("refuses reading messages without messages:read", async () => {
    const { db } = fakeDb([[{ app: appRow, keyId: "k1", lastUsedAt: new Date(), scopes: ["messages:send"], allowedChannels: ["sms"] }]]);
    const app = createApp(testDeps({ db }));
    const res = await app.request("/v1/messages/6f1c2b9e-0000-4000-8000-000000000000", { headers: { authorization: "Bearer rb_helpdesk_x" } });
    expect(res.status).toBe(403);
  });
});

const tokenRow = (scopes: string[]) => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "agent",
  prefix: "rba_abc",
  tokenHash: "h",
  scopes,
  createdBy: "u1",
  createdByName: "Admin",
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + 86_400_000),
  lastUsedAt: new Date(),
  revokedAt: null,
});

describe("admin tokens", () => {
  it("rejects unknown or expired admin tokens", async () => {
    const { db } = fakeDb([[]]);
    const app = createApp(testDeps({ db }));
    const res = await app.request("/admin/api/messages", { headers: { authorization: "Bearer rba_nope" } });
    expect(res.status).toBe(401);
  });

  it("enforces admin:write and audits token requests", async () => {
    const { db, inserts } = fakeDb([[tokenRow(["admin:read"])]]);
    const app = createApp(testDeps({ db }));
    const res = await app.request("/admin/api/opt-outs", {
      method: "POST",
      headers: { authorization: "Bearer rba_x", "content-type": "application/json" },
      body: JSON.stringify({ kind: "email", value: "a@example.com" }),
    });
    expect(res.status).toBe(403);
    expect(inserts).toHaveLength(0);
  });

  it("never lets an admin token create keys or tokens", async () => {
    for (const [method, path] of [
      ["POST", "/admin/api/apps/helpdesk/keys"],
      ["POST", "/admin/api/admin-tokens"],
      ["GET", "/admin/api/admin-tokens"],
      ["POST", "/admin/api/apps"],
    ] as const) {
      const { db, inserts } = fakeDb([[tokenRow(["admin:read", "admin:write"])]]);
      const app = createApp(testDeps({ db }));
      const res = await app.request(path, {
        method,
        headers: { authorization: "Bearer rba_x", "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify({ name: "k", id: "abc", scopes: ["admin:read"] }) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      // The refused attempt is audited.
      expect(inserts).toEqual([expect.objectContaining({ actorKind: "token", status: 403 })]);
    }
  });
});

describe("MCP endpoint", () => {
  it("requires an admin token", async () => {
    const app = createApp(testDeps());
    expect((await app.request("/mcp", { method: "POST" })).status).toBe(401);
    const res = await app.request("/mcp", { method: "POST", headers: { authorization: "Bearer some.oidc.jwt" } });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("offers tools by scope and never key creation", () => {
    const tools = mcpTools(testDeps());
    const read = toolsFor(tools, ["admin:read"]).map((t) => t.name);
    expect(read).toEqual(["search_messages", "get_message", "analytics_summary", "list_templates", "get_template", "list_apps", "whatsapp_status"]);
    const all = toolsFor(tools, ["admin:read", "admin:write"]).map((t) => t.name);
    expect(all).toEqual(expect.arrayContaining(["update_template", "add_opt_out", "remove_opt_out", "send_test_message"]));
    expect(all.some((n) => /key|token/.test(n))).toBe(false);
  });

  it("refuses write tools for a read-only principal and reports errors as tool errors", async () => {
    const { db, inserts } = fakeDb([[]]);
    const deps = testDeps({ db });
    const tools = mcpTools(deps);
    const who = { kind: "token" as const, sub: "t1", name: "agent", scopes: ["admin:read" as const] };
    const optOut = tools.find((t) => t.name === "add_opt_out")!;
    expect(await callTool(deps, optOut, { kind: "email", value: "a@example.com" }, who)).toMatchObject({ isError: true });
    const get = tools.find((t) => t.name === "get_message")!;
    const res = await callTool(deps, get, { id: "6f1c2b9e-0000-4000-8000-000000000000" }, who);
    expect(res).toMatchObject({ isError: true, content: [{ type: "text" }] });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ code: "not_found", status: 404, detail: "message not found" });
    expect(inserts).toEqual([expect.objectContaining({ action: "mcp:get_message", status: 404 })]);
  });

  it("answers initialize for a valid admin token", async () => {
    const { db } = fakeDb([[tokenRow(["admin:read"])]]);
    const app = createApp(testDeps({ db }));
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer rba_x",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("relayboss");
  });
});
