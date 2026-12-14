import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RelayBoss, RelayBossError, verifyWebhook, WebhookVerificationError } from "../src/index";

const problem = {
  type: "https://alee-ibrahim.github.io/relayboss/errors.html#rate_limited",
  title: "Rate limit exceeded",
  status: 429,
  code: "rate_limited",
  detail: 'App "helpdesk" may make 120 requests per minute; try again in 17 s.',
  hint: "Wait for the number of seconds in the Retry-After header, then retry.",
  request_id: "req_1",
};

describe("RelayBoss client", () => {
  it("sends with an idempotency key and reports replays", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "m1", status: "queued" }), {
        status: 202,
        headers: { "content-type": "application/json", "idempotent-replayed": "true", "x-request-id": "req_9" },
      });
    }) as unknown as typeof fetch;
    const rb = new RelayBoss({ baseUrl: "https://relay.example.com/", apiKey: "rb_helpdesk_x", fetch: fetchFn });
    const res = await rb.sendMessage({ to: { phone: "+12025550101" }, content: { text: "Alex replied to #1042." } }, { idempotencyKey: "k1", requestId: "trace" });
    expect(res).toMatchObject({ replayed: true, requestId: "req_9", message: { id: "m1" } });
    expect(calls[0]?.url).toBe("https://relay.example.com/v1/messages");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ to: { phone: "+12025550101" }, content: { text: "Alex replied to #1042." } });
    const h = new Headers(calls[0]?.init.headers);
    expect(h.get("authorization")).toBe("Bearer rb_helpdesk_x");
    expect(h.get("idempotency-key")).toBe("k1");
    expect(h.get("x-request-id")).toBe("trace");
  });

  it("registers, lists and unregisters push devices", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const device = { id: "d1", user: "3f1c2b9e-0000-4000-8000-0000000000c1", app: "launcher", push_service: "fcm.googleapis.com" };
    const replies = [
      { status: 201, body: device },
      { status: 200, body: { items: [device] } },
      { status: 200, body: device },
      { status: 200, body: { public_key: "BPUB" } },
    ];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies.shift()!;
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const rb = new RelayBoss({ baseUrl: "https://relay.example.com", apiKey: "rb_launcher_x", fetch: fetchFn });
    const reg = await rb.registerDevice({ user: device.user, endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: "p", auth: "a" } });
    expect(reg).toMatchObject({ created: true, device: { id: "d1" } });
    expect(await rb.listDevices(device.user)).toHaveLength(1);
    await rb.unregisterDevice("https://fcm.googleapis.com/fcm/send/abc");
    expect(await rb.pushPublicKey()).toBe("BPUB");
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "POST https://relay.example.com/v1/devices",
      `GET https://relay.example.com/v1/devices?user=${device.user}`,
      "POST https://relay.example.com/v1/devices/unregister",
      "GET https://relay.example.com/v1/push/public-key",
    ]);
  });

  it("sends notifications and reads and marks a person's inbox", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const user = "3f1c2b9e-0000-4000-8000-0000000000c1";
    const notification = { id: "n1", object: "notification", inbox_item: "i1", status: "queued" };
    const replies = [
      { status: 202, body: notification, headers: { "idempotent-replayed": "true" } },
      { status: 200, body: { ...notification, read_at: "2026-12-14T10:00:00.000Z" } },
      { status: 200, body: { marked: 3 } },
      { status: 200, body: { items: [], unread_count: 3, next_cursor: null } },
      { status: 200, body: { item: { id: "i1" }, unread_count: 2 } },
      { status: 200, body: { marked: 2, unread_count: 0 } },
    ];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies.shift()!;
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json", ...r.headers } });
    }) as unknown as typeof fetch;
    const rb = new RelayBoss({ baseUrl: "https://relay.example.com", apiKey: "rb_helpdesk_x", fetch: fetchFn });
    const sent = await rb.sendNotification(
      { to: { user }, kind: "ticket_updated", title: "Ticket updated", text: "Ticket 42 is fixed." },
      { idempotencyKey: "helpdesk-1" },
    );
    expect(sent).toMatchObject({ replayed: true, notification: { id: "n1", inbox_item: "i1" } });
    expect(new Headers(calls[0]?.init.headers).get("idempotency-key")).toBe("helpdesk-1");
    expect(await rb.markNotificationRead("n1")).toMatchObject({ read_at: "2026-12-14T10:00:00.000Z" });
    expect(await rb.markNotificationsRead({ user, group: "conversation-42" })).toEqual({ marked: 3 });
    expect(await rb.listInbox({ user, unread: true, approval: true, app: "helpdesk", limit: 10 })).toMatchObject({ unread_count: 3 });
    expect(await rb.markInboxRead("i1", user)).toMatchObject({ unread_count: 2 });
    expect(await rb.markAllInboxRead(user, "helpdesk")).toEqual({ marked: 2, unread_count: 0 });
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "POST https://relay.example.com/v1/notifications",
      "POST https://relay.example.com/v1/notifications/n1/read",
      "POST https://relay.example.com/v1/notifications/read",
      `GET https://relay.example.com/v1/inbox?user=${user}&limit=10&unread=1&app=helpdesk&approval=1`,
      "POST https://relay.example.com/v1/inbox/i1/read",
      "POST https://relay.example.com/v1/inbox/read-all",
    ]);
    expect(JSON.parse(String(calls[2]?.init.body))).toEqual({ user, group: "conversation-42" });
    expect(JSON.parse(String(calls[5]?.init.body))).toEqual({ user, app: "helpdesk" });
  });

  it("throws RelayBossError with the problem and Retry-After", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify(problem), {
        status: 429,
        headers: { "content-type": "application/problem+json", "retry-after": "17" },
      })) as unknown as typeof fetch;
    const rb = new RelayBoss({ baseUrl: "https://relay.example.com", apiKey: "k", fetch: fetchFn });
    const err = (await rb.getMessage("m1").catch((e: unknown) => e)) as RelayBossError;
    expect(err).toBeInstanceOf(RelayBossError);
    expect(err).toMatchObject({ status: 429, code: "rate_limited", retryAfter: 17, requestId: "req_1" });
  });

  it("wraps non-problem error bodies", async () => {
    const fetchFn = (async () => new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" })) as unknown as typeof fetch;
    const rb = new RelayBoss({ baseUrl: "https://relay.example.com", apiKey: "k", fetch: fetchFn });
    const err = (await rb.getMessage("m1").catch((e: unknown) => e)) as RelayBossError;
    expect(err).toMatchObject({ status: 502, code: "internal_error" });
  });
});

describe("verifyWebhook", () => {
  const body = JSON.stringify({ id: "evt_1", object: "event", type: "message.delivered", created_at: "x", data: {} });
  const now = new Date("2026-12-07T10:00:00Z");
  const t = Math.floor(now.getTime() / 1000);
  const sig = (secret: string, ts = t) => `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;

  it("accepts a valid signature", async () => {
    expect(await verifyWebhook("secret", body, sig("secret"), { now })).toMatchObject({ id: "evt_1", type: "message.delivered" });
  });

  it("rejects a wrong secret, an old timestamp and garbage", async () => {
    await expect(verifyWebhook("other", body, sig("secret"), { now })).rejects.toBeInstanceOf(WebhookVerificationError);
    await expect(verifyWebhook("secret", body, sig("secret", t - 600), { now })).rejects.toThrow(/tolerance/);
    await expect(verifyWebhook("secret", body, "nope", { now })).rejects.toThrow(/malformed/);
    await expect(verifyWebhook("secret", `${body} `, sig("secret"), { now })).rejects.toThrow(/mismatch/);
  });
});
