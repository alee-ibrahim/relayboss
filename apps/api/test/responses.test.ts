import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DELIVERY_ERROR_CODES, deliveryError } from "@relayboss/providers";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp, toApiError } from "../src/app";
import type { Db } from "../src/db/client";
import { buildWebhookEvent, webhookHeaders } from "../src/jobs/notify";
import { alertOperators, resetAlerts } from "../src/lib/alerts";
import { API_ERRORS, ApiError, ERROR_DOCS_URL, validationError } from "../src/lib/errors";
import { RateLimiter } from "../src/lib/rate-limit";
import { pickRequestId } from "../src/lib/request-id";
import { buildMessageView } from "../src/services/message-view";
import { canonicalJson, requestHash, type MessageRow, type DeliveryRow } from "../src/services/messages";
import { testDeps } from "../src/test-deps";

/** A chainable stand-in for Drizzle: every select resolves to the next queued result. */
function fakeDb(selects: unknown[][] = []) {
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
    insert: () => ({ values: () => chain([]) }),
  };
  return db as unknown as Db;
}

const appRow = {
  id: "helpdesk",
  name: "Helpdesk",
  statusWebhookUrl: null,
  webhookSecret: "x",
  rateLimitPerMinute: 100,
  whatsappSender: null,
  disabled: false,
  createdAt: new Date(),
};
const authRow = { app: appRow, keyId: "k1", lastUsedAt: new Date(), scopes: ["messages:send", "messages:read"], allowedChannels: null };

const msgId = "6f1c2b9e-0000-4000-8000-000000000001";
const waId = "6f1c2b9e-0000-4000-8000-0000000000a1";
const smsId = "6f1c2b9e-0000-4000-8000-0000000000a2";
const t0 = new Date("2026-12-07T09:30:00Z");

const body = { to: { phone: "+12025550101" }, content: { text: "Alex replied to #1042." } };
const parsedBody = { ...body, channels: "auto", attachments: [] } as const;

const message = (over: Partial<MessageRow> = {}): MessageRow => ({
  id: msgId,
  appId: "helpdesk",
  idempotencyKey: "ticket-1",
  requestHash: requestHash({ ...parsedBody, attachments: [], channels: "auto" }),
  plan: [
    { channel: "whatsapp", decision: "send", reason_code: "on_whatsapp", reason: "The number is on WhatsApp (checked 2026-12-05)." },
    { channel: "sms", decision: "fallback", reason_code: "sms_fallback", reason: "Sent only if WhatsApp fails.", fallback_after_minutes: 10 },
    { channel: "email", decision: "skip", reason_code: "no_address", reason: "No email address given." },
  ],
  content: { text: "Alex replied to #1042." },
  toPhone: "12025550101",
  toEmail: null,
  toUser: null,
  requestedChannels: "auto",
  smsFallback: true,
  senders: { sms: "Example" },
  attachments: [],
  status: "queued",
  apiKeyId: "k1",
  adminTokenId: null,
  redactedAt: null,
  createdAt: t0,
  updatedAt: t0,
  ...over,
});

