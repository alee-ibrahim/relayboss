import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { runSmsFallback } from "../src/jobs/deliver";
import { missingReceiptDecision } from "../src/services/contacts";
import { buildMessageView } from "../src/services/message-view";
import type { DeliveryRow, MessageRow } from "../src/services/messages";
import { testDeps } from "../src/test-deps";

const msgId = "6f1c2b9e-0000-4000-8000-000000000001";
const waId = "6f1c2b9e-0000-4000-8000-0000000000a1";
const t0 = new Date("2026-12-07T09:30:00Z");

const message = (over: Partial<MessageRow> = {}): MessageRow => ({
  id: msgId,
  appId: "helpdesk",
  idempotencyKey: "ticket-1",
  requestHash: "h",
  plan: [],
  content: { text: "Alex replied to #1042." },
  toPhone: "12025550101",
  toEmail: null,
  toUser: null,
  requestedChannels: "auto",
  smsFallback: true,
  senders: {},
  attachments: [],
  status: "sent",
  apiKeyId: "k1",
  adminTokenId: null,
  redactedAt: null,
  createdAt: t0,
  updatedAt: t0,
  ...over,
});

const delivery = (over: Partial<DeliveryRow> = {}): DeliveryRow => ({
  id: waId,
  messageId: msgId,
  channel: "whatsapp",
  provider: "evolution",
  providerMessageId: "wamid.1",
  status: "sent",
  reason: null,
  error: null,
  errorCode: null,
  attempts: 1,
  supersededBy: null,
  content: null,
  providerResponse: null,
  sentAt: t0,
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

/** Drizzle stand-in: selects resolve to queued results in order; inserts and transactions are recorded. */
function recordingDb(selects: unknown[][]) {
  const inserted: unknown[] = [];
  let transactions = 0;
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
    update: () => chain([]),
    insert: () => ({
      values: (v: unknown) => {
        inserted.push(v);
        return chain([]);
      },
    }),
    // The SMS hand-over runs in a transaction; returning null means "nothing created", enough to see it was tried.
    transaction: async () => {
      transactions += 1;
      return null;
    },
  };
  return { db: db as unknown as Db, inserted, transactions: () => transactions };
}

describe("missingReceiptDecision", () => {
  it("skips the missing-receipt SMS only for an accepted WhatsApp send to a confirmed number", () => {
    expect(missingReceiptDecision(delivery({ status: "sent" }), true)).toBe("skip_confirmed");
    expect(missingReceiptDecision(delivery({ status: "sent" }), false)).toBe("fallback");
  });

  it("still falls back when the WhatsApp send failed or was never accepted, confirmed or not", () => {
    expect(missingReceiptDecision(delivery({ status: "failed" }), true)).toBe("fallback");
    expect(missingReceiptDecision(delivery({ status: "pending" }), true)).toBe("fallback");
  });

  it("does nothing once delivered, read or handed over", () => {
    expect(missingReceiptDecision(delivery({ status: "delivered" }), false)).toBe("none");
    expect(missingReceiptDecision(delivery({ status: "read" }), true)).toBe("none");
    expect(missingReceiptDecision(delivery({ supersededBy: "x" }), false)).toBe("none");
  });
});

describe("runSmsFallback with WhatsApp confirmed", () => {
  it("skips the SMS for a confirmed number and records why on the delivery", async () => {
    const rec = recordingDb([[{ d: delivery(), m: message() }], [{ confirmed: true }]]);
    await runSmsFallback(testDeps({ db: rec.db }), waId);
    expect(rec.transactions()).toBe(0);
    expect(rec.inserted).toEqual([{ deliveryId: waId, status: "sent", detail: { sms_fallback: "skipped", reason: "whatsapp_confirmed" } }]);
  });

  it("sends the SMS when the number is not confirmed", async () => {
    const rec = recordingDb([[{ d: delivery(), m: message() }], [{ confirmed: false }], [message()]]);
    await runSmsFallback(testDeps({ db: rec.db }), waId);
    expect(rec.transactions()).toBe(1);
    expect(rec.inserted).toEqual([]);
  });

  it("sends the SMS for a number with no contact row", async () => {
    const rec = recordingDb([[{ d: delivery(), m: message() }], [], [message()]]);
    await runSmsFallback(testDeps({ db: rec.db }), waId);
    expect(rec.transactions()).toBe(1);
  });

  it("still sends the SMS for a confirmed number whose WhatsApp send never got accepted", async () => {
    const rec = recordingDb([[{ d: delivery({ status: "pending" }), m: message() }], [{ confirmed: true }], [message()]]);
    await runSmsFallback(testDeps({ db: rec.db }), waId);
    expect(rec.transactions()).toBe(1);
  });

  it("does nothing once delivered", async () => {
    const rec = recordingDb([[{ d: delivery({ status: "delivered" }), m: message() }]]);
    await runSmsFallback(testDeps({ db: rec.db }), waId);
    expect(rec.transactions()).toBe(0);
    expect(rec.inserted).toEqual([]);
  });
});

describe("message view", () => {
  it("explains a skipped backup SMS in the WhatsApp timeline", () => {
    const events = [
      { id: 1, deliveryId: waId, status: "pending", detail: null, at: t0 },
      { id: 2, deliveryId: waId, status: "sent", detail: null, at: new Date("2026-12-07T09:30:02Z") },
      { id: 3, deliveryId: waId, status: "sent", detail: { sms_fallback: "skipped", reason: "whatsapp_confirmed" }, at: new Date("2026-12-07T09:40:02Z") },
    ];
    const view = buildMessageView(message(), [delivery()], events, testDeps().config);
    expect(view.channels[0]!.timeline.at(-1)?.note).toMatch(/backup SMS skipped.*WhatsApp confirmed/);
  });
});
