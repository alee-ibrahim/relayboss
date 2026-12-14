import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CloudflareEmailProvider,
  EvolutionProvider,
  MetaProvider,
  MsgOwlProvider,
  ProviderError,
  mapMsgOwlStatus,
  type MediaFile,
} from "../src/index";
import { mockFetch } from "./helpers";

const pdf: MediaFile = {
  filename: "report.pdf",
  contentType: "application/pdf",
  size: 3,
  data: new Uint8Array([1, 2, 3]),
};

describe("EvolutionProvider", () => {
  const make = (...replies: Parameters<typeof mockFetch>) => {
    const m = mockFetch(...replies);
    const p = new EvolutionProvider({ baseUrl: "http://evolution.test/", apiKey: "k", instance: "main", fetch: m.fetch });
    return { p, calls: m.calls };
  };

  it("sends text with the apikey header", async () => {
    const { p, calls } = make({ body: { key: { id: "ABC" }, status: "PENDING" } });
    const res = await p.send({ to: "12025550111", text: "hello" });
    expect(res).toEqual({ providerMessageId: "ABC", status: "sent" });
    expect(calls[0]).toMatchObject({
      url: "http://evolution.test/message/sendText/main",
      method: "POST",
      headers: { apikey: "k" },
      body: { number: "12025550111", text: "hello" },
    });
  });

  it("ignores a Meta template and sends the text", async () => {
    const { p, calls } = make({ body: { key: { id: "T2" } } });
    await p.send({ to: "12025550111", text: "hello", meta: { template: { name: "x", language: { code: "en" } } } });
    expect(calls[0]?.url).toBe("http://evolution.test/message/sendText/main");
    expect(calls[0]?.body).toEqual({ number: "12025550111", text: "hello" });
  });

  it("sends media as base64 before the text", async () => {
    const { p, calls } = make({ body: { key: { id: "M1" } } }, { body: { key: { id: "T1" } } });
    const res = await p.send({ to: "12025550111", text: "see attached", media: [pdf] });
    expect(res.providerMessageId).toBe("T1");
    expect(calls[0]?.url).toBe("http://evolution.test/message/sendMedia/main");
    expect(calls[0]?.body).toMatchObject({ mediatype: "document", fileName: "report.pdf", media: "AQID" });
  });

  it("checks numbers", async () => {
    const { p } = make({
      body: [
        { exists: true, jid: "12025550111@s.whatsapp.net", number: "12025550111" },
        { exists: false, number: "12025550122" },
      ],
    });
    expect(await p.checkNumbers(["12025550111", "12025550122", "12025550133"])).toEqual({
      "12025550111": true,
      "12025550122": false,
      "12025550133": null,
    });
  });

  it("reports connection state", async () => {
    const { p } = make({ body: { instance: { instanceName: "main", state: "open" } } });
    expect(await p.connection()).toMatchObject({ connected: true, state: "open" });
    const { p: down } = make(new Error("ECONNREFUSED"));
    expect(await down.connection()).toMatchObject({ connected: false, state: "unreachable" });
  });

  it("checks the state of another instance", async () => {
    const { p, calls } = make({ body: { instance: { instanceName: "hr", state: "close" } } });
    expect(await p.connection("hr")).toMatchObject({ connected: false, state: "close", detail: { instance: "hr" } });
    expect(calls[0]?.url).toBe("http://evolution.test/instance/connectionState/hr");
  });

  it("parses CONNECTION_UPDATE webhooks", () => {
    const { p } = make();
    expect(p.parseConnectionUpdate({ event: "connection.update", instance: "main", data: { instance: "main", state: "open", statusReason: 200 } })).toEqual({
      instance: "main",
      state: "open",
      statusReason: 200,
    });
    expect(p.parseConnectionUpdate({ event: "CONNECTION_UPDATE", instance: "hr", data: { state: "close", statusReason: 401 } })).toEqual({
      instance: "hr",
      state: "close",
      statusReason: 401,
      reason: "logged_out",
    });
    expect(p.parseConnectionUpdate({ event: "connection.update", instance: "main", data: { state: "close", statusReason: "428" } })).toMatchObject({
      reason: "connection_closed",
      statusReason: 428,
    });
    expect(p.parseConnectionUpdate({ event: "connection.update", instance: "main", data: { state: "refused" } })).toEqual({
      instance: "main",
      state: "close",
      reason: "qr_refused",
    });
    expect(p.parseConnectionUpdate({ event: "connection.update", instance: "main", data: { state: "connecting" } })).toEqual({
      instance: "main",
      state: "connecting",
    });
    expect(p.parseConnectionUpdate({ event: "connection.update", instance: "main", data: { state: "weird" } })).toBeNull();
    expect(p.parseConnectionUpdate({ event: "messages.update", instance: "main", data: { state: "open" } })).toBeNull();
    expect(p.parseConnectionUpdate(null)).toBeNull();
  });

  it("parses MESSAGES_UPDATE webhooks", () => {
    const { p } = make();
    expect(
      p.parseWebhook({
        event: "messages.update",
        data: { keyId: "ABC", remoteJid: "12025550111@s.whatsapp.net", fromMe: true, status: "DELIVERY_ACK" },
      }),
    ).toEqual([{ providerMessageId: "ABC", status: "delivered", recipient: "12025550111", raw: { status: "DELIVERY_ACK" } }]);
    expect(p.parseWebhook({ event: "MESSAGES_UPDATE", data: [{ keyId: "X", status: "READ" }] })[0]?.status).toBe("read");
    expect(p.parseWebhook({ event: "messages.upsert", data: {} })).toEqual([]);
  });

  it("turns 5xx into retryable errors", async () => {
    const { p } = make({ status: 503, body: { message: "busy" } });
    const err = await p.send({ to: "1", text: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).retryable).toBe(true);
  });
});

