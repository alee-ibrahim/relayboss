import { createECDH, randomBytes } from "node:crypto";
import { ProviderError, type PushMessage, type PushProvider, type PushSendResult } from "@relayboss/providers";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import { DEFAULT_API_KEY_SCOPES } from "../src/lib/scopes";
import { cleanContent } from "../src/services/messages";
import { checkEndpoint, deviceView, fanOutPush, hostAllowed, listDevices, pushPayload, registerDevice, topicFor } from "../src/services/push";
import { testDeps } from "../src/test-deps";

const t0 = new Date("2026-12-14T08:00:00Z");
const oid = "3f1c2b9e-0000-4000-8000-0000000000c1";

/** Drizzle stand-in: every select/insert/update/delete takes the next queued result in order (as in contacts-admin). */
function scriptDb(results: unknown[][]) {
  const writes: Array<{ op: string; payload: unknown }> = [];
  const chain = (result: unknown, op: string): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result).then(ok, fail);
        if (prop === "values" || prop === "set") {
          return (v: unknown) => {
            writes.push({ op, payload: v });
            return p;
          };
        }
        return () => p;
      },
    });
    return p;
  };
  const ops: string[] = [];
  const next = (op: string) => () => {
    ops.push(op);
    return chain(results.shift() ?? [], op);
  };
  const db = { select: next("select"), insert: next("insert"), update: next("update"), delete: next("delete") };
  return { db: db as unknown as Db, writes, ops, left: () => results.length };
}

const device = createECDH("prime256v1");
device.generateKeys();
const keys = { p256dh: device.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };

const deviceRow = (over: Record<string, unknown> = {}) => ({
  id: "8d3e6f1a-2b4c-4d5e-9f60-718293a4b5c6",
  userOid: oid,
  appId: "launcher",
  endpoint: "https://fcm.googleapis.com/fcm/send/abc",
  p256dh: keys.p256dh,
  auth: keys.auth,
  label: "Chrome on Android",
  userAgent: null,
  createdAt: t0,
  lastSeenAt: t0,
  lastPushedAt: null,
  ...over,
});

/** A push provider answering per endpoint. */
function fakePush(answers: Record<string, PushSendResult | Error>) {
  const sent: PushMessage[] = [];
  const provider: PushProvider = {
    name: "webpush",
    publicKey: "BPUBLIC",
    async send(m) {
      sent.push(m);
      const a = answers[m.endpoint];
      if (!a) throw new Error(`unexpected ${m.endpoint}`);
      if (a instanceof Error) throw a;
      return a;
    },
  };
  return { provider, sent };
}

describe("push endpoints", () => {
  const deps = testDeps();

  it("matches allowed push service hosts", () => {
    const allowed = deps.config.PUSH_ENDPOINT_ALLOWED_HOSTS;
    expect(hostAllowed("fcm.googleapis.com", allowed)).toBe(true);
    expect(hostAllowed("web.push.apple.com", allowed)).toBe(true);
    expect(hostAllowed("wns2-par02p.notify.windows.com", allowed)).toBe(true);
    expect(hostAllowed("push.apple.com.evil.example", allowed)).toBe(false);
    expect(hostAllowed("evilpush.apple.com", allowed)).toBe(false);
    expect(hostAllowed("anything.example", "*")).toBe(true);
  });

  it("refuses non-https endpoints and unknown push services", () => {
    expect(checkEndpoint(deps, "https://fcm.googleapis.com/fcm/send/x")).toBe("https://fcm.googleapis.com/fcm/send/x");
    expect(() => checkEndpoint(deps, "http://fcm.googleapis.com/fcm/send/x")).toThrow(/https/);
    expect(() => checkEndpoint(deps, "https://169.254.169.254/latest")).toThrow(/not allowed/);
    expect(() => checkEndpoint(deps, "not a url")).toThrow(/Not a URL/);
  });
});

