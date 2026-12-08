import { describe, expect, it } from "vitest";
import { CloudflareQueueConsumer, decodeQueueBody, normalizeEmailMessageId, parseEmailEvent } from "../src/index";
import { mockFetch } from "./helpers";

const event = (type: string, payload: Record<string, unknown> = {}) => ({
  type: `cf.email.sending.message.${type}`,
  source: { type: "email.sending", zoneId: "z", domain: "example.com" },
  payload: { eventId: "e1", messageId: "<abc@example.com>", sender: "noreply@example.com", recipient: "user@example.net", ...payload },
  metadata: { accountId: "acc", eventSubscriptionId: "sub", eventSchemaVersion: 1, eventTimestamp: "2026-12-08T10:00:05.000Z" },
});

describe("parseEmailEvent", () => {
  it("maps delivered to delivered, with the event time", () => {
    const e = parseEmailEvent(event("delivered", { terminal: true, delivery: { status: "delivered", smtpStatusCode: "250" } }));
    expect(e).toMatchObject({ type: "delivered", status: "delivered", messageId: "<abc@example.com>", recipient: "user@example.net", at: "2026-12-08T10:00:05.000Z" });
    expect(e?.raw).toMatchObject({ event: "delivered", event_id: "e1", delivery: { status: "delivered" } });
  });

  it("maps hard and soft bounces to failed with their own reasons", () => {
    const hard = parseEmailEvent(
      event("bounced", {
        delivery: { status: "bounced", smtpEnhancedStatusCode: "5.1.1" },
        bounce: { type: "hard", classification: "permanent_failure", reason: "550 5.1.1 User unknown" },
      }),
    );
    expect(hard).toMatchObject({ status: "failed", error: { code: "recipient_bounced", provider_code: "5.1.1", provider_message: "550 5.1.1 User unknown" } });
    const soft = parseEmailEvent(event("bounced", { bounce: { type: "soft", reason: "451 try later" } }));
    expect(soft).toMatchObject({ status: "failed", error: { code: "recipient_unreachable" } });
  });

  it("maps rejected and failed to failed, and leaves deferred and complained without a status change", () => {
    expect(parseEmailEvent(event("rejected", { rejection: { reason: "suppressed", detail: "Recipient is suppressed" } }))).toMatchObject({
      status: "failed",
      error: { code: "recipient_suppressed", provider_message: "Recipient is suppressed" },
    });
    expect(parseEmailEvent(event("rejected", { rejection: { reason: "spam" } }))?.error?.code).toBe("content_rejected");
    expect(parseEmailEvent(event("failed", { failure: { reason: "delivery_failed" } }))).toMatchObject({ status: "failed", error: { code: "delivery_failed" } });
    const deferred = parseEmailEvent(event("deferred", { bounce: { type: "soft" } }));
    expect(deferred).toMatchObject({ type: "deferred", status: null });
    expect(deferred?.error).toBeUndefined();
    expect(parseEmailEvent(event("complained", { complaint: { type: "abuse" } }))).toMatchObject({ type: "complained", status: null, raw: { complaint: { type: "abuse" } } });
  });

  it("ignores anything that is not an Email Sending event", () => {
    expect(parseEmailEvent({ type: "cf.kv.namespace.created", payload: { messageId: "x" } })).toBeNull();
    expect(parseEmailEvent({ type: "cf.email.sending.message.delivered", payload: {} })).toBeNull();
    expect(parseEmailEvent("hello")).toBeNull();
    expect(parseEmailEvent(null)).toBeNull();
  });

  it("compares message ids without angle brackets or case", () => {
    expect(normalizeEmailMessageId("<AbC@example.com>")).toBe(normalizeEmailMessageId("abc@example.com"));
  });
});

describe("decodeQueueBody", () => {
  it("passes objects through and decodes JSON text or base64 JSON", () => {
    const body = { a: 1 };
    expect(decodeQueueBody(body)).toBe(body);
    expect(decodeQueueBody('{"a":1}')).toEqual(body);
    expect(decodeQueueBody(Buffer.from('{"a":1}').toString("base64"))).toEqual(body);
  });
});

describe("CloudflareQueueConsumer", () => {
  it("pulls a batch and acknowledges or retries by lease id", async () => {
    const { fetch, calls } = mockFetch(
      {
        body: {
          success: true,
          errors: [],
          result: {
            message_backlog_count: 1,
            messages: [{ id: "m1", lease_id: "L1", attempts: 1, timestamp_ms: 1700000000000, body: event("delivered") }],
          },
        },
      },
      { body: { success: true, errors: [], result: null } },
    );
    const q = new CloudflareQueueConsumer({ accountId: "acc", queueId: "q1", apiToken: "tok", fetch });
    const pulled = await q.pull(50, 30_000);
    expect(pulled.backlog).toBe(1);
    expect(pulled.messages).toEqual([{ id: "m1", leaseId: "L1", attempts: 1, timestampMs: 1700000000000, body: event("delivered") }]);
    await q.ack(["L1"], ["L2"]);
    expect(calls[0]).toMatchObject({
      url: "https://api.cloudflare.com/client/v4/accounts/acc/queues/q1/messages/pull",
      method: "POST",
      headers: { authorization: "Bearer tok" },
      body: { batch_size: 50, visibility_timeout_ms: 30_000 },
    });
    expect(calls[1]).toMatchObject({
      url: "https://api.cloudflare.com/client/v4/accounts/acc/queues/q1/messages/ack",
      body: { acks: [{ lease_id: "L1" }], retries: [{ lease_id: "L2" }] },
    });
  });

  it("sends nothing to acknowledge an empty batch, and reports API errors", async () => {
    const { fetch, calls } = mockFetch({ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } });
    const q = new CloudflareQueueConsumer({ accountId: "acc", queueId: "q1", apiToken: "tok", fetch });
    await q.ack([], []);
    expect(calls).toHaveLength(0);
    await expect(q.pull()).rejects.toThrow(/Authentication error/);
  });
});
