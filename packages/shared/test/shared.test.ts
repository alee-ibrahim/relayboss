import { describe, expect, it } from "vitest";
import {
  aggregateMessageStatus,
  checkSmsLength,
  contentChannels,
  isLookupFresh,
  maskRecipient,
  needsSmsFallback,
  NOT_OPTED_OUT,
  nextDeliveryStatus,
  normalizePhone,
  planDeliveries,
  phoneText,
  smsInfo,
  type Channel,
  type PlanInput,
} from "../src/index";

describe("smsInfo", () => {
  it("counts GSM-7 text in 160/153 septet segments", () => {
    expect(smsInfo("a".repeat(160))).toMatchObject({ encoding: "gsm7", segments: 1, remaining: 0 });
    expect(smsInfo("a".repeat(161))).toMatchObject({ encoding: "gsm7", segments: 2 });
    expect(smsInfo("a".repeat(306)).segments).toBe(2);
    expect(smsInfo("a".repeat(307)).segments).toBe(3);
  });

  it("counts extension characters as two septets", () => {
    expect(smsInfo("€").units).toBe(2);
    expect(smsInfo("{}").units).toBe(4);
  });

  it("switches to UCS-2 for Thaana with 70/67 limits", () => {
    const thaana = "ހ".repeat(70);
    expect(smsInfo(thaana)).toMatchObject({ encoding: "ucs2", segments: 1, remaining: 0 });
    expect(smsInfo(`${thaana}ހ`).segments).toBe(2);
    expect(smsInfo("ހ".repeat(134)).segments).toBe(2);
    expect(smsInfo("ހ".repeat(135)).segments).toBe(3);
  });

  it("counts characters outside the BMP as two UTF-16 units", () => {
    expect(smsInfo("😀").units).toBe(2);
  });

  it("checks a segment limit", () => {
    expect(checkSmsLength("hello", 1).ok).toBe(true);
    expect(checkSmsLength("ހ".repeat(71), 1).ok).toBe(false);
  });
});

describe("normalizePhone", () => {
  const mv = { defaultCountryCode: "960", localLength: 7 };
  it("adds the default country code to local numbers", () => {
    expect(normalizePhone("7xx xxxx".replace(/x/g, "1"), mv)).toBe("9607111111");
  });
  it("keeps international numbers", () => {
    expect(normalizePhone("+960 711-1111", mv)).toBe("9607111111");
    expect(normalizePhone("00447700900123", mv)).toBe("447700900123");
  });
  it("rejects junk", () => {
    expect(normalizePhone("call me", mv)).toBeNull();
    expect(normalizePhone("123", mv)).toBeNull();
  });
  it("masks recipients", () => {
    expect(maskRecipient("9607111111")).toBe("960711****");
    expect(maskRecipient("someone@example.com")).toBe("so***@example.com");
  });
});

describe("message content", () => {
  it("falls back to text on phone channels", () => {
    expect(phoneText({ text: "Hi", sms: "Hi by SMS" }, "sms")).toBe("Hi by SMS");
    expect(phoneText({ text: "Hi", sms: " " }, "sms")).toBe("Hi");
    expect(phoneText({ text: "Hi", whatsapp: "*Hi*" }, "whatsapp")).toBe("*Hi*");
  });

  it("can go by email only with a subject", () => {
    expect([...contentChannels({ text: "Hi" })]).toEqual(["whatsapp", "sms", "push"]);
    expect(contentChannels({ text: "Hi", subject: "Hello" }).has("email")).toBe(true);
  });
});