describe("device registry", () => {
  it("registers a device for the lower-cased person and prunes old ones", async () => {
    const row = deviceRow();
    const s = scriptDb([[], [row], []]);
    const out = await registerDevice(testDeps({ db: s.db }), "launcher", {
      user: oid.toUpperCase(),
      endpoint: " https://fcm.googleapis.com/fcm/send/abc ",
      keys,
      label: " Chrome on Android ",
    });
    expect(out.created).toBe(true);
    expect(s.ops).toEqual(["select", "insert", "select", "delete"]);
    expect(s.writes[0]).toEqual({
      op: "insert",
      payload: expect.objectContaining({ userOid: oid, appId: "launcher", endpoint: "https://fcm.googleapis.com/fcm/send/abc", label: "Chrome on Android" }),
    });
    expect(out.device).toEqual({
      id: row.id,
      user: oid,
      app: "launcher",
      label: "Chrome on Android",
      user_agent: null,
      push_service: "fcm.googleapis.com",
      created_at: t0.toISOString(),
      last_seen_at: t0.toISOString(),
      last_pushed_at: null,
    });
    expect(JSON.stringify(out.device)).not.toContain("/fcm/send/abc");
  });

  it("refreshes a known endpoint (created false)", async () => {
    const s = scriptDb([[{ id: "x" }], [deviceRow()], []]);
    const out = await registerDevice(testDeps({ db: s.db }), "launcher", { user: oid, endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys });
    expect(out.created).toBe(false);
  });

  it("checks the person and the subscription keys", async () => {
    const deps = testDeps({ db: scriptDb([]).db });
    const ep = "https://fcm.googleapis.com/fcm/send/abc";
    await expect(registerDevice(deps, "launcher", { user: "nope", endpoint: ep, keys })).rejects.toMatchObject({ code: "invalid_value" });
    await expect(registerDevice(deps, "launcher", { user: oid, endpoint: ep, keys: { ...keys, p256dh: "abc" } })).rejects.toMatchObject({
      extra: { errors: [expect.objectContaining({ field: "body.keys.p256dh" })] },
    });
    await expect(registerDevice(deps, "launcher", { user: oid, endpoint: ep, keys: { ...keys, auth: keys.p256dh } })).rejects.toMatchObject({
      extra: { errors: [expect.objectContaining({ field: "body.keys.auth" })] },
    });
  });

  it("lists a person's devices", async () => {
    const s = scriptDb([[deviceRow()]]);
    expect(await listDevices(testDeps({ db: s.db }), oid)).toEqual([deviceView(deviceRow())]);
  });
});

