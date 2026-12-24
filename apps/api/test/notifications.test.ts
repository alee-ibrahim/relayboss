import type { PushMessage, PushProvider } from "@relayboss/providers";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import type { JobQueue } from "../src/deps";
import { runDelivery } from "../src/jobs/deliver";
import { buildInboxEvent, notifyApp } from "../src/jobs/notify";
import { DEFAULT_API_KEY_SCOPES } from "../src/lib/scopes";
import {
  approvalSmsText,
  approvalText,
  checkLink,
  decodeCursor,
  encodeCursor,
  inboxItemView,
  listInbox,
  markAllRead,
  markRead,
  notificationView,
} from "../src/services/notifications";
import { pushPayload } from "../src/services/push";
import { redactExpiredInbox } from "../src/services/retention";
import { testDeps } from "../src/test-deps";

const t0 = new Date("2026-12-14T09:30:00Z");
const oid = "3f1c2b9e-0000-4000-8000-0000000000c1";
const msgId = "6f1c2b9e-3a7d-4c1e-9b0a-5d2e8f4a1c3b";
const itemId = "c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c10";

/** Drizzle stand-in: every select/insert/update/delete takes the next queued result in order; transactions run inline. */
function scriptDb(results: unknown[][]) {
  const writes: Array<{ op: string; payload: unknown }> = [];
  const wheres: Array<{ op: string; where: unknown }> = [];
  const chain = (result: unknown, op: string): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result).then(ok, fail);
        if (prop === "where") {
          return (w: unknown) => {
            wheres.push({ op, where: w });
            return p;
          };
        }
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
  const db: Record<string, unknown> = { select: next("select"), insert: next("insert"), update: next("update"), delete: next("delete") };
  db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(db);
  return { db: db as unknown as Db, writes, wheres, ops, left: () => results.length };
}

function recordingQueue() {
  const jobs: Array<{ name: string; data: unknown; options?: unknown }> = [];
  const queue: JobQueue = {
    send: async (name, data, options) => {
      jobs.push({ name, data, options });
      return null;
    },
  };
  return { queue, jobs };
}

const appRow = (over: Record<string, unknown> = {}) => ({
  id: "helpdesk",
  name: "Helpdesk",
  statusWebhookUrl: null,
  webhookSecret: "x",
  rateLimitPerMinute: 100,
  whatsappSender: null,
  emailLayout: null,
  optOutLockedChannels: [] as Array<"whatsapp" | "sms" | "email">,
  linkOrigin: "https://helpdesk.example.com",
  disabled: false,
  createdAt: t0,
  ...over,
});

const itemRow = (over: Record<string, unknown> = {}) => ({
  id: itemId,
  userOid: oid,
  appId: "helpdesk",
  messageId: msgId,
  kind: "ticket_updated",
  approval: false,
  title: "Ticket updated",
  text: "Ticket 42 was updated: the printer on floor 2 is fixed.",
  link: "https://helpdesk.example.com/tickets/42",
  groupKey: "ticket-42",
  sensitive: false,
  createdAt: t0,
  readAt: null as Date | null,
  redactedAt: null,
  ...over,
});

const messageRow = (over: Record<string, unknown> = {}) => ({
  id: msgId,
  appId: "helpdesk",
  idempotencyKey: null,
  requestHash: "h",
  plan: [{ channel: "push", decision: "send", reason_code: "push_devices", reason: "The person has 2 registered push devices.", devices: 2 }],
  content: { text: "Ticket 42 was updated.", push: { title: "Ticket updated", text: "Ticket 42 was updated.", link: "https://helpdesk.example.com/tickets/42", tag: "ticket-42" } },
  toPhone: null,
  toEmail: null,
  toUser: oid,
  requestedChannels: ["push"],
  smsFallback: false,
  senders: {},
  attachments: [],
  status: "queued",
  apiKeyId: null,
  adminTokenId: null,
  redactedAt: null,
  createdAt: t0,
  updatedAt: t0,
  ...over,
});

