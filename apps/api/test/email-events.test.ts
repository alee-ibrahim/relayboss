import { CloudflareQueueConsumer, type PulledMessage } from "@relayboss/providers";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import type { JobQueue } from "../src/deps";
import { handleEmailEvent, pollEmailEvents } from "../src/services/email-events";
import type { DeliveryRow } from "../src/services/messages";
import { testDeps } from "../src/test-deps";

const NOW = Date.parse("2026-12-08T10:01:00Z");

const delivery = (over: Partial<DeliveryRow> = {}): DeliveryRow => ({
  id: "d1",
  messageId: "m1",
  channel: "email",
  status: "sent",
  provider: "cloudflare-email",
  providerMessageId: "<abc@example.com>",
  reason: null,
  error: null,
  errorCode: null,
  attempts: 1,
  supersededBy: null,
  content: null,
  providerResponse: { status: "sent" },
  sentAt: new Date("2026-12-08T10:00:00Z"),
  deliveredAt: null,
  costAmount: null,
  costCurrency: null,
  costSource: null,
  units: null,
  costDetail: null,
  createdAt: new Date("2026-12-08T10:00:00Z"),
  updatedAt: new Date("2026-12-08T10:00:00Z"),
  ...over,
});

/** Drizzle stand-in: selects resolve to queued results; updates and inserts are recorded; transactions run inline. */
function fakeDb(selects: unknown[][]) {
  const updates: Record<string, unknown>[] = [];
  const inserts: unknown[] = [];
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
    select: () => {
      const next = selects.shift() ?? [];
      return chain(() => next);
    },
    insert: () => ({
      values: (v: unknown) => {
        inserts.push(v);
        return chain(() => []);
      },
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => {
        updates.push(v);
        return chain(() => [{ ...delivery(), ...v }]);
      },
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  return { db: db as unknown as Db, updates, inserts };
}

function recordingQueue() {
  const jobs: Array<{ name: string; data: object }> = [];
  const queue: JobQueue = {
    send: async (name, data) => {
      jobs.push({ name, data });
      return null;
    },
  };
  return { queue, jobs };
}

const cfEvent = (type: string, payload: Record<string, unknown> = {}) => ({
  type: `cf.email.sending.message.${type}`,
  source: { type: "email.sending", zoneId: "z", domain: "example.com" },
  payload: { eventId: "e1", messageId: "abc@example.com", recipient: "user@example.net", ...payload },
  metadata: { eventTimestamp: "2026-12-08T10:00:04.000Z" },
});

const pulled = (body: unknown, over: Partial<PulledMessage> = {}): PulledMessage => ({
  id: "q1",
  leaseId: "L1",
  attempts: 1,
  timestampMs: NOW - 30_000,
  body,
  ...over,
});

describe("Cloudflare email events", () => {
  it("marks the email delivered at the event time, rolls the message up and notifies the app", async () => {
    // find delivery; refresh: message row (locked), its deliveries
    const { db, updates, inserts } = fakeDb([[delivery()], [{ status: "sending" }], [{ status: "delivered" }]]);
    const { queue, jobs } = recordingQueue();
    const r = await handleEmailEvent(testDeps({ db, queue }), pulled(cfEvent("delivered", { delivery: { status: "delivered" } })), NOW);
    expect(r).toBe("applied");
    expect(updates[0]).toMatchObject({ status: "delivered", deliveredAt: new Date("2026-12-08T10:00:04.000Z") });
    expect(updates[0]?.providerResponse).toMatchObject({ status: "sent", last_status: { event: "delivered" } });
    expect(inserts[0]).toMatchObject({ deliveryId: "d1", status: "delivered", detail: { source: "cloudflare_event", event: "delivered" } });
    // the message status is recomputed from the deliveries: sending -> delivered
    expect(updates[1]).toMatchObject({ status: "delivered" });
    expect(jobs).toEqual([expect.objectContaining({ name: "notify-app", data: expect.objectContaining({ type: "message.delivered", deliveryId: "d1" }) })]);
  });

  it("fails the delivery on a bounce with the normalized reason", async () => {
    const { db, updates } = fakeDb([[delivery()], [{ status: "sent" }], [{ status: "failed" }]]);
    const r = await handleEmailEvent(
      testDeps({ db }),
      pulled(cfEvent("bounced", { bounce: { type: "hard", reason: "550 5.1.1 User unknown" } })),
      NOW,
    );
    expect(r).toBe("applied");
    expect(updates[0]).toMatchObject({ status: "failed", errorCode: "recipient_bounced" });
    expect(updates[1]).toMatchObject({ status: "failed" });
  });

  it("keeps a deferred email sent, recording what Cloudflare said", async () => {
    const { db, updates, inserts } = fakeDb([[delivery()], [{ status: "sent" }], [{ status: "sent" }]]);
    await handleEmailEvent(testDeps({ db }), pulled(cfEvent("deferred", { bounce: { type: "soft" } })), NOW);
    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty("status");
    expect(updates[0]?.providerResponse).toMatchObject({ last_status: { event: "deferred" } });
    expect(inserts).toHaveLength(0);
  });

  it("retries events for unknown messages for a while, then drops them; ignores other events", async () => {
    expect(await handleEmailEvent(testDeps({ db: fakeDb([[]]).db }), pulled(cfEvent("delivered")), NOW)).toBe("retry");
    expect(await handleEmailEvent(testDeps({ db: fakeDb([[]]).db }), pulled(cfEvent("delivered"), { timestampMs: NOW - 3_600_000 }), NOW)).toBe("unknown");
    expect(await handleEmailEvent(testDeps({ db: fakeDb([]).db }), pulled({ type: "something.else" }), NOW)).toBe("ignored");
  });

  it("pulls, applies and acknowledges a batch; failures go back for redelivery", async () => {
    const { db } = fakeDb([[delivery()], [{ status: "sending" }], [{ status: "delivered" }], []]);
    const requests: Array<{ url: string; body: unknown }> = [];
    const replies = [
      {
        success: true,
        result: {
          messages: [
            { id: "a", lease_id: "LA", attempts: 1, timestamp_ms: NOW - 1000, body: cfEvent("delivered") },
            { id: "b", lease_id: "LB", attempts: 1, timestamp_ms: NOW - 1000, body: cfEvent("delivered", { messageId: "other@example.com" }) },
            { id: "c", lease_id: "LC", attempts: 1, timestamp_ms: NOW - 1000, body: JSON.stringify({ type: "x" }) },
          ],
        },
      },
      { success: true, result: null },
    ];
    const fetchFn = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(replies.shift()), { status: 200 });
    }) as unknown as typeof fetch;
    const emailEvents = new CloudflareQueueConsumer({ accountId: "acc", queueId: "q", apiToken: "t", fetch: fetchFn });
    const r = await pollEmailEvents(testDeps({ db, providers: { emailEvents } }), NOW);
    expect(r).toEqual({ pulled: 3, applied: 1, unknown: 0, ignored: 1 });
    expect(requests[1]).toEqual({
      url: "https://api.cloudflare.com/client/v4/accounts/acc/queues/q/messages/ack",
      body: { acks: [{ lease_id: "LA" }, { lease_id: "LC" }], retries: [{ lease_id: "LB" }] },
    });
    expect(requests).toHaveLength(2);
  });

  it("does nothing without an events queue", async () => {
    expect(await pollEmailEvents(testDeps(), NOW)).toEqual({ pulled: 0, applied: 0, unknown: 0, ignored: 0 });
  });
});