describe("MetaProvider", () => {
  const make = (...replies: Parameters<typeof mockFetch>) => {
    const m = mockFetch(...replies);
    const p = new MetaProvider({
      accessToken: "tok",
      phoneNumberId: "123",
      apiVersion: "v25.0",
      appSecret: "shh",
      graphUrl: "https://graph.test",
      fetch: m.fetch,
    });
    return { p, calls: m.calls };
  };

  it("relays the app's template to the Cloud API unchanged", async () => {
    const { p, calls } = make({ body: { messages: [{ id: "wamid.1" }] } });
    const template = {
      name: "ticket_updated",
      language: { code: "en", policy: "deterministic" },
      components: [
        { type: "header", parameters: [{ type: "image", image: { link: "https://example.com/a.png" } }] },
        { type: "body", parameters: [{ type: "text", text: "Alex" }, { type: "text", text: "#1042" }] },
        { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: "v-42" }] },
      ],
    };
    const res = await p.send({ to: "12025550111", text: "not sent", meta: { template } });
    expect(res.providerMessageId).toBe("wamid.1");
    expect(calls[0]?.url).toBe("https://graph.test/v25.0/123/messages");
    expect(calls[0]?.headers.authorization).toBe("Bearer tok");
    expect(calls[0]?.body).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "12025550111",
      type: "template",
      template,
    });
  });

  it("sends plain text when the app gives no template", async () => {
    const { p, calls } = make({ body: { messages: [{ id: "wamid.2" }] } });
    await p.send({ to: "12025550111", text: "Alex replied to #1042.", meta: {} });
    expect(calls[0]?.body).toMatchObject({ type: "text", text: { body: "Alex replied to #1042.", preview_url: false } });
  });

  it("maps re-engagement and template rejections to non-retryable errors", async () => {
    const reject = async (code: number) => {
      const { p } = make({ status: 400, body: { error: { message: `(#${code}) Rejected`, code, error_data: { details: "details" } } } });
      return (await p.send({ to: "12025550111", text: "x" }).catch((e: unknown) => e)) as ProviderError;
    };
    const outside = await reject(131047);
    expect(outside.error).toMatchObject({ code: "whatsapp_template_required", retryable: false, provider_code: 131047 });
    for (const code of [132000, 132001, 132012, 132999]) {
      const err = await reject(code);
      expect(err.error).toMatchObject({ code: "whatsapp_template_invalid", retryable: false, provider_code: code });
    }
  });

  it("uploads media then sends it by id", async () => {
    const { p, calls } = make({ body: { id: "media1" } }, { body: { messages: [{ id: "wamid.m" }] } }, { body: { messages: [{ id: "wamid.t" }] } });
    const res = await p.send({ to: "12025550111", text: "hi", media: [pdf] });
    expect(res.providerMessageId).toBe("wamid.t");
    expect(calls[0]?.url).toBe("https://graph.test/v25.0/123/media");
    expect(calls[1]?.body).toMatchObject({ type: "document", document: { id: "media1", filename: "report.pdf" } });
    expect(calls[2]?.body).toMatchObject({ type: "text", text: { body: "hi" } });
  });

  it("surfaces Graph errors with their code", async () => {
    const { p } = make({ status: 400, body: { error: { message: "Invalid parameter", code: 100 } } });
    const err = (await p.send({ to: "1", text: "x" }).catch((e: unknown) => e)) as ProviderError;
    expect(err.code).toBe(100);
    expect(err.retryable).toBe(false);
  });

  it("cannot look numbers up", async () => {
    const { p } = make();
    expect(await p.checkNumbers(["12025550111"])).toEqual({ "12025550111": null });
  });

  it("verifies webhook signatures", () => {
    const { p } = make();
    const raw = JSON.stringify({ hello: "world" });
    const sig = `sha256=${createHmac("sha256", "shh").update(raw).digest("hex")}`;
    expect(p.verifySignature(raw, sig)).toBe(true);
    expect(p.verifySignature(`${raw} `, sig)).toBe(false);
    expect(p.verifySignature(raw, undefined)).toBe(false);
  });

  it("parses status webhooks", () => {
    const { p } = make();
    const updates = p.parseWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              field: "messages",
              value: {
                statuses: [
                  { id: "wamid.1", status: "delivered", timestamp: "1700000000", recipient_id: "12025550111" },
                  { id: "wamid.2", status: "failed", errors: [{ code: 131026, title: "Message undeliverable" }] },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(updates[0]).toMatchObject({ providerMessageId: "wamid.1", status: "delivered", recipient: "12025550111" });
    expect(updates[0]?.at?.toISOString()).toBe("2023-11-14T22:13:20.000Z");
    expect(updates[1]).toMatchObject({
      status: "failed",
      error: { code: "recipient_not_on_whatsapp", retryable: false, provider_code: 131026, provider_message: "Message undeliverable" },
    });
  });
});