const deliveryRow = (over: Record<string, unknown> = {}) => ({
  id: "0b8f0a52-7e0e-4f4e-9a55-1d3c2b1a0f9e",
  messageId: msgId,
  channel: "push",
  provider: null,
  providerMessageId: null,
  status: "pending",
  reason: null,
  error: null,
  errorCode: null,
  attempts: 0,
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

const pushProvider = (): { provider: PushProvider; sent: PushMessage[] } => {
  const sent: PushMessage[] = [];
  return {
    sent,
    provider: {
      name: "webpush",
      publicKey: "BPUBLIC",
      async send(m) {
        sent.push(m);
        return { status: "sent", providerMessageId: "p1", httpStatus: 201 };
      },
    },
  };
};

describe("push payload of a notification", () => {
  const m = { id: msgId, appId: "helpdesk", content: { text: "Ticket 42 was updated.", push: { title: "Ticket updated", tag: "ticket-42" } } };

  it("carries the inbox item, kind and approval flag", () => {
    expect(pushPayload(m, "Helpdesk", { id: itemId, kind: "approval_needed", approval: true, sensitive: false })).toEqual({
      id: msgId,
      inbox_item: itemId,
      app: "helpdesk",
      app_name: "Helpdesk",
      kind: "approval_needed",
      approval: true,
      title: "Ticket updated",
      body: "Ticket 42 was updated.",
      link: null,
      tag: "ticket-42",
    });
  });

  it("hides the title and text of a sensitive item", () => {
    const p = pushPayload(m, "Helpdesk", { id: itemId, kind: "ticket_updated", approval: false, sensitive: true });
    expect(p).toMatchObject({ title: "Helpdesk", body: "New item in Helpdesk", inbox_item: itemId });
    expect(JSON.stringify(p)).not.toContain("Ticket 42");
  });
});

describe("notification links", () => {
  it("allows links on the app's link origin only", () => {
    const app = appRow();
    expect(checkLink(app, undefined)).toBeNull();
    expect(checkLink(app, "https://helpdesk.example.com/tickets/42")).toBe("https://helpdesk.example.com/tickets/42");
    for (const bad of ["https://evil.example.com/x", "http://helpdesk.example.com/x", "https://helpdesk.example.com:8443/x", "https://helpdesk.example.com.evil.example/"]) {
      expect(() => checkLink(app, bad)).toThrow(expect.objectContaining({ status: 422, code: "link_not_allowed" }));
    }
  });

  it("refuses every link when the app has no link origin", () => {
    expect(() => checkLink(appRow({ linkOrigin: null }), "https://helpdesk.example.com/x")).toThrow(
      expect.objectContaining({ code: "link_not_allowed", extra: expect.objectContaining({ link_origin: null }) }),
    );
  });
});

describe("approval texts", () => {
  it("joins title, text and link, and shortens the SMS until it fits", () => {
    expect(approvalText({ title: "Approval needed", text: "Alex asked for a laptop.", link: "https://helpdesk.example.com/r/7" })).toBe(
      "Approval needed\nAlex asked for a laptop.\nhttps://helpdesk.example.com/r/7",
    );
    const config = { SMS_MAX_SEGMENTS: 1 };
    expect(approvalSmsText(config, ["x".repeat(500), "Approval needed\nhttps://helpdesk.example.com/r/7", "Approval needed"])).toBe(
      "Approval needed\nhttps://helpdesk.example.com/r/7",
    );
  });
});

describe("POST /v1/notifications", () => {
  const keyRow = (scopes: string[], app = appRow()) => ({ app, keyId: "k1", lastUsedAt: new Date(), scopes, allowedChannels: null });
  const body = {
    to: { user: oid.toUpperCase() },
    kind: "ticket_updated",
    title: "Ticket updated",
    text: "Ticket 42 was updated: the printer on floor 2 is fixed.",
    link: "https://helpdesk.example.com/tickets/42",
    group: "ticket-42",
  };
  const post = (deps: ReturnType<typeof testDeps>, b: unknown, headers: Record<string, string> = {}) =>
    createApp(deps).request("/v1/notifications", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json", ...headers },
      body: JSON.stringify(b),
    });

  it("sends push only and creates the inbox item, with an inbox.created event for the front app", async () => {
    const s = scriptDb([
      [keyRow([...DEFAULT_API_KEY_SCOPES])],
      [], // senders
      [{ n: 2 }], // devices
      [], // no contact (devices are enough)
      [messageRow()], // insert message
      [itemRow()], // insert inbox item
      [deliveryRow()],
      [{ deliveryId: deliveryRow().id, status: "pending", detail: null, at: t0 }],
      [{ n: 1 }], // unread
      [{ id: "launcher" }], // front apps
    ]);
    const q = recordingQueue();
    const res = await post(testDeps({ db: s.db, queue: q.queue, providers: { push: pushProvider().provider } }), body);
    expect(res.status).toBe(202);
    expect(res.headers.get("location")).toBe(`https://relay.example.com/v1/notifications/${msgId}`);
    expect(await res.json()).toEqual({
      id: msgId,
      object: "notification",
      app: "helpdesk",
      user: oid,
      approval: false,
      status: "queued",
      inbox_item: itemId,
      read_at: null,
      channels: [{ channel: "push", status: "queued", devices: 2 }],
      created_at: t0.toISOString(),
      links: { self: `https://relay.example.com/v1/notifications/${msgId}` },
    });
    const msg = s.writes.find((w) => w.op === "insert" && (w.payload as { requestedChannels?: unknown }).requestedChannels)!.payload;
    expect(msg).toMatchObject({
      toUser: oid,
      requestedChannels: ["push"],
      content: { text: body.text, push: { title: body.title, text: body.text, link: body.link, tag: "ticket-42" } },
    });
    expect((msg as { content: Record<string, unknown> }).content.whatsapp).toBeUndefined();
    const item = s.writes.find((w) => w.op === "insert" && (w.payload as { kind?: unknown }).kind)!.payload;
    expect(item).toMatchObject({ userOid: oid, appId: "helpdesk", messageId: msgId, kind: "ticket_updated", approval: false, groupKey: "ticket-42" });
    expect(q.jobs.map((j) => j.name)).toEqual(["deliver", "notify-app"]);
    expect(q.jobs[1]!.data).toMatchObject({ type: "inbox.created", appId: "launcher", itemId, messageId: msgId, user: oid, unreadCount: 1 });
  });

  it("sends an approval by WhatsApp and push", async () => {
    const contact = [{ phone: "15555550123", email: "alex@example.com" }];
    const s = scriptDb([
      [keyRow(["messages:send"])],
      [], // senders
      [{ n: 1 }],
      contact,
      [], // opt-outs
      [], // cached WhatsApp lookup
      [messageRow({ requestedChannels: "auto", toPhone: "15555550123" })],
      [itemRow({ approval: true, kind: "approval_needed" })],
      [deliveryRow({ channel: "whatsapp", id: "1b8f0a52-7e0e-4f4e-9a55-1d3c2b1a0f9e" }), deliveryRow()],
      [],
      [{ n: 1 }],
      [],
    ]);
    const q = recordingQueue();
    const deps = testDeps({
      db: s.db,
      queue: q.queue,
      providers: { push: pushProvider().provider, whatsapp: { name: "meta" } as never },
    });
    const res = await post(deps, { ...body, approval: true, kind: "approval_needed", whatsapp: { text: "Please approve: https://helpdesk.example.com/tickets/42" } });
    expect(res.status).toBe(202);
    const json = (await res.json()) as { approval: boolean; channels: Array<{ channel: string }> };
    expect(json.approval).toBe(true);
    expect(json.channels.map((c) => c.channel)).toEqual(["whatsapp", "push"]);
    const msg = s.writes.find((w) => w.op === "insert" && (w.payload as { requestedChannels?: unknown }).requestedChannels)!.payload as {
      requestedChannels: unknown;
      content: Record<string, unknown>;
    };
    expect(msg.requestedChannels).toBe("auto");
    expect(msg.content).toMatchObject({ text: `${body.title}\n${body.text}\n${body.link}`, whatsapp: "Please approve: https://helpdesk.example.com/tickets/42" });
    // No subject: the contact's email address is never used.
    const planned = s.writes.find((w) => w.op === "insert" && Array.isArray(w.payload) && (w.payload as Array<{ channel?: string }>)[0]?.channel)!
      .payload as Array<{ channel: string; status: string }>;
    expect(planned.filter((d) => d.status === "pending").map((d) => d.channel)).toEqual(["whatsapp", "push"]);
    // No front app: no inbox event.
    expect(q.jobs.map((j) => j.name)).toEqual(["deliver", "deliver"]);
  });

  it("still creates the inbox item for a person without devices (push skipped, no email)", async () => {
    const contact = [{ phone: null, email: "alex@example.com" }];
    const skipped = deliveryRow({ status: "skipped", reason: "no_push_device" });
    const s = scriptDb([
      [keyRow(["messages:send"])],
      [], // senders
      [{ n: 0 }],
      contact,
      [messageRow({ plan: [] })],
      [itemRow()],
      [skipped],
      [{ deliveryId: skipped.id, status: "skipped", detail: { reason: "no_push_device" }, at: t0 }],
      [{ n: 1 }],
      [],
    ]);
    const q = recordingQueue();
    const res = await post(testDeps({ db: s.db, queue: q.queue, providers: { push: pushProvider().provider } }), body);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ status: "skipped", inbox_item: itemId, channels: [{ channel: "push", status: "skipped", devices: 0 }] });
    const msg = s.writes.find((w) => w.op === "insert" && (w.payload as { requestedChannels?: unknown }).requestedChannels)!.payload;
    expect(msg).toMatchObject({ toEmail: null, status: "failed" });
    expect(q.jobs).toEqual([]);
  });

  it("accepts an approval for a contact without a phone: inbox item, WhatsApp skipped (no_address), push sent", async () => {
    const contact = [{ phone: null, email: "alex@example.com" }];
    const wa = deliveryRow({ id: "1b8f0a52-7e0e-4f4e-9a55-1d3c2b1a0f9e", channel: "whatsapp", status: "skipped", reason: "no_address" });
    const s = scriptDb([
      [keyRow(["messages:send"])],
      [], // senders
      [{ n: 1 }], // devices
      contact,
      [messageRow({ requestedChannels: "auto", plan: [{ channel: "push", decision: "send", reason_code: "push_devices", reason: "", devices: 1 }] })],
      [itemRow({ approval: true, kind: "approval_needed" })],
      [wa, deliveryRow()],
      [],
      [{ n: 1 }],
      [],
    ]);
    const q = recordingQueue();
    const deps = testDeps({ db: s.db, queue: q.queue, providers: { push: pushProvider().provider, whatsapp: { name: "meta" } as never } });
    const res = await post(deps, { ...body, approval: true, kind: "approval_needed" });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      approval: true,
      status: "queued",
      inbox_item: itemId,
      channels: [
        { channel: "whatsapp", status: "skipped", reason: "no_address" },
        { channel: "push", status: "queued", devices: 1 },
      ],
    });
    const planned = s.writes.find((w) => w.op === "insert" && Array.isArray(w.payload) && (w.payload as Array<{ channel?: string }>)[0]?.channel)!
      .payload as Array<{ channel: string; status: string; reason: string | null }>;
    expect(planned).toEqual([
      expect.objectContaining({ channel: "whatsapp", status: "skipped", reason: "no_address" }),
      expect.objectContaining({ channel: "push", status: "pending" }),
    ]);
    expect(s.writes.some((w) => w.op === "insert" && (w.payload as { kind?: unknown }).kind === "approval_needed")).toBe(true);
    expect(q.jobs.map((j) => j.name)).toEqual(["deliver"]);
  });

  it("still creates the inbox item for an unknown person (no contact, no device): 202, push skipped", async () => {
    const skipped = deliveryRow({ status: "skipped", reason: "no_push_device" });
    const s = scriptDb([
      [keyRow(["messages:send"])],
      [], // senders
      [{ n: 0 }], // devices
      [], // no contact
      [messageRow({ plan: [] })],
      [itemRow()],
      [skipped],
      [{ deliveryId: skipped.id, status: "skipped", detail: { reason: "no_push_device" }, at: t0 }],
      [{ n: 1 }], // unread
      [{ id: "launcher" }], // front apps
    ]);
    const q = recordingQueue();
    const res = await post(testDeps({ db: s.db, queue: q.queue, providers: { push: pushProvider().provider } }), body);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      status: "skipped",
      inbox_item: itemId,
      channels: [{ channel: "push", status: "skipped", devices: 0, reason: "no_push_device" }],
    });
    const item = s.writes.find((w) => w.op === "insert" && (w.payload as { kind?: unknown }).kind)!.payload;
    expect(item).toMatchObject({ userOid: oid, appId: "helpdesk", kind: "ticket_updated" });
    expect(s.writes.find((w) => w.op === "insert" && (w.payload as { requestedChannels?: unknown }).requestedChannels)!.payload).toMatchObject({
      toUser: oid,
      toPhone: null,
      toEmail: null,
      requestedChannels: ["push"],
      status: "failed",
    });
    // Nothing to deliver; the front app still hears about the new inbox item.
    expect(q.jobs.map((j) => j.name)).toEqual(["notify-app"]);
    expect(q.jobs[0]!.data).toMatchObject({ type: "inbox.created", appId: "launcher", itemId, user: oid });
  });

  it("still creates the inbox item for an approval to an unknown person: WhatsApp skipped (no_contact), push skipped", async () => {
    const wa = deliveryRow({ id: "1b8f0a52-7e0e-4f4e-9a55-1d3c2b1a0f9e", channel: "whatsapp", status: "skipped", reason: "no_contact" });
    const push = deliveryRow({ status: "skipped", reason: "no_push_device" });
    const s = scriptDb([
      [keyRow(["messages:send"])],
      [], // senders
      [{ n: 0 }], // devices
      [], // no contact
      [messageRow({ requestedChannels: "auto", plan: [] })],
      [itemRow({ approval: true, kind: "approval_needed" })],
      [wa, push],
      [],
      [{ n: 1 }],
      [],
    ]);
    const q = recordingQueue();
    const deps = testDeps({ db: s.db, queue: q.queue, providers: { push: pushProvider().provider, whatsapp: { name: "meta" } as never } });
    const res = await post(deps, { ...body, approval: true, kind: "approval_needed" });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      approval: true,
      status: "skipped",
      inbox_item: itemId,
      channels: [
        { channel: "whatsapp", status: "skipped", reason: "no_contact" },
        { channel: "push", status: "skipped", devices: 0, reason: "no_push_device" },
      ],
    });
    const planned = s.writes.find((w) => w.op === "insert" && Array.isArray(w.payload) && (w.payload as Array<{ channel?: string }>)[0]?.channel)!
      .payload as Array<{ channel: string; status: string; reason: string | null }>;
    expect(planned).toEqual([
      expect.objectContaining({ channel: "whatsapp", status: "skipped", reason: "no_contact" }),
      expect.objectContaining({ channel: "push", status: "skipped", reason: "no_push_device" }),
    ]);
    const msg = s.writes.find((w) => w.op === "insert" && (w.payload as { requestedChannels?: unknown }).requestedChannels)!.payload;
    expect(msg).toMatchObject({ requestedChannels: "auto", toPhone: null, toEmail: null });
    expect((msg as { plan: Array<{ channel: string; reason_code: string }> }).plan[0]).toMatchObject({ channel: "whatsapp", reason_code: "no_contact" });
    expect(s.writes.some((w) => w.op === "insert" && (w.payload as { kind?: unknown }).kind === "approval_needed")).toBe(true);
    expect(q.jobs).toEqual([]);
  });

  it("keeps 422 unknown_user on POST /v1/messages (no inbox there)", async () => {
    const s = scriptDb([[keyRow([...DEFAULT_API_KEY_SCOPES])], [], [{ n: 0 }], []]);
    const res = await createApp(testDeps({ db: s.db, providers: { push: pushProvider().provider } })).request("/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json" },
      body: JSON.stringify({ to: { user: oid }, content: { text: "Ticket 42 was updated." } }),
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "unknown_user" });
  });

  it("refuses a link off the app's origin (422 link_not_allowed)", async () => {
    const link = await post(testDeps({ db: scriptDb([[keyRow(["messages:send"])]]).db }), { ...body, link: "https://other.example.com/x" });
    expect(link.status).toBe(422);
    expect(await link.json()).toMatchObject({ code: "link_not_allowed", errors: [expect.objectContaining({ field: "body.link" })] });
  });

  it("validates the body (400) and needs messages:send (403)", async () => {
    const bad = await post(testDeps({ db: scriptDb([[keyRow(["messages:send"])]]).db }), { ...body, kind: "" });
    expect(bad.status).toBe(400);
    const scope = await post(testDeps({ db: scriptDb([[keyRow(["messages:read", "inbox:proxy"])]]).db }), body);
    expect(scope.status).toBe(403);
    expect(await scope.json()).toMatchObject({ code: "insufficient_scope", required_scope: "messages:send" });
  });

  it("replays the original notification for the same Idempotency-Key and body", async () => {
    const q = recordingQueue();
    // A stored message without a request hash replays for any body (rows from before hashes were kept).
    const existing = messageRow({ idempotencyKey: "k1", requestHash: null });
    const s = scriptDb([[keyRow(["messages:send"])], [existing], [existing], [], [itemRow()]]);
    const deps = testDeps({ db: s.db, queue: q.queue, providers: { push: pushProvider().provider } });
    const res = await post(deps, body, { "idempotency-key": "k1" });
    expect(res.status).toBe(202);
    expect(res.headers.get("idempotent-replayed")).toBe("true");
    expect(await res.json()).toMatchObject({ id: msgId, inbox_item: itemId });
    expect(q.jobs).toEqual([]);
  });

  it("lets the sending app mark its notification read with messages:send only", async () => {
    const read = new Date("2026-12-14T10:00:00Z");
    const s = scriptDb([
      [keyRow(["messages:send"])],
      [itemRow()], // the app's item
      [itemRow({ readAt: read })], // marked
      [{ i: itemRow({ readAt: read }), appName: "Helpdesk" }],
      [{ n: 0 }],
      [{ id: "launcher" }],
      [messageRow()],
      [deliveryRow()],
      [],
    ]);
    const q = recordingQueue();
    const res = await createApp(testDeps({ db: s.db, queue: q.queue })).request(`/v1/notifications/${msgId}/read`, {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: msgId, read_at: read.toISOString() });
    expect(q.jobs).toEqual([expect.objectContaining({ name: "notify-app", data: expect.objectContaining({ type: "inbox.read", appId: "launcher", unreadCount: 0 }) })]);

    const other = await createApp(testDeps({ db: scriptDb([[keyRow(["messages:send"])], []]).db })).request(`/v1/notifications/${msgId}/read`, {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x" },
    });
    expect(other.status).toBe(404);
  });

  it("marks a person's unread items of one group read for the sending app only", async () => {
    const read = new Date("2026-12-14T10:00:00Z");
    const second = "c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c11";
    const s = scriptDb([
      [keyRow(["messages:send"])],
      [itemRow({ readAt: read, groupKey: "conversation-42" }), itemRow({ id: second, readAt: read, groupKey: "conversation-42" })], // marked
      [{ n: 5 }], // unread elsewhere: not returned to the sending app
      [{ id: "launcher" }],
    ]);
    const q = recordingQueue();
    const res = await createApp(testDeps({ db: s.db, queue: q.queue })).request("/v1/notifications/read", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json" },
      body: JSON.stringify({ user: oid.toUpperCase(), group: " conversation-42 " }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ marked: 2 });
    // One inbox.read per item to the front app, like read-all.
    expect(q.jobs.map((j) => j.options)).toEqual([
      { singletonKey: `${itemId}:inbox.read:launcher` },
      { singletonKey: `${second}:inbox.read:launcher` },
    ]);
    expect(q.jobs[0]!.data).toMatchObject({ type: "inbox.read", appId: "launcher", user: oid, unreadCount: 5 });
    // The update is scoped to this person, the calling app, the group and unread items.
    const update = s.wheres.find((w) => w.op === "update")!;
    const query = new PgDialect().sqlToQuery(update.where as SQL);
    expect(query.sql).toContain('"inbox_items"."app_id" = $');
    expect(query.sql).toContain('"inbox_items"."group_key" = $');
    expect(query.sql).toContain('"inbox_items"."read_at" is null');
    expect(query.params).toEqual(expect.arrayContaining([oid, "helpdesk", "conversation-42"]));
  });

  it("marks a group read again as 0 with no events", async () => {
    const q = recordingQueue();
    const s = scriptDb([[keyRow(["messages:send"])], [], [{ n: 0 }]]);
    const res = await createApp(testDeps({ db: s.db, queue: q.queue })).request("/v1/notifications/read", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json" },
      body: JSON.stringify({ user: oid, group: "conversation-42" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ marked: 0 });
    expect(q.jobs).toEqual([]);
  });

  it("refuses a group read without messages:send, or without user or group", async () => {
    const denied = await createApp(testDeps({ db: scriptDb([[keyRow(["inbox:proxy"])]]).db })).request("/v1/notifications/read", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json" },
      body: JSON.stringify({ user: oid, group: "conversation-42" }),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ required_scope: "messages:send" });

    for (const body of [{ user: oid }, { group: "conversation-42" }, { user: "nope", group: "conversation-42" }, { user: oid, group: " " }]) {
      const bad = await createApp(testDeps({ db: scriptDb([[keyRow(["messages:send"])]]).db })).request("/v1/notifications/read", {
        method: "POST",
        headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ code: "validation_failed" });
    }
  });

  it("reads a notification back with messages:read", async () => {
    const s = scriptDb([[keyRow(["messages:read"])], [itemRow()], [messageRow()], [deliveryRow()], []]);
    const res = await createApp(testDeps({ db: s.db })).request(`/v1/notifications/${msgId}`, { headers: { authorization: "Bearer rb_helpdesk_x" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ object: "notification", inbox_item: itemId, channels: [{ channel: "push", status: "queued", devices: 2 }] });
  });
});