describe("planDeliveries", () => {
  const all = new Set<Channel>(["whatsapp", "sms", "email"]);
  const base: PlanInput = {
    requested: "auto",
    phone: "9607111111",
    email: "someone@example.com",
    withContent: all,
    optedOut: NOT_OPTED_OUT,
    onWhatsapp: null,
  };

  it("auto: unknown WhatsApp status tries WhatsApp with SMS fallback, plus email", () => {
    expect(planDeliveries(base)).toEqual({
      deliveries: [
        { channel: "whatsapp", status: "pending" },
        { channel: "email", status: "pending" },
      ],
      smsFallback: true,
    });
  });

  it("auto: known non-WhatsApp number goes to SMS", () => {
    const plan = planDeliveries({ ...base, onWhatsapp: false, email: null });
    expect(plan).toEqual({ deliveries: [{ channel: "sms", status: "pending" }], smsFallback: false });
  });

  it("auto: no email subject means no email", () => {
    const plan = planDeliveries({ ...base, withContent: new Set<Channel>(["whatsapp", "sms"]) });
    expect(plan.deliveries.map((d) => d.channel)).toEqual(["whatsapp"]);
  });

  it("auto: respects opt-outs", () => {
    const plan = planDeliveries({ ...base, optedOut: { whatsapp: true, sms: true, email: true, push: true } });
    expect(plan.deliveries).toEqual([
      { channel: "sms", status: "skipped", reason: "opted_out" },
      { channel: "email", status: "skipped", reason: "opted_out" },
    ]);
    expect(plan.smsFallback).toBe(false);
  });

  it("auto: opted out of WhatsApp only falls back to SMS straight away", () => {
    const plan = planDeliveries({ ...base, onWhatsapp: true, optedOut: { ...NOT_OPTED_OUT, whatsapp: true } });
    expect(plan).toEqual({
      deliveries: [
        { channel: "sms", status: "pending" },
        { channel: "email", status: "pending" },
      ],
      smsFallback: false,
    });
  });

  it("auto: opted out of SMS only sends WhatsApp without the SMS fallback", () => {
    const plan = planDeliveries({ ...base, email: null, optedOut: { ...NOT_OPTED_OUT, sms: true } });
    expect(plan).toEqual({ deliveries: [{ channel: "whatsapp", status: "pending" }], smsFallback: false });
    const offWa = planDeliveries({ ...base, email: null, onWhatsapp: false, optedOut: { ...NOT_OPTED_OUT, sms: true } });
    expect(offWa.deliveries).toEqual([{ channel: "sms", status: "skipped", reason: "opted_out" }]);
  });

  it("auto: opted out of email only still sends on the phone", () => {
    const plan = planDeliveries({ ...base, onWhatsapp: false, optedOut: { ...NOT_OPTED_OUT, email: true } });
    expect(plan.deliveries).toEqual([
      { channel: "sms", status: "pending" },
      { channel: "email", status: "skipped", reason: "opted_out" },
    ]);
  });

  it("explicit: only the opted-out channel is skipped", () => {
    const plan = planDeliveries({ ...base, requested: ["whatsapp", "sms"], optedOut: { ...NOT_OPTED_OUT, whatsapp: true } });
    expect(plan.deliveries).toEqual([
      { channel: "whatsapp", status: "skipped", reason: "opted_out" },
      { channel: "sms", status: "pending" },
    ]);
  });

  it("explicit channels are honoured and explained when skipped", () => {
    const plan = planDeliveries({
      ...base,
      requested: ["sms", "email", "sms"],
      email: null,
    });
    expect(plan).toEqual({
      deliveries: [
        { channel: "sms", status: "pending" },
        { channel: "email", status: "skipped", reason: "no_address" },
      ],
      smsFallback: false,
    });
  });

  it("explicit email without a subject is skipped", () => {
    const plan = planDeliveries({ ...base, requested: ["email"], withContent: new Set<Channel>(["sms", "whatsapp"]) });
    expect(plan.deliveries[0]).toEqual({ channel: "email", status: "skipped", reason: "no_content" });
  });

  it("fallback fires unless WhatsApp was delivered or read", () => {
    expect(needsSmsFallback("sent")).toBe(true);
    expect(needsSmsFallback("failed")).toBe(true);
    expect(needsSmsFallback("delivered")).toBe(false);
    expect(needsSmsFallback("read")).toBe(false);
  });

  it("lookup cache expires", () => {
    const now = new Date("2026-01-31T00:00:00Z");
    expect(isLookupFresh(new Date("2026-01-02T00:00:00Z"), now, 30)).toBe(true);
    expect(isLookupFresh(new Date("2025-12-31T00:00:00Z"), now, 30)).toBe(false);
  });
});

describe("statuses", () => {
  it("only moves forward", () => {
    expect(nextDeliveryStatus("read", "delivered")).toBe("read");
    expect(nextDeliveryStatus("sent", "delivered")).toBe("delivered");
    expect(nextDeliveryStatus("sent", "failed")).toBe("failed");
    expect(nextDeliveryStatus("delivered", "failed")).toBe("delivered");
    expect(nextDeliveryStatus("failed", "delivered")).toBe("failed");
  });

  it("aggregates", () => {
    expect(aggregateMessageStatus(["pending"])).toBe("queued");
    expect(aggregateMessageStatus(["sent", "pending"])).toBe("sending");
    expect(aggregateMessageStatus(["delivered", "read"])).toBe("delivered");
    expect(aggregateMessageStatus(["delivered", "failed"])).toBe("partial");
    expect(aggregateMessageStatus(["failed", "skipped"])).toBe("failed");
    expect(aggregateMessageStatus(["skipped"])).toBe("failed");
  });

  it("does not leave an email-only message sending once the provider accepted it", () => {
    // Cloudflare Email accepts the send ("sent") and has no delivery receipt.
    expect(aggregateMessageStatus(["sent"])).toBe("sent");
    expect(aggregateMessageStatus(["sent", "skipped"])).toBe("sent");
    expect(aggregateMessageStatus(["sent", "delivered"])).toBe("sent");
    expect(aggregateMessageStatus(["sent", "failed"])).toBe("partial");
    // A later delivered or bounced event moves it on.
    expect(aggregateMessageStatus([nextDeliveryStatus("sent", "delivered")])).toBe("delivered");
    expect(aggregateMessageStatus([nextDeliveryStatus("sent", "failed")])).toBe("failed");
  });
});