describe("MsgOwlProvider", () => {
  const make = (...replies: Parameters<typeof mockFetch>) => {
    const m = mockFetch(...replies);
    const p = new MsgOwlProvider({ accessKey: "key", senderId: "Example", baseUrl: "https://msgowl.test", fetch: m.fetch });
    return { p, calls: m.calls };
  };

  it("sends with the AccessKey header", async () => {
    const { p, calls } = make({ status: 201, body: { message: "Message has been sent successfully.", id: 8848 } });
    expect(await p.send({ to: "12025550111", body: "hello" })).toEqual({ providerMessageId: "8848", status: "sent" });
    expect(calls[0]).toMatchObject({
      url: "https://msgowl.test/messages",
      method: "POST",
      headers: { authorization: "AccessKey key" },
      body: { recipients: "12025550111", sender_id: "Example", body: "hello" },
    });
  });

  it("reports 429 with Retry-After as retryable", async () => {
    const { p } = make({
      status: 429,
      headers: { "retry-after": "26" },
      body: { message: "Too many requests. Please try again later", retry_after: 26 },
    });
    const err = (await p.send({ to: "1", body: "x" }).catch((e: unknown) => e)) as ProviderError;
    expect(err.retryable).toBe(true);
    expect(err.retryAfterSeconds).toBe(26);
  });

  it("polls status", async () => {
    const { p, calls } = make({
      body: {
        id: 8848,
        status: 4,
        recipients: [{ phone_number: "12025550111", delivery_status: 1, sms_status: 1, delivered_on: "2026-01-12T15:07:33.454+05:00" }],
      },
    });
    const s = await p.getStatus("8848");
    expect(calls[0]?.url).toBe("https://msgowl.test/messages/8848");
    expect(s).toMatchObject({ providerMessageId: "8848", status: "delivered", recipient: "12025550111" });
  });

  it("maps statuses", () => {
    expect(mapMsgOwlStatus(1, 1)).toBe("delivered");
    expect(mapMsgOwlStatus(7)).toBe("delivered");
    expect(mapMsgOwlStatus(3)).toBe("sent");
    expect(mapMsgOwlStatus(5)).toBe("sent");
    expect(mapMsgOwlStatus(6)).toBe("failed");
    expect(mapMsgOwlStatus(8)).toBe("failed");
    expect(mapMsgOwlStatus(1, 6)).toBe("failed");
  });
});

