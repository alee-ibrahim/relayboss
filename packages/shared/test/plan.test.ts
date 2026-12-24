import { describe, expect, it } from "vitest";
import { explainPlan, NOT_OPTED_OUT, overallStatus, planDeliveries, publicStatus, skipReasonText, type Channel, type PlanInput } from "../src/index";

const all = new Set<Channel>(["whatsapp", "sms", "email"]);
const base: PlanInput = {
  requested: "auto",
  phone: "12025550111",
  email: "someone@example.com",
  withContent: all,
  optedOut: NOT_OPTED_OUT,
  onWhatsapp: null,
};
const checkedAt = new Date("2026-12-05T08:00:00Z");
const explain = (input: PlanInput, lookup: Date | null = null) =>
  explainPlan(input, planDeliveries(input), { fallbackMinutes: 10, lookupCheckedAt: lookup });

describe("explainPlan", () => {
  it("auto: on WhatsApp, SMS as fallback, email given", () => {
    expect(explain({ ...base, onWhatsapp: true }, checkedAt)).toEqual([
      {
        channel: "whatsapp",
        decision: "send",
        reason_code: "on_whatsapp",
        reason: "The number is on WhatsApp (checked 2026-12-05).",
        checked_at: "2026-12-05T08:00:00.000Z",
      },
      {
        channel: "sms",
        decision: "fallback",
        reason_code: "sms_fallback",
        reason: "Sent only if WhatsApp fails, or is not delivered within 10 minutes of being sent.",
        fallback_after_minutes: 10,
      },
      { channel: "email", decision: "send", reason_code: "email_given", reason: "An email address was given." },
    ]);
  });

  it("auto: unchecked number", () => {
    expect(explain(base)[0]).toMatchObject({ decision: "send", reason_code: "whatsapp_unchecked" });
  });

  it("auto: not on WhatsApp goes straight to SMS", () => {
    const plan = explain({ ...base, onWhatsapp: false, email: null }, checkedAt);
    expect(plan.map((e) => [e.channel, e.decision, e.reason_code])).toEqual([
      ["whatsapp", "skip", "not_on_whatsapp"],
      ["sms", "send", "sms_instead_of_whatsapp"],
      ["email", "skip", "no_address"],
    ]);
    expect(plan[0]?.reason).toBe("The number is not on WhatsApp (checked 2026-12-05).");
    expect(plan[1]?.reason).toBe("Sent by SMS because WhatsApp cannot be used: the number is not on WhatsApp (checked 2026-12-05).");
    expect(plan[2]?.reason).toBe("No email address given.");
  });

  it("auto: opt-outs, no subject, key limits and missing providers", () => {
    expect(explain({ ...base, optedOut: { whatsapp: true, sms: true, email: true, push: true } }).map((e) => e.reason)).toEqual([
      "The recipient opted out of WhatsApp.",
      "The recipient opted out of SMS.",
      "The recipient opted out of email.",
    ]);
    expect(explain({ ...base, optedOut: { ...NOT_OPTED_OUT, whatsapp: true } }).map((e) => [e.decision, e.reason])).toEqual([
      ["skip", "The recipient opted out of WhatsApp."],
      ["send", "Sent by SMS because WhatsApp cannot be used: the recipient opted out of WhatsApp."],
      ["send", "An email address was given."],
    ]);
    const noSubject = explain({ ...base, withContent: new Set<Channel>(["whatsapp", "sms"]) });
    expect(noSubject[2]).toMatchObject({ decision: "skip", reason_code: "no_content", reason: "Email needs content.subject." });
    const keyLimited = explain({ ...base, allowed: new Set<Channel>(["sms", "email"]) });
    expect(keyLimited.map((e) => [e.decision, e.reason_code])).toEqual([
      ["skip", "channel_not_allowed"],
      ["send", "sms_instead_of_whatsapp"],
      ["send", "email_given"],
    ]);
    const noWaProvider = explain({ ...base, available: new Set<Channel>(["sms", "email"]) });
    expect(noWaProvider[0]).toMatchObject({ reason: "No WhatsApp provider is configured on this RelayBoss." });
    expect(noWaProvider[1]?.decision).toBe("send");
  });

  it("auto: a disconnected WhatsApp instance goes straight to SMS", () => {
    const downSince = new Date("2026-12-08T09:15:00Z");
    const input: PlanInput = { ...base, onWhatsapp: true, email: null, whatsappDownSince: downSince };
    expect(planDeliveries(input)).toEqual({ deliveries: [{ channel: "sms", status: "pending" }], smsFallback: false });
    const plan = explain(input, checkedAt);
    expect(plan[0]).toEqual({
      channel: "whatsapp",
      decision: "skip",
      reason_code: "whatsapp_disconnected",
      reason: "WhatsApp skipped: the instance has been disconnected since 2026-12-08 09:15 UTC.",
      disconnected_since: "2026-12-08T09:15:00.000Z",
    });
    expect(plan[1]).toMatchObject({
      decision: "send",
      reason_code: "sms_instead_of_whatsapp",
      reason: "Sent by SMS because the WhatsApp instance has been disconnected since 2026-12-08 09:15 UTC.",
      disconnected_since: "2026-12-08T09:15:00.000Z",
    });
  });

  it("auto: a disconnected instance still queues WhatsApp when SMS cannot be used", () => {
    const input: PlanInput = { ...base, whatsappDownSince: new Date("2026-12-08T09:15:00Z"), available: new Set<Channel>(["whatsapp", "email"]) };
    expect(planDeliveries(input).deliveries[0]).toEqual({ channel: "whatsapp", status: "pending" });
    expect(planDeliveries({ ...input, requested: ["whatsapp"] }).deliveries).toEqual([{ channel: "whatsapp", status: "pending" }]);
  });

  it("explicit channels", () => {
    const plan = explain({ ...base, requested: ["sms", "email"], email: null });
    expect(plan).toEqual([
      { channel: "sms", decision: "send", reason_code: "requested", reason: 'SMS was requested in "channels".' },
      { channel: "email", decision: "skip", reason_code: "no_address", reason: "No email address given." },
    ]);
  });

  it("relays WhatsApp whatever the provider: no pre-emptive skip, SMS only as the fallback", () => {
    const plan = explain({ ...base, onWhatsapp: true, email: null }, checkedAt);
    expect(plan.map((e) => [e.channel, e.decision, e.reason_code])).toEqual([
      ["whatsapp", "send", "on_whatsapp"],
      ["sms", "fallback", "sms_fallback"],
      ["email", "skip", "no_address"],
    ]);
    // Older messages may still carry the retired skip reason; it keeps its text.
    expect(skipReasonText("whatsapp", "meta_template_required")).toMatch(/Meta requires an approved template/);
  });

  it("explicit channel without a provider is skipped", () => {
    const input: PlanInput = { ...base, requested: ["whatsapp"], available: new Set<Channel>(["sms"]) };
    expect(planDeliveries(input).deliveries).toEqual([{ channel: "whatsapp", status: "skipped", reason: "provider_not_configured" }]);
  });
});

