import { describe, expect, it } from "vitest";
import {
  classifyMetaError,
  CloudflareEmailProvider,
  DELIVERY_ERROR_CODES,
  DELIVERY_ERRORS,
  describeCloudflareError,
  describeEvolutionError,
  describeMetaError,
  describeMsgOwlError,
  EvolutionProvider,
  MetaProvider,
  MsgOwlProvider,
  msgOwlStatusError,
  ProviderError,
  type DeliveryErrorCode,
} from "../src/index";
import { mockFetch } from "./helpers";

const sendFailure = async (send: () => Promise<unknown>) => {
  const err = await send().catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ProviderError);
  return err as ProviderError;
};

describe("delivery error catalogue", () => {
  it("documents every code", () => {
    for (const code of DELIVERY_ERROR_CODES) expect(DELIVERY_ERRORS[code].reason.length).toBeGreaterThan(10);
  });
});

describe("MsgOwl error mapping", () => {
  // MsgOwl answers every refusal with `{ "message": "..." }` and mostly HTTP 422.
  const cases: Array<[number, unknown, DeliveryErrorCode, boolean]> = [
    [401, { message: "Request not allowed (incorrect access_key)" }, "provider_auth_failed", false],
    [403, { message: "Forbidden" }, "provider_auth_failed", false],
    [429, { message: "Too many requests. Please try again later", retry_after: 26 }, "provider_rate_limited", true],
    [422, { message: "Insufficient balance" }, "provider_balance_low", false],
    [422, { message: "You do not have enough credit to send this message" }, "provider_balance_low", false],
    [422, { message: "Sender ID is not approved" }, "sender_not_approved", false],
    [422, { message: "Invalid sms header" }, "sender_not_approved", false],
    [422, { message: "Sender ID not allowed" }, "sender_not_approved", false],
    [422, { message: "Recipients exceeds allowed limit of 25000", bulk_limit: 25000 }, "provider_bad_request", false],
    [422, { message: "Invalid recipient number" }, "recipient_invalid", false],
    [422, { message: "Body can't be blank" }, "content_rejected", false],
    [422, { message: "Something odd" }, "provider_bad_request", false],
    [404, { message: "Not found" }, "provider_bad_request", false],
    [408, "Request Timeout", "provider_unavailable", true],
    [500, "<html>Internal Server Error</html>", "provider_unavailable", true],
    [502, null, "provider_unavailable", true],
  ];

  it.each(cases)("HTTP %i %j -> %s", async (status, body, code, retryable) => {
    const m = mockFetch({ status, body: body ?? undefined });
    const p = new MsgOwlProvider({ accessKey: "k", senderId: "Example", baseUrl: "https://msgowl.test", fetch: m.fetch });
    const err = await sendFailure(() => p.send({ to: "12025550111", body: "x" }));
    expect(err.error).toMatchObject({ code, retryable });
    expect(err.error.reason.length).toBeGreaterThan(10);
    expect(describeMsgOwlError(body, status).kind).toBe(code);
  });

  it("treats a 2xx without an id as an error", async () => {
    const m = mockFetch({ status: 200, body: { message: "Insufficient balance" } });
    const p = new MsgOwlProvider({ accessKey: "k", senderId: "Example", baseUrl: "https://msgowl.test", fetch: m.fetch });
    const err = await sendFailure(() => p.send({ to: "12025550111", body: "x" }));
    expect(err.error).toMatchObject({ code: "provider_balance_low", retryable: false });
    // Malformed 2xx: not an outage, and never retryable (a retry could send the SMS twice).
    for (const reply of [{ status: 204 }, { status: 200, body: {} }, { status: 200, body: { id: "" } }]) {
      const empty = new MsgOwlProvider({ accessKey: "k", senderId: "Example", baseUrl: "https://msgowl.test", fetch: mockFetch(reply).fetch });
      expect((await sendFailure(() => empty.send({ to: "1", body: "x" }))).error).toMatchObject({
        code: "unknown_provider_error",
        retryable: false,
      });
    }
  });

  it("other providers treat a 2xx without an id as a non-retryable error", async () => {
    const meta = new MetaProvider({ accessToken: "t", phoneNumberId: "1", apiVersion: "v25.0", graphUrl: "https://graph.test", fetch: mockFetch({ body: { messages: [] } }).fetch });
    expect((await sendFailure(() => meta.send({ to: "12025550111", text: "x" }))).error).toMatchObject({ code: "unknown_provider_error", retryable: false });
    const evo = new EvolutionProvider({ baseUrl: "http://evolution.test", apiKey: "k", instance: "main", fetch: mockFetch({ body: { key: {} } }).fetch });
    expect((await sendFailure(() => evo.send({ to: "12025550111", text: "x" }))).error).toMatchObject({ code: "unknown_provider_error", retryable: false });
  });

  it("network errors are retryable", async () => {
    const p = new MsgOwlProvider({ accessKey: "k", senderId: "E", baseUrl: "https://msgowl.test", fetch: mockFetch(new Error("ECONNRESET")).fetch });
    expect((await sendFailure(() => p.send({ to: "1", body: "x" }))).error).toMatchObject({ code: "provider_unavailable", retryable: true });
  });

  it("maps polled failures", async () => {
    expect(msgOwlStatusError(6, 6).code).toBe("recipient_invalid");
    expect(msgOwlStatusError(1, 6).code).toBe("recipient_invalid");
    expect(msgOwlStatusError(8).code).toBe("content_rejected");
    expect(msgOwlStatusError(6, 5)).toMatchObject({ code: "delivery_failed", provider_code: "delivery_status=6 sms_status=5" });
    const m = mockFetch({ body: { id: 9, status: 4, recipients: [{ phone_number: "12025550111", delivery_status: 6, sms_status: 6 }] } });
    const p = new MsgOwlProvider({ accessKey: "k", senderId: "E", baseUrl: "https://msgowl.test", fetch: m.fetch });
    expect(await p.getStatus("9")).toMatchObject({
      status: "failed",
      error: { code: "recipient_invalid", retryable: false },
      raw: { status: 4, delivery_status: 6, sms_status: 6 },
    });
  });

  it("reads the balance", async () => {
    const m = mockFetch({ body: { balance: "130.6347" } });
    const p = new MsgOwlProvider({ accessKey: "k", senderId: "E", baseUrl: "https://msgowl.test", fetch: m.fetch });
    expect(await p.getBalance()).toBe(130.6347);
    expect(m.calls[0]?.url).toBe("https://msgowl.test/balance");
  });
});