describe("CloudflareEmailProvider", () => {
  const make = (...replies: Parameters<typeof mockFetch>) => {
    const m = mockFetch(...replies);
    const p = new CloudflareEmailProvider({ accountId: "acc", apiToken: "cf", fetch: m.fetch });
    return { p, calls: m.calls };
  };
  const ok = (extra: Record<string, unknown>) => ({
    body: { success: true, errors: [], messages: [], result: { message_id: "<m1@example.com>", delivered: [], permanent_bounces: [], queued: [], suppressed_recipients: [], ...extra } },
  });

  it("posts to the Email Sending endpoint with attachments", async () => {
    const { p, calls } = make(ok({ delivered: ["someone@example.com"] }));
    const res = await p.send({
      to: "someone@example.com",
      from: "noreply@example.com",
      subject: "Hi",
      text: "hello",
      html: "<p>hello</p>",
      attachments: [pdf],
    });
    expect(res).toEqual({ providerMessageId: "<m1@example.com>", status: "delivered" });
    expect(calls[0]?.url).toBe("https://api.cloudflare.com/client/v4/accounts/acc/email/sending/send");
    expect(calls[0]?.headers.authorization).toBe("Bearer cf");
    expect(calls[0]?.body).toMatchObject({
      to: "someone@example.com",
      attachments: [{ content: "AQID", filename: "report.pdf", type: "application/pdf", disposition: "attachment" }],
    });
  });

  it("maps queued and bounced recipients", async () => {
    const { p } = make(ok({ queued: ["a@example.com"] }), ok({ permanent_bounces: ["a@example.com"] }));
    const msg = { to: "a@example.com", from: "n@example.com", subject: "s", text: "t" };
    expect((await p.send(msg)).status).toBe("sent");
    expect(await p.send(msg)).toMatchObject({ status: "failed", error: { code: "recipient_bounced", retryable: false } });
  });

  it("rejects messages over 25 MiB without calling the API", async () => {
    const { p, calls } = make();
    const big: MediaFile = { ...pdf, size: 20 * 1024 * 1024 };
    const err = await p
      .send({ to: "a@example.com", from: "n@example.com", subject: "s", text: "t", attachments: [big] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(calls).toHaveLength(0);
  });

  it("surfaces API error codes", async () => {
    const { p } = make({
      status: 403,
      body: { success: false, errors: [{ code: 10204, message: "email.sending.error.email.sender_not_configured" }], result: null },
    });
    const err = (await p
      .send({ to: "a@example.com", from: "n@example.com", subject: "s", text: "t" })
      .catch((e: unknown) => e)) as ProviderError;
    expect(err.code).toBe(10204);
    expect(err.message).toContain("sender_not_configured");
    expect(err.error).toMatchObject({ code: "sender_not_approved", retryable: false, provider_code: 10204 });
  });
});

describe("per-message senders", () => {
  it("Evolution sends through another instance", async () => {
    const m = mockFetch({ body: { key: { id: "X" } } });
    const p = new EvolutionProvider({ baseUrl: "http://evolution.test", apiKey: "k", instance: "main", fetch: m.fetch });
    await p.send({ to: "12025550111", text: "hi", from: "hr" });
    expect(m.calls[0]?.url).toBe("http://evolution.test/message/sendText/hr");
  });

  it("Meta sends from another phone number id", async () => {
    const m = mockFetch({ body: { messages: [{ id: "wamid.2" }] } });
    const p = new MetaProvider({ accessToken: "t", phoneNumberId: "123", apiVersion: "v25.0", graphUrl: "https://graph.test", fetch: m.fetch });
    await p.send({ to: "12025550111", text: "hi", from: "456" });
    expect(m.calls[0]?.url).toBe("https://graph.test/v25.0/456/messages");
  });

  it("MsgOwl uses the given sender id and lists sender ids", async () => {
    const m = mockFetch(
      { status: 201, body: { id: 1 } },
      { body: [{ id: 1, name: "Example", status: "approved" }, { id: 2, name: "Other", status: "pending verification" }] },
    );
    const p = new MsgOwlProvider({ accessKey: "key", senderId: "Example", baseUrl: "https://msgowl.test", fetch: m.fetch });
    await p.send({ to: "12025550111", body: "x", senderId: "Other" });
    expect(m.calls[0]?.body).toMatchObject({ sender_id: "Other" });
    expect(await p.listSenderIds()).toEqual([
      { name: "Example", status: "approved" },
      { name: "Other", status: "pending verification" },
    ]);
    expect(m.calls[1]).toMatchObject({ url: "https://msgowl.test/sms_headers", method: "GET", headers: { authorization: "AccessKey key" } });
  });

  it("Cloudflare sends a named from address", async () => {
    const m = mockFetch({ body: { success: true, result: { message_id: "<m@example.com>", queued: ["a@example.com"] } } });
    const p = new CloudflareEmailProvider({ accountId: "acc", apiToken: "cf", fetch: m.fetch });
    await p.send({ to: "a@example.com", from: "hr@example.com", fromName: "HR", replyTo: "help@example.com", subject: "s", text: "t" });
    expect(m.calls[0]?.body).toMatchObject({ from: { address: "hr@example.com", name: "HR" }, reply_to: "help@example.com" });
  });
});

describe("provider cost reporting", () => {
  it("reads Meta pricing from status webhooks", () => {
    const p = new MetaProvider({ accessToken: "t", phoneNumberId: "1", apiVersion: "v25.0", appSecret: "shh" });
    const status = (id: string, pricing: Record<string, unknown>) => ({ id, status: "sent", pricing });
    const updates = p.parseWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [
                  status("wamid.1", { billable: true, pricing_model: "PMP", type: "regular", category: "utility" }),
                  status("wamid.2", { billable: false, pricing_model: "PMP", type: "free_customer_service", category: "service" }),
                  status("wamid.3", { billable: true, pricing_model: "PMP", type: "free_entry_point", category: "marketing" }),
                  { id: "wamid.4", status: "read" },
                  { id: "wamid.5", status: "failed", errors: [{ code: 131026 }] },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(updates[0]?.cost).toEqual({ billable: true, units: 1, category: "utility", pricing_model: "PMP", type: "regular" });
    expect(updates[1]?.cost).toMatchObject({ billable: false, units: 0, category: "service" });
    expect(updates[2]?.cost).toMatchObject({ billable: false, units: 0 });
    expect(updates[3]?.cost).toBeUndefined();
    expect(updates[4]?.cost).toEqual({ billable: false, units: 0 });
    expect(updates[0]?.raw).toMatchObject({ pricing: { category: "utility" } });
  });

  it("uses MsgOwl cost and part fields when the message record has them", async () => {
    const m = mockFetch(
      { body: { id: 1, recipients: [{ delivery_status: 1, sms_status: 1 }] } },
      { body: { id: 2, recipients: [{ delivery_status: 1, cost: "0.4", parts: 2 }] } },
      { body: { id: 3, credits: 3, recipients: [{ delivery_status: 3 }] } },
    );
    const p = new MsgOwlProvider({ accessKey: "key", senderId: "Example", baseUrl: "https://msgowl.test", fetch: m.fetch });
    expect((await p.getStatus("1")).cost).toBeUndefined();
    expect((await p.getStatus("2")).cost).toEqual({ amount: 0.4, units: 2 });
    expect((await p.getStatus("3")).cost).toEqual({ amount: 3 });
  });
});