const delivery = (over: Partial<DeliveryRow>): DeliveryRow => ({
  id: waId,
  messageId: msgId,
  channel: "whatsapp",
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

const viewConfig = { ...testDeps().config, MSGOWL_SENDER_ID: "Default", WHATSAPP_PROVIDER: "evolution" as const, EVOLUTION_INSTANCE: "main" };

describe("problem details", () => {
  it("serializes an ApiError as RFC 9457 with code, hint and request id", () => {
    const p = new ApiError(422, "invalid_content", "Email needs a subject.", { errors: [] }).toProblem("req_1");
    expect(p).toEqual({
      type: `${ERROR_DOCS_URL}#invalid_content`,
      title: "Content cannot be sent",
      status: 422,
      code: "invalid_content",
      detail: "Email needs a subject.",
      hint: API_ERRORS.invalid_content.hint,
      request_id: "req_1",
      errors: [],
    });
  });

  it("turns Zod issues into friendly field errors", () => {
    const schema = z.object({
      to: z.object({ phone: z.string().min(3) }),
      template: z.string().regex(/^a\./, { message: "Must start with a." }),
      lang: z.enum(["dv", "en"]),
      email: z.email(),
      ids: z.array(z.uuid()).max(1),
      refs: z.array(z.uuid()).max(1),
    });
    // Zod 4 stops at a failed array length check before checking elements, so the
    // UUID format is exercised with a separate, valid-length array.
    const r = schema.safeParse({ to: { phone: "1" }, template: "x", lang: "fr", email: "nope", ids: ["a", "b"], refs: ["a"] });
    const err = validationError(r.error!, "body");
    expect(err.status).toBe(400);
    expect(err.toProblem().errors).toEqual(
      expect.arrayContaining([
        { field: "body.to.phone", code: "too_small", message: "Must be at least 3 characters long." },
        { field: "body.template", code: "invalid_format", message: "Must start with a." },
        { field: "body.lang", code: "invalid_value", message: 'Must be one of: "dv", "en".' },
        { field: "body.email", code: "invalid_format", message: "Must be a valid email address." },
        { field: "body.ids", code: "too_big", message: "Must have at most 1 item." },
        { field: "body.refs.0", code: "invalid_format", message: "Must be a UUID." },
      ]),
    );
    const missing = z.object({ template: z.string() }).safeParse({});
    expect(validationError(missing.error!, "body").toProblem()).toMatchObject({
      detail: "body.template: Required.",
      errors: [{ field: "body.template", code: "required", message: "Required." }],
    });
  });

  it("maps unknown and database errors", () => {
    expect(toApiError(new Error("boom"))).toMatchObject({ status: 500, code: "internal_error" });
    const down = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    expect(toApiError(down)).toMatchObject({ status: 503, code: "service_unavailable", headers: { "retry-after": "5" } });
  });

  it("documents every error code in docs/errors.md", () => {
    const doc = readFileSync(new URL("../../../docs/errors.md", import.meta.url), "utf8");
    for (const code of [...Object.keys(API_ERRORS), ...DELIVERY_ERROR_CODES]) {
      expect(doc, `docs/errors.md is missing ${code}`).toContain(`### ${code}`);
    }
  });
});

describe("HTTP responses", () => {
  it("echoes a safe X-Request-Id and replaces an unsafe one", async () => {
    expect(pickRequestId("abc-123")).toBe("abc-123");
    expect(pickRequestId("bad id\nx")).toMatch(/^req_/);
    const app = createApp(testDeps());
    const res = await app.request("/healthz", { headers: { "x-request-id": "trace-42" } });
    expect(res.headers.get("x-request-id")).toBe("trace-42");
  });

  it("answers unknown routes with a problem", async () => {
    const res = await createApp(testDeps()).request("/v2/nothing", { headers: { "x-request-id": "r1" } });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(await res.json()).toMatchObject({ code: "not_found", request_id: "r1" });
  });

  it("validates the send body with field errors, after auth", async () => {
    const app = createApp(testDeps({ db: fakeDb([[authRow]]) }));
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json" },
      body: JSON.stringify({ to: {}, content: { text: "" }, channels: ["fax"] }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("ratelimit-limit")).toBe("100");
    expect(res.headers.get("ratelimit-remaining")).toBe("99");
    const p = (await res.json()) as { code: string; errors: Array<{ field: string }> };
    expect(p.code).toBe("validation_failed");
    expect(p.errors.map((e) => e.field)).toEqual(expect.arrayContaining(["body.to", "body.content.text", "body.channels"]));
  });

  it("checks whatsapp.meta for shape only", async () => {
    const app = createApp(testDeps({ db: fakeDb([[authRow]]) }));
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json" },
      body: JSON.stringify({ ...body, whatsapp: { meta: { template: { name: "", language: {}, components: [{}] } } } }),
    });
    expect(res.status).toBe(400);
    const p = (await res.json()) as { errors: Array<{ field: string }> };
    expect(p.errors.map((e) => e.field)).toEqual(
      expect.arrayContaining([
        "body.whatsapp.meta.template.name",
        "body.whatsapp.meta.template.language.code",
        "body.whatsapp.meta.template.components.0.type",
      ]),
    );
  });

  it("refuses malformed JSON and non-JSON bodies", async () => {
    const send = (init: RequestInit) =>
      createApp(testDeps({ db: fakeDb([[authRow]]) })).request("/v1/messages", {
        method: "POST",
        ...init,
        headers: { authorization: "Bearer rb_helpdesk_x", ...(init.headers as Record<string, string>) },
      });
    const bad = await send({ body: "{nope", headers: { "content-type": "application/json" } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "malformed_json" });
    const text = await send({ body: "hello", headers: { "content-type": "text/plain" } });
    expect(text.status).toBe(415);
    expect(await text.json()).toMatchObject({ code: "unsupported_media_type" });
  });

  it("refuses bodies over 1 MiB", async () => {
    const app = createApp(testDeps({ db: fakeDb([[authRow]]) }));
    const payload = JSON.stringify({ ...body, content: { text: "x".repeat(1024 * 1024) } });
    const res = await app.request("/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json", "content-length": String(payload.length) },
      body: payload,
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "payload_too_large" });
  });

  it("rate limits with Retry-After and RateLimit headers", async () => {
    const tight = { ...authRow, app: { ...appRow, rateLimitPerMinute: 1 } };
    // auth, the first request's (empty) message lookup, then auth again
    const app = createApp(testDeps({ db: fakeDb([[tight], [], [tight]]), apiLimiter: new RateLimiter() }));
    const get = () => app.request(`/v1/messages/${msgId}`, { headers: { authorization: "Bearer rb_helpdesk_x" } });
    await get();
    const res = await get();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(res.headers.get("ratelimit-remaining")).toBe("0");
    expect(await res.json()).toMatchObject({ code: "rate_limited", retry_after: expect.any(Number) });
  });
});