describe("Meta error mapping", () => {
  const cases: Array<[number, number, DeliveryErrorCode, boolean]> = [
    [401, 190, "provider_auth_failed", false],
    [403, 10, "provider_auth_failed", false],
    [403, 200, "provider_auth_failed", false],
    [400, 131026, "recipient_not_on_whatsapp", false],
    [400, 131047, "whatsapp_template_required", false],
    [400, 131049, "recipient_unreachable", false],
    [400, 131050, "recipient_opted_out", false],
    [429, 130429, "provider_rate_limited", true],
    [400, 131056, "provider_rate_limited", true],
    [400, 368, "provider_account_restricted", false],
    [400, 131042, "provider_balance_low", false],
    [400, 132001, "whatsapp_template_invalid", false],
    [400, 132000, "whatsapp_template_invalid", false],
    [400, 132015, "whatsapp_template_invalid", false],
    [400, 131053, "attachment_rejected", false],
    [400, 100, "provider_bad_request", false],
    [500, 131000, "provider_unavailable", true],
    [503, 131016, "provider_unavailable", true],
    [400, 131045, "provider_not_configured", false],
    [400, 999999, "provider_bad_request", false],
  ];

  it.each(cases)("HTTP %i code %i -> %s", async (status, code, kind, retryable) => {
    const m = mockFetch({
      status,
      body: { error: { message: `(#${code}) Something`, type: "OAuthException", code, error_data: { details: "Details here" }, fbtrace_id: "x" } },
    });
    const p = new MetaProvider({ accessToken: "t", phoneNumberId: "1", apiVersion: "v25.0", graphUrl: "https://graph.test", fetch: m.fetch });
    const err = await sendFailure(() => p.send({ to: "12025550111", text: "x" }));
    expect(err.error).toMatchObject({ code: kind, retryable, provider_code: code });
    expect(err.message).toContain("Details here");
    expect(describeMetaError({ error: { code } }, status).kind).toBe(kind);
  });

  it("classifies webhook failures without an HTTP status", () => {
    expect(classifyMetaError(131026).kind).toBe("recipient_not_on_whatsapp");
    expect(classifyMetaError(undefined).kind).toBe("delivery_failed");
    expect(classifyMetaError(424242).kind).toBe("unknown_provider_error");
    // 131047 usually arrives as a failed status after Meta accepted the send.
    expect(classifyMetaError(131047).kind).toBe("whatsapp_template_required");
    expect(classifyMetaError(132016).kind).toBe("whatsapp_template_invalid");
  });
});