describe("notification view", () => {
  it("leaves out an SMS fallback that does not exist yet", () => {
    const view = notificationView(
      {
        id: msgId,
        object: "message",
        app: "helpdesk",
        subject: null,
        status: "queued",
        to: { phone: "15555550123", email: null, user: oid },
        plan: [],
        channels: [
          { id: "w1", channel: "whatsapp", status: "queued" },
          { id: null, channel: "sms", status: "fallback_scheduled" },
          { id: "p1", channel: "push", status: "sent" },
        ] as never,
        created_at: t0.toISOString(),
        updated_at: t0.toISOString(),
        links: { self: `https://relay.example.com/v1/messages/${msgId}` },
      },
      itemRow({ approval: true }) as never,
    );
    expect(view.channels).toEqual([
      { channel: "whatsapp", status: "queued" },
      { channel: "push", status: "sent", devices: 0 },
    ]);
  });
});

describe("inbox", () => {
  const keyRow = (scopes: string[]) => ({ app: appRow({ id: "launcher", name: "Launcher" }), keyId: "k1", lastUsedAt: new Date(), scopes, allowedChannels: null });
  const row = (n: number, over: Record<string, unknown> = {}) => ({
    i: itemRow({ id: `c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c1${n}`, createdAt: new Date(t0.getTime() - n * 1000), ...over }),
    appName: "Helpdesk",
  });

  it("round-trips the cursor and refuses a forged one", () => {
    const c = encodeCursor({ createdAt: t0, id: itemId });
    expect(decodeCursor(c)).toEqual({ t: t0.toISOString(), id: itemId });
    expect(() => decodeCursor("nope")).toThrow(expect.objectContaining({ status: 400, code: "invalid_cursor" }));
  });

  it("lists a page newest first with the unread count and next cursor", async () => {
    const s = scriptDb([[row(0), row(1), row(2)], [{ n: 4 }]]);
    const page = await listInbox(testDeps({ db: s.db }), { user: oid, limit: 2, unread: true, approval: true, app: "helpdesk" });
    expect(page.items.map((i) => i.id)).toEqual([row(0).i.id, row(1).i.id]);
    expect(page.items[0]).toEqual(inboxItemView(row(0).i as never, "Helpdesk"));
    expect(page.items[0]).toMatchObject({ notification: msgId, app_name: "Helpdesk", group: "ticket-42", read_at: null });
    expect(page.unread_count).toBe(4);
    expect(decodeCursor(page.next_cursor!)).toEqual({ t: row(1).i.createdAt.toISOString(), id: row(1).i.id });

    const last = await listInbox(testDeps({ db: scriptDb([[row(2)], [{ n: 4 }]]).db }), { user: oid, limit: 2, cursor: page.next_cursor! });
    expect(last.next_cursor).toBeNull();
  });

  it("needs inbox:proxy, and answers the list route", async () => {
    const denied = await createApp(testDeps({ db: scriptDb([[keyRow([...DEFAULT_API_KEY_SCOPES])]]).db })).request(`/v1/inbox?user=${oid}`, {
      headers: { authorization: "Bearer rb_launcher_x" },
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ required_scope: "inbox:proxy" });

    const s = scriptDb([[keyRow(["inbox:proxy"])], [row(0)], [{ n: 1 }]]);
    const res = await createApp(testDeps({ db: s.db })).request(`/v1/inbox?user=${oid}&unread=1&approval=0`, { headers: { authorization: "Bearer rb_launcher_x" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ items: [{ id: row(0).i.id, title: "Ticket updated" }], unread_count: 1, next_cursor: null });

    const bad = await createApp(testDeps({ db: scriptDb([[keyRow(["inbox:proxy"])]]).db })).request(`/v1/inbox?user=${oid}&cursor=nope`, {
      headers: { authorization: "Bearer rb_launcher_x" },
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "invalid_cursor" });
  });

  it("marks one item read once, with an inbox.read event, and 404s for someone else's", async () => {
    const read = new Date("2026-12-14T10:00:00Z");
    const q = recordingQueue();
    const s = scriptDb([[itemRow({ readAt: read })], [row(0, { id: itemId, readAt: read })], [{ n: 3 }], [{ id: "launcher" }]]);
    const out = await markRead(testDeps({ db: s.db, queue: q.queue }), itemId, oid);
    expect(out).toMatchObject({ item: { id: itemId, read_at: read.toISOString() }, unread_count: 3 });
    expect(q.jobs).toHaveLength(1);
    expect(q.jobs[0]!.options).toEqual({ singletonKey: `${itemId}:inbox.read:launcher` });

    // Already read: same answer, no new event.
    const q2 = recordingQueue();
    const again = await markRead(testDeps({ db: scriptDb([[], [row(0, { id: itemId, readAt: read })], [{ n: 3 }]]).db, queue: q2.queue }), itemId, oid);
    expect(again?.item.read_at).toBe(read.toISOString());
    expect(q2.jobs).toEqual([]);

    expect(await markRead(testDeps({ db: scriptDb([[], []]).db }), itemId, oid)).toBeNull();
  });

  it("answers the mark-read routes", async () => {
    const res = await createApp(testDeps({ db: scriptDb([[keyRow(["inbox:proxy"])], [], []]).db })).request(`/v1/inbox/${itemId}/read`, {
      method: "POST",
      headers: { authorization: "Bearer rb_launcher_x", "content-type": "application/json" },
      body: JSON.stringify({ user: oid }),
    });
    expect(res.status).toBe(404);

    const q = recordingQueue();
    const s = scriptDb([[keyRow(["inbox:proxy"])], [itemRow(), itemRow({ id: "c0a8012e-7f3b-4b6e-9d21-2f6a3e9b7c11" })], [{ n: 0 }], [{ id: "launcher" }]]);
    const all = await createApp(testDeps({ db: s.db, queue: q.queue })).request("/v1/inbox/read-all", {
      method: "POST",
      headers: { authorization: "Bearer rb_launcher_x", "content-type": "application/json" },
      body: JSON.stringify({ user: oid, app: "helpdesk" }),
    });
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual({ marked: 2, unread_count: 0 });
    expect(q.jobs).toHaveLength(2);
  });

  it("marks all read without events when nothing was unread", async () => {
    const q = recordingQueue();
    expect(await markAllRead(testDeps({ db: scriptDb([[], [{ n: 0 }]]).db, queue: q.queue }), oid)).toEqual({ marked: 0, unread_count: 0 });
    expect(q.jobs).toEqual([]);
  });
});

describe("inbox webhooks", () => {
  it("posts a signed inbox event to the front app named in the job", async () => {
    const job = {
      eventId: "evt_1",
      type: "inbox.created" as const,
      appId: "launcher",
      itemId,
      messageId: msgId,
      user: oid,
      unreadCount: 4,
      at: t0.toISOString(),
    };
    const s = scriptDb([
      [{ i: itemRow(), appName: "Helpdesk" }],
      [appRow({ id: "launcher", name: "Launcher", statusWebhookUrl: "https://launcher.example.com/hooks" })],
      [],
      [{}],
    ]);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    await notifyApp(testDeps({ db: s.db }), job, 0, fetchFn);
    expect(calls[0]!.url).toBe("https://launcher.example.com/hooks");
    const sent = JSON.parse(String(calls[0]!.init.body));
    expect(sent).toEqual(buildInboxEvent(job, inboxItemView(itemRow() as never, "Helpdesk")));
    expect(sent).toMatchObject({ id: "evt_1", object: "event", type: "inbox.created", data: { user: oid, unread_count: 4, item: { id: itemId } } });
    expect(new Headers(calls[0]!.init.headers).get("relayboss-event-type")).toBe("inbox.created");
    expect(s.writes.find((w) => w.op === "insert")!.payload).toMatchObject({ eventId: "evt_1", appId: "launcher", eventType: "inbox.created", messageId: msgId });
  });
});

describe("push delivery of a notification", () => {
  it("sends the inbox fields with urgency high for an approval", async () => {
    const push = pushProvider();
    const device = {
      id: "8d3e6f1a-2b4c-4d5e-9f60-718293a4b5c6",
      userOid: oid,
      appId: "launcher",
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      p256dh: "p",
      auth: "a",
      createdAt: t0,
    };
    const s = scriptDb([
      [{ d: deliveryRow(), m: messageRow() }],
      [], // attempts
      [{ id: itemId, kind: "approval_needed", approval: true, sensitive: false }],
      [{ name: "Helpdesk" }],
      [], // sent content
      [device],
      [], // last pushed
    ]);
    await runDelivery(testDeps({ db: s.db, providers: { push: push.provider } }), deliveryRow().id, 0);
    expect(push.sent).toHaveLength(1);
    expect(push.sent[0]!.urgency).toBe("high");
    expect(JSON.parse(push.sent[0]!.payload)).toMatchObject({ id: msgId, inbox_item: itemId, kind: "approval_needed", approval: true, title: "Ticket updated" });
  });
});

describe("inbox retention", () => {
  it("clears title and text of old items", async () => {
    const s = scriptDb([[], [{ id: "a" }, { id: "b" }]]);
    expect(await redactExpiredInbox(testDeps({ db: s.db }), t0, 1000)).toBe(2);
    expect(s.writes[0]).toEqual({ op: "update", payload: { title: null, text: null, redactedAt: t0 } });
  });
});