describe("idempotency", () => {
  const post = (db: Db, payload: unknown = body) =>
    createApp(testDeps({ db })).request("/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer rb_helpdesk_x", "content-type": "application/json", "idempotency-key": "ticket-1" },
      body: JSON.stringify(payload),
    });

  it("hashes requests independent of key order", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe('{"a":{"d":[1,{"x":1,"y":2}]},"b":1}');
  });

  it("replays the original message with Idempotent-Replayed: true", async () => {
    const m = message();
    const wa = delivery({});
    const res = await post(fakeDb([[authRow], [m], [m], [wa], [{ deliveryId: waId, status: "pending", detail: null, at: t0 }]]));
    expect(res.status).toBe(202);
    expect(res.headers.get("idempotent-replayed")).toBe("true");
    expect(res.headers.get("location")).toBe(`https://relay.example.com/v1/messages/${msgId}`);
    const view = (await res.json()) as { id: string; status: string; plan: unknown[]; channels: Array<{ channel: string; status: string }> };
    expect(view.id).toBe(msgId);
    expect(view.status).toBe("queued");
    expect(view.plan).toHaveLength(3);
    expect(view.channels.map((c) => [c.channel, c.status])).toEqual([
      ["whatsapp", "queued"],
      ["sms", "fallback_scheduled"],
    ]);
  });

  it("refuses the same key with a different body (409)", async () => {
    const res = await post(fakeDb([[authRow], [message()]]), { ...body, content: { text: "Someone else replied to #1042." } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "idempotency_conflict", message_id: msgId });
  });
});