describe("Evolution error mapping", () => {
  const cases: Array<[number, unknown, DeliveryErrorCode, boolean]> = [
    [
      400,
      { status: 400, error: "Bad Request", response: { message: [{ exists: false, jid: "12025550111@s.whatsapp.net", number: "12025550111" }] } },
      "recipient_not_on_whatsapp",
      false,
    ],
    [401, { status: 401, error: "Unauthorized", response: { message: "Unauthorized" } }, "provider_auth_failed", false],
    [404, { status: 404, error: "Not Found", response: { message: ['The "main" instance does not exist'] } }, "provider_not_configured", false],
    [500, { status: 500, error: "Internal Server Error", response: { message: "Connection Closed" } }, "provider_unavailable", true],
    [413, "Payload Too Large", "attachment_too_large", false],
    [400, { status: 400, error: "Bad Request", response: { message: ["text must be a string"] } }, "provider_bad_request", false],
  ];

  it.each(cases)("HTTP %i -> %s", async (status, body, code, retryable) => {
    const m = mockFetch({ status, body });
    const p = new EvolutionProvider({ baseUrl: "http://evolution.test", apiKey: "k", instance: "main", fetch: m.fetch });
    const err = await sendFailure(() => p.send({ to: "12025550111", text: "x" }));
    expect(err.error).toMatchObject({ code, retryable });
    expect(describeEvolutionError(body, status).kind ?? "provider_bad_request").toBe(code);
  });

  it("maps an ERROR status webhook", () => {
    const p = new EvolutionProvider({ baseUrl: "http://e.test", apiKey: "k", instance: "main" });
    expect(p.parseWebhook({ event: "MESSAGES_UPDATE", data: { keyId: "X", status: "ERROR" } })[0]).toMatchObject({
      status: "failed",
      error: { code: "delivery_failed" },
    });
  });
});

describe("Cloudflare Email error mapping", () => {
  const cases: Array<[number, number, DeliveryErrorCode, boolean]> = [
    [400, 10001, "provider_bad_request", false],
    [400, 10200, "attachment_too_large", false],
    [400, 10202, "content_rejected", false],
    [400, 10205, "recipient_suppressed", false],
    [401, 10101, "provider_auth_failed", false],
    [403, 10102, "provider_auth_failed", false],
    [403, 10204, "sender_not_approved", false],
    [403, 10207, "provider_account_restricted", false],
    [403, 10208, "recipient_invalid", false],
    [409, 10206, "provider_not_configured", true],
    [429, 10004, "provider_rate_limited", true],
    [500, 10002, "provider_unavailable", true],
    [503, 10100, "provider_unavailable", true],
  ];

  it.each(cases)("HTTP %i code %i -> %s", async (status, code, kind, retryable) => {
    const body = { success: false, errors: [{ code, message: "email.sending.error.x" }], messages: [], result: null };
    const m = mockFetch({ status, body });
    const p = new CloudflareEmailProvider({ accountId: "a", apiToken: "t", fetch: m.fetch });
    const err = await sendFailure(() => p.send({ to: "a@example.com", from: "n@example.com", subject: "s", text: "t" }));
    expect(err.error).toMatchObject({ code: kind, retryable, provider_code: code });
    expect(describeCloudflareError(body, status).kind).toBe(kind);
  });

  it("reports suppressed recipients on a 200", async () => {
    const m = mockFetch({ body: { success: true, result: { message_id: "<m>", suppressed_recipients: ["a@example.com"] } } });
    const p = new CloudflareEmailProvider({ accountId: "a", apiToken: "t", fetch: m.fetch });
    expect(await p.send({ to: "a@example.com", from: "n@example.com", subject: "s", text: "t" })).toMatchObject({
      status: "failed",
      error: { code: "recipient_suppressed" },
    });
  });
});