describe("public status model", () => {
  it("splits pending into queued and sending", () => {
    expect(publicStatus("pending", 0)).toBe("queued");
    expect(publicStatus("pending", 2)).toBe("sending");
    expect(publicStatus("delivered", 1)).toBe("delivered");
  });

  it("rolls channels up to the furthest progress", () => {
    expect(overallStatus(["sent", "fallback_scheduled", "skipped"])).toBe("sent");
    expect(overallStatus(["read", "failed"])).toBe("read");
    expect(overallStatus(["delivered", "sending"])).toBe("delivered");
    expect(overallStatus(["queued", "fallback_scheduled"])).toBe("queued");
    expect(overallStatus(["failed", "failed", "skipped"])).toBe("failed");
    expect(overallStatus(["skipped", "skipped"])).toBe("skipped");
    expect(overallStatus(["cancelled"])).toBe("cancelled");
  });
});

describe("push", () => {
  const person = { ...base, withContent: new Set<Channel>(["whatsapp", "sms", "email", "push"]), user: "3f1c2b9e-0000-4000-8000-0000000000c1" };

  it("auto: a person with devices gets push alongside the other channels", () => {
    const plan = planDeliveries({ ...person, pushDevices: 2 });
    expect(plan.deliveries.map((d) => [d.channel, d.status])).toEqual([
      ["whatsapp", "pending"],
      ["email", "pending"],
      ["push", "pending"],
    ]);
    expect(explain({ ...person, pushDevices: 2 }).at(-1)).toEqual({
      channel: "push",
      decision: "send",
      reason_code: "push_devices",
      reason: "The person has 2 registered push devices.",
      devices: 2,
    });
  });

  it("auto: no devices skips push; no user leaves push out of the plan", () => {
    expect(planDeliveries({ ...person, pushDevices: 0 }).deliveries.at(-1)).toEqual({ channel: "push", status: "skipped", reason: "no_push_device" });
    expect(explain({ ...person, pushDevices: 0 }).at(-1)?.reason).toBe("The person has no registered push device.");
    expect(planDeliveries({ ...base, pushDevices: 3 }).deliveries.some((d) => d.channel === "push")).toBe(false);
    expect(explain(base)).toHaveLength(3);
  });

  it("explicit, key limits and provider", () => {
    expect(planDeliveries({ ...person, requested: ["push"], pushDevices: 1 }).deliveries).toEqual([{ channel: "push", status: "pending" }]);
    expect(planDeliveries({ ...person, requested: ["push"], pushDevices: 1, allowed: new Set<Channel>(["sms"]) }).deliveries[0]?.reason).toBe(
      "channel_not_allowed",
    );
    expect(
      planDeliveries({ ...person, requested: ["push"], pushDevices: 1, available: new Set<Channel>(["sms"]) }).deliveries[0]?.reason,
    ).toBe("provider_not_configured");
  });

  it("auto with requirePhone: no phone records WhatsApp as skipped (no_address, or no_contact for an unknown person)", () => {
    const noPhone = { ...person, phone: null, email: null, pushDevices: 0, requirePhone: true };
    expect(planDeliveries(noPhone).deliveries).toEqual([
      { channel: "whatsapp", status: "skipped", reason: "no_address" },
      { channel: "push", status: "skipped", reason: "no_push_device" },
    ]);
    expect(planDeliveries({ ...noPhone, noContact: true }).deliveries).toEqual([
      { channel: "whatsapp", status: "skipped", reason: "no_contact" },
      { channel: "push", status: "skipped", reason: "no_push_device" },
    ]);
    expect(explain({ ...noPhone, noContact: true })[0]).toEqual({
      channel: "whatsapp",
      decision: "skip",
      reason_code: "no_contact",
      reason: "No contact has this person's Entra object id, so there is no phone number or email address.",
    });
    // Without requirePhone a missing phone leaves WhatsApp out of the deliveries, as before.
    expect(planDeliveries({ ...noPhone, requirePhone: false }).deliveries.map((d) => d.channel)).toEqual(["push"]);
    // A phone is used as usual.
    expect(planDeliveries({ ...person, email: null, pushDevices: 1, requirePhone: true }).deliveries.map((d) => [d.channel, d.status])).toEqual([
      ["whatsapp", "pending"],
      ["push", "pending"],
    ]);
  });
});