describe("push payload", () => {
  it("defaults the title to the subject, then the app name, and the body to text", () => {
    const m = { id: "m1", appId: "helpdesk", content: { text: "Ticket 42 was updated." } };
    expect(pushPayload(m, "Helpdesk")).toEqual({
      id: "m1",
      inbox_item: null,
      app: "helpdesk",
      app_name: "Helpdesk",
      kind: null,
      approval: false,
      title: "Helpdesk",
      body: "Ticket 42 was updated.",
      link: null,
      tag: null,
    });
    expect(pushPayload({ ...m, content: { ...m.content, subject: "Ticket" } }, "Helpdesk").title).toBe("Ticket");
    expect(
      pushPayload(
        { ...m, content: { ...m.content, push: { title: "Ticket 42", text: "Fixed", link: "https://helpdesk.example.com/tickets/1", tag: "ticket-1" } } },
        "Helpdesk",
      ),
    ).toMatchObject({ title: "Ticket 42", body: "Fixed", link: "https://helpdesk.example.com/tickets/1", tag: "ticket-1" });
  });

  it("keeps the push fields of the content when the message is stored", () => {
    expect(cleanContent({ text: "Hi", push: { title: " Ticket 42 ", text: "", link: "https://helpdesk.example.com/tickets/42", tag: null } })).toEqual({
      text: "Hi",
      push: { title: "Ticket 42", link: "https://helpdesk.example.com/tickets/42" },
    });
    expect(cleanContent({ text: "Hi", push: { title: " " } })).toEqual({ text: "Hi" });
  });

  it("derives a short base64url topic from the tag", () => {
    expect(topicFor(null)).toBeUndefined();
    const t = topicFor("ticket-1234-a-rather-long-tag-name-here")!;
    expect(t.length).toBeLessThanOrEqual(32);
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe("push fan-out", () => {
  const payload = pushPayload({ id: "m1", appId: "helpdesk", content: { text: "Hi" } }, "Helpdesk");
  const a = deviceRow({ id: "a", endpoint: "https://fcm.googleapis.com/a" });
  const b = deviceRow({ id: "b", endpoint: "https://web.push.apple.com/b" });

  it("sends to every device, removes gone ones and counts as sent when any accepted", async () => {
    const push = fakePush({
      [a.endpoint]: { status: "gone", httpStatus: 410 },
      [b.endpoint]: { status: "sent", providerMessageId: "apns-1", httpStatus: 201 },
    });
    const s = scriptDb([[a, b], [], []]);
    const out = await fanOutPush(testDeps({ db: s.db, providers: { push: push.provider } }), oid, payload, { urgency: "high" });
    expect(push.sent).toHaveLength(2);
    expect(push.sent[0]).toMatchObject({ urgency: "high", keys: { p256dh: keys.p256dh, auth: keys.auth } });
    expect(JSON.parse(push.sent[0]!.payload)).toEqual(payload);
    expect(s.ops).toEqual(["select", "delete", "update"]);
    expect(out).toEqual({
      kind: "sent",
      providerMessageId: "apns-1",
      devices: [
        { device_id: "a", push_service: "fcm.googleapis.com", status: "gone", http_status: 410 },
        { device_id: "b", push_service: "web.push.apple.com", status: "sent", http_status: 201 },
      ],
    });
  });

  it("is no_device when there are none, or all were gone", async () => {
    expect(await fanOutPush(testDeps({ db: scriptDb([[]]).db, providers: { push: fakePush({}).provider } }), oid, payload)).toEqual({
      kind: "no_device",
      devices: [],
    });
    const push = fakePush({ [a.endpoint]: { status: "gone", httpStatus: 404 } });
    const out = await fanOutPush(testDeps({ db: scriptDb([[a], []]).db, providers: { push: push.provider } }), oid, payload);
    expect(out.kind).toBe("no_device");
  });

  it("fails when every device failed, keeping a retryable error for the job to retry", async () => {
    const down = new ProviderError("webpush", "HTTP 503", { status: 503 });
    const auth = new ProviderError("webpush", "HTTP 403", { status: 403 });
    const push = fakePush({ [a.endpoint]: auth, [b.endpoint]: down });
    const out = await fanOutPush(testDeps({ db: scriptDb([[a, b]]).db, providers: { push: push.provider } }), oid, payload);
    expect(out).toMatchObject({ kind: "failed", error: { code: "provider_auth_failed" }, retry: down });
    expect(out.devices.map((d) => [d.device_id, d.status, d.http_status])).toEqual([["a", "failed", 403], ["b", "failed", 503]]);
  });
});

describe("devices API", () => {
  const appRow = {
    id: "launcher",
    name: "Launcher",
    statusWebhookUrl: null,
    webhookSecret: "x",
    rateLimitPerMinute: 100,
    whatsappSender: null,
    emailLayout: null,
    optOutLockedChannels: [],
    disabled: false,
    createdAt: t0,
  };
  const keyRow = (scopes: string[]) => ({ app: appRow, keyId: "k1", lastUsedAt: new Date(), scopes, allowedChannels: null });
  const push = fakePush({});

  it("needs the inbox:proxy scope, which keys do not get by default", async () => {
    expect(DEFAULT_API_KEY_SCOPES).not.toContain("inbox:proxy");
    const s = scriptDb([[keyRow([...DEFAULT_API_KEY_SCOPES])]]);
    const res = await createApp(testDeps({ db: s.db, providers: { push: push.provider } })).request("/v1/push/public-key", {
      headers: { authorization: "Bearer rb_launcher_x" },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "insufficient_scope", required_scope: "inbox:proxy" });
  });

  it("gives the VAPID public key, or 409 when push is not configured", async () => {
    const on = await createApp(testDeps({ db: scriptDb([[keyRow(["inbox:proxy"])]]).db, providers: { push: push.provider } })).request(
      "/v1/push/public-key",
      { headers: { authorization: "Bearer rb_launcher_x" } },
    );
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ public_key: "BPUBLIC" });
    const off = await createApp(testDeps({ db: scriptDb([[keyRow(["inbox:proxy"])]]).db })).request("/v1/push/public-key", {
      headers: { authorization: "Bearer rb_launcher_x" },
    });
    expect(off.status).toBe(409);
    expect(await off.json()).toMatchObject({ code: "push_not_configured" });
  });

  it("registers a device (201) and removes one by endpoint", async () => {
    const s = scriptDb([[keyRow(["inbox:proxy"])], [], [deviceRow()], []]);
    const app = createApp(testDeps({ db: s.db, providers: { push: push.provider } }));
    const res = await app.request("/v1/devices", {
      method: "POST",
      headers: { authorization: "Bearer rb_launcher_x", "content-type": "application/json" },
      body: JSON.stringify({ user: oid, endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys, label: "Chrome on Android" }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ user: oid, app: "launcher", push_service: "fcm.googleapis.com" });

    const s2 = scriptDb([[keyRow(["inbox:proxy"])], []]);
    const gone = await createApp(testDeps({ db: s2.db, providers: { push: push.provider } })).request("/v1/devices/unregister", {
      method: "POST",
      headers: { authorization: "Bearer rb_launcher_x", "content-type": "application/json" },
      body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/abc" }),
    });
    expect(gone.status).toBe(404);
  });

  it("rejects a malformed user id with 400", async () => {
    const s = scriptDb([[keyRow(["inbox:proxy"])]]);
    const res = await createApp(testDeps({ db: s.db, providers: { push: push.provider } })).request("/v1/devices?user=nope", {
      headers: { authorization: "Bearer rb_launcher_x" },
    });
    expect(res.status).toBe(400);
  });
});
