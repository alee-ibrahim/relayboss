import { createECDH, randomBytes } from "node:crypto";
import { generateVAPIDKeys } from "web-push";
import { describe, expect, it } from "vitest";
import { ProviderError } from "../src/http";
import { vapidKeyProblem, WebPushProvider } from "../src/webpush";
import { mockFetch } from "./helpers";

const vapid = generateVAPIDKeys();
const device = createECDH("prime256v1");
device.generateKeys();
const keys = { p256dh: device.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
const endpoint = "https://push.example.net/send/abc123";

const provider = (fetch: ReturnType<typeof mockFetch>["fetch"]) =>
  new WebPushProvider({ publicKey: vapid.publicKey, privateKey: vapid.privateKey, subject: "mailto:ops@example.com", fetch });

describe("WebPushProvider", () => {
  it("sends an encrypted, VAPID-signed push and returns the push service's id", async () => {
    const m = mockFetch({ status: 201, headers: { location: "https://push.example.net/m/1" } });
    const r = await provider(m.fetch).send({ endpoint, keys, payload: JSON.stringify({ title: "Hi" }), urgency: "high", topic: "ticket-1" });
    expect(r).toEqual({ status: "sent", providerMessageId: "https://push.example.net/m/1", httpStatus: 201 });
    const call = m.calls[0]!;
    expect(call.url).toBe(endpoint);
    expect(call.method).toBe("POST");
    expect(call.headers["content-encoding"]).toBe("aes128gcm");
    expect(call.headers.ttl).toBe("86400");
    expect(call.headers.urgency).toBe("high");
    expect(call.headers.topic).toBe("ticket-1");
    expect(call.headers.authorization).toMatch(new RegExp(`^vapid t=.+, k=${vapid.publicKey}$`));
    // Encrypted: the plain payload is not in the body.
    expect(Buffer.from(call.body as Uint8Array).toString()).not.toContain("title");
  });

  it("hands urgency and ttl to Google's and Apple's push service as given", async () => {
    for (const url of ["https://fcm.googleapis.com/fcm/send/abc", "https://web.push.apple.com/abc"]) {
      const m = mockFetch({ status: 201 });
      await provider(m.fetch).send({ endpoint: url, keys, payload: "{}", urgency: "high", ttlSeconds: 30 });
      expect(m.calls[0]!.url).toBe(url);
      expect(m.calls[0]!.headers).toMatchObject({ ttl: "30", urgency: "high" });
      expect(m.calls[0]!.headers.topic).toBeUndefined();
    }
  });

  it("reports 404 and 410 as a gone subscription", async () => {
    for (const status of [404, 410]) {
      expect(await provider(mockFetch({ status }).fetch).send({ endpoint, keys, payload: "{}" })).toEqual({ status: "gone", httpStatus: status });
    }
  });

  it("throws normalized errors: rate limit with Retry-After, outages retryable, VAPID rejected alerts", async () => {
    const limited = await provider(mockFetch({ status: 429, headers: { "retry-after": "30" } }).fetch)
      .send({ endpoint, keys, payload: "{}" })
      .catch((e: unknown) => e as ProviderError);
    expect(limited).toBeInstanceOf(ProviderError);
    expect(limited).toMatchObject({ retryAfterSeconds: 30, error: { code: "provider_rate_limited", retryable: true } });
    const down = await provider(mockFetch({ status: 503 }).fetch).send({ endpoint, keys, payload: "{}" }).catch((e: unknown) => e as ProviderError);
    expect(down).toMatchObject({ error: { code: "provider_unavailable", retryable: true } });
    const auth = await provider(mockFetch({ status: 403 }).fetch).send({ endpoint, keys, payload: "{}" }).catch((e: unknown) => e as ProviderError);
    expect(auth).toMatchObject({ error: { code: "provider_auth_failed", retryable: false } });
    const net = await provider(mockFetch(new TypeError("fetch failed")).fetch).send({ endpoint, keys, payload: "{}" }).catch((e: unknown) => e as ProviderError);
    expect(net).toMatchObject({ error: { code: "provider_unavailable" } });
  });

  it("refuses a payload too large for Web Push", async () => {
    const err = await provider(mockFetch().fetch).send({ endpoint, keys, payload: "x".repeat(5000) }).catch((e: unknown) => e as ProviderError);
    expect(err).toMatchObject({ error: { code: "content_rejected" } });
  });

  it("checks VAPID key shapes", () => {
    expect(vapidKeyProblem(vapid.publicKey, vapid.privateKey)).toBeNull();
    expect(vapidKeyProblem("nope", vapid.privateKey)).toMatch(/VAPID_PUBLIC_KEY/);
    expect(vapidKeyProblem(vapid.publicKey, vapid.publicKey)).toMatch(/VAPID_PRIVATE_KEY/);
  });
});