describe("message view", () => {
  it("shows a failed SMS with a normalized error, timestamps and the raw response apart", () => {
    const sms = delivery({
      id: smsId,
      channel: "sms",
      status: "failed",
      attempts: 1,
      provider: "msgowl",
      providerMessageId: "8848",
      error: "The operator reported the number as invalid.",
      errorCode: "recipient_invalid",
      providerResponse: {
        providerMessageId: "8848",
        last_status: { delivery_status: 6, sms_status: 6 },
        error: deliveryError("recipient_invalid", { provider_code: "delivery_status=6 sms_status=6", reason: "The operator reported the number as invalid." }),
      },
      sentAt: new Date("2026-12-07T09:30:02Z"),
    });
    const events = [
      { deliveryId: smsId, status: "pending", detail: null, at: t0 },
      { deliveryId: smsId, status: "sent", detail: null, at: new Date("2026-12-07T09:30:02Z") },
      {
        deliveryId: smsId,
        status: "failed",
        detail: { error: { code: "recipient_invalid", reason: "The operator reported the number as invalid." } },
        at: new Date("2026-12-07T09:31:10Z"),
      },
    ];
    const view = buildMessageView(message({ smsFallback: false, requestedChannels: ["sms"] }), [sms], events, viewConfig);
    expect(view.status).toBe("failed");
    expect(view.channels[0]).toMatchObject({
      status: "failed",
      sender: "Example",
      error: { code: "recipient_invalid", retryable: false, provider_code: "delivery_status=6 sms_status=6" },
      timestamps: { queued_at: t0.toISOString(), sent_at: "2026-12-07T09:30:02.000Z", failed_at: "2026-12-07T09:31:10.000Z" },
      provider_response: { last_status: { delivery_status: 6, sms_status: 6 } },
    });
    expect(view.channels[0]!.timeline.map((t) => t.status)).toEqual(["queued", "sent", "failed"]);
  });

  it("schedules the SMS fallback from the WhatsApp send time, and drops it once delivered", () => {
    const sentAt = new Date("2026-12-07T09:30:05Z");
    const sent = buildMessageView(message(), [delivery({ status: "sent", attempts: 1, sentAt })], [], viewConfig);
    expect(sent.status).toBe("sent");
    expect(sent.channels[1]).toMatchObject({ channel: "sms", status: "fallback_scheduled", scheduled_at: "2026-12-07T09:40:05.000Z", fallback_for: waId });
    expect(sent.plan[0]).toMatchObject({ sender: "main" });

    const delivered = buildMessageView(message(), [delivery({ status: "delivered", sentAt, deliveredAt: sentAt })], [], viewConfig);
    expect(delivered.status).toBe("delivered");
    expect(delivered.channels[1]).toMatchObject({ status: "skipped", skip_reason: { code: "whatsapp_delivered" } });
  });

  it("links a WhatsApp delivery to the SMS that replaced it", () => {
    const wa = delivery({ status: "failed", attempts: 1, supersededBy: smsId, errorCode: "recipient_not_on_whatsapp", error: "The number is not on WhatsApp." });
    const sms = delivery({ id: smsId, channel: "sms", status: "pending", attempts: 0 });
    const view = buildMessageView(message(), [wa, sms], [], viewConfig);
    expect(view.status).toBe("queued");
    expect(view.channels[0]).toMatchObject({ replaced_by: smsId, error: { code: "recipient_not_on_whatsapp" } });
    expect(view.channels[1]).toMatchObject({ fallback_for: waId, status: "queued" });
  });

  it("gives the provider's actual error as the SMS fallback's plan reason", () => {
    const wa = delivery({
      status: "failed",
      attempts: 1,
      provider: "meta",
      supersededBy: smsId,
      errorCode: "whatsapp_template_required",
      error: "More than 24 hours since the recipient last replied: WhatsApp only allows an approved template.",
      providerResponse: { error: { code: "whatsapp_template_required", retryable: false, provider_code: 131047 } },
    });
    const sms = delivery({ id: smsId, channel: "sms", status: "sent", attempts: 1 });
    const view = buildMessageView(message(), [wa, sms], [], viewConfig);
    expect(view.plan[1]).toMatchObject({
      channel: "sms",
      decision: "fallback",
      reason_code: "whatsapp_failed",
      whatsapp_error: "whatsapp_template_required",
    });
    expect(view.plan[1]?.reason).toMatch(/^Sent by SMS because WhatsApp failed \(whatsapp_template_required\)/);
    expect(view.channels[0]?.error).toMatchObject({ code: "whatsapp_template_required", retryable: false, provider_code: 131047 });
    // Not failed (yet): the plan keeps the planned reason.
    expect(buildMessageView(message(), [delivery({ status: "sent" })], [], viewConfig).plan[1]?.reason_code).toBe("sms_fallback");
  });
});

describe("status webhooks", () => {
  it("builds one event shape and signs it", () => {
    const view = buildMessageView(message(), [delivery({ status: "delivered", sentAt: t0, deliveredAt: t0 })], [], viewConfig);
    const event = buildWebhookEvent({ eventId: "evt_1", type: "message.delivered", messageId: msgId, deliveryId: waId, at: t0.toISOString() }, view);
    expect(event).toMatchObject({ id: "evt_1", object: "event", type: "message.delivered", data: { channel: { id: waId, status: "delivered" } } });
    const raw = JSON.stringify(event);
    const now = new Date("2026-12-07T10:00:00Z");
    const h = webhookHeaders("secret", event, raw, now);
    const t = Math.floor(now.getTime() / 1000);
    expect(h).toMatchObject({ "relayboss-event-id": "evt_1", "relayboss-event-type": "message.delivered", "relayboss-timestamp": String(t) });
    expect(h["relayboss-signature"]).toBe(`t=${t},v1=${createHmac("sha256", "secret").update(`${t}.${raw}`).digest("hex")}`);
  });
});

describe("operator alerts", () => {
  it("alerts once an hour per provider and code", async () => {
    resetAlerts();
    const calls: unknown[] = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      return new Response("ok");
    }) as unknown as typeof fetch;
    const config = { ALERT_WEBHOOK_URL: "https://alerts.example.com/hook" };
    const input = { provider: "msgowl", channel: "sms", error: deliveryError("provider_balance_low") };
    expect(await alertOperators(config, input, fetchFn, 0)).toBe(true);
    expect(await alertOperators(config, input, fetchFn, 60_000)).toBe(false);
    expect(await alertOperators(config, input, fetchFn, 3_600_001)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ type: "provider.error", provider: "msgowl", code: "provider_balance_low" });
  });
});
