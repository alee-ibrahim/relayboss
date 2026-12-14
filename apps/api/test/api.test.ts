import { createHmac } from "node:crypto";
import { MetaProvider } from "@relayboss/providers";
import { resolveEmailLayout } from "@relayboss/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { generateApiKey, sha256Hex, signDownloadToken, signWebhook, verifyDownloadToken } from "../src/lib/crypto";
import { fetchAttachment, isHostAllowed, parseAllowedHosts, UrlFetchError } from "../src/lib/fetch-url";
import { RateLimiter } from "../src/lib/rate-limit";
import { hasAdminClaim } from "../src/lib/auth";
import { checkContent, cleanContent } from "../src/services/messages";
import { templateSummary } from "../src/jobs/deliver";
import { renderEmailContent } from "../src/services/email-render";
import { testDeps } from "../src/test-deps";

describe("crypto helpers", () => {
  it("generates API keys whose hash is stored", () => {
    const { key, prefix, hash } = generateApiKey("helpdesk");
    expect(key.startsWith("rb_helpdesk_")).toBe(true);
    expect(key.startsWith(prefix)).toBe(true);
    expect(hash).toBe(sha256Hex(key));
  });

  it("signs and verifies download tokens", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const exp = new Date("2026-01-08T00:00:00Z");
    const token = signDownloadToken("s".repeat(32), "abc-123", exp);
    expect(verifyDownloadToken("s".repeat(32), token, now)).toBe("abc-123");
    expect(verifyDownloadToken("t".repeat(32), token, now)).toBeNull();
    expect(verifyDownloadToken("s".repeat(32), token, new Date("2026-01-09T00:00:00Z"))).toBeNull();
    expect(verifyDownloadToken("s".repeat(32), `${token}x`, now)).toBeNull();
    expect(verifyDownloadToken("s".repeat(32), "garbage", now)).toBeNull();
  });

  it("signs webhooks as t=<unix>,v1=<hmac>", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const sig = signWebhook("secret", '{"a":1}', now);
    const t = Math.floor(now.getTime() / 1000);
    expect(sig).toBe(`t=${t},v1=${createHmac("sha256", "secret").update(`${t}.{"a":1}`).digest("hex")}`);
  });
});

describe("RateLimiter", () => {
  it("limits per key per window", () => {
    const rl = new RateLimiter(60_000);
    expect(rl.hit("a", 2, 0)).toBe(0);
    expect(rl.hit("a", 2, 1000)).toBe(0);
    expect(rl.hit("a", 2, 2000)).toBe(58);
    expect(rl.hit("b", 2, 2000)).toBe(0);
    expect(rl.hit("a", 2, 60_000)).toBe(0);
  });
});

describe("attachment URL fetching", () => {
  it("matches allowed hosts", () => {
    const allowed = parseAllowedHosts(" files.example.com, *.cdn.example.com ");
    expect(isHostAllowed("files.example.com", allowed)).toBe(true);
    expect(isHostAllowed("a.cdn.example.com", allowed)).toBe(true);
    expect(isHostAllowed("example.com", allowed)).toBe(false);
    expect(isHostAllowed("evil.com", allowed)).toBe(false);
  });

  it("refuses when disabled or host not allowed", async () => {
    await expect(fetchAttachment("https://files.example.com/a.pdf", { allowedHosts: [], maxBytes: 10 })).rejects.toBeInstanceOf(UrlFetchError);
    await expect(
      fetchAttachment("https://evil.com/a.pdf", { allowedHosts: ["files.example.com"], maxBytes: 10 }),
    ).rejects.toThrow(/not allowed/);
    await expect(fetchAttachment("file:///etc/passwd", { allowedHosts: ["*"], maxBytes: 10 })).rejects.toThrow(/http/);
  });

  it("downloads within the size cap", async () => {
    const ok = async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "application/pdf; charset=binary", "content-disposition": 'attachment; filename="report.pdf"' },
      });
    const res = await fetchAttachment("https://files.example.com/x", { allowedHosts: ["files.example.com"], maxBytes: 10, fetch: ok });
    expect(res).toMatchObject({ contentType: "application/pdf", filename: "report.pdf" });
    expect(res.data).toEqual(new Uint8Array([1, 2, 3]));
    await expect(
      fetchAttachment("https://files.example.com/x", { allowedHosts: ["files.example.com"], maxBytes: 2, fetch: ok }),
    ).rejects.toThrow(/too large/);
  });
});

describe("message content", () => {
  it("sanitizes HTML and drops empty fields", () => {
    const c = cleanContent({
      text: "Hi",
      subject: "",
      html: '<p onclick="x()">Hi <a href="javascript:alert(1)">x</a><script>alert(1)</script></p>',
      sms: " ",
    });
    expect(c).toEqual({ text: "Hi", html: "<p>Hi <a>x</a></p>" });
  });

  it("keeps the app's Meta template as given", () => {
    const template = {
      name: "ticket_updated",
      language: { code: "en" },
      components: [
        { type: "header", parameters: [{ type: "text", text: "#1042" }] },
        { type: "BODY", parameters: [{ type: "text", text: "Alex" }, { type: "currency", currency: { code: "MVR" } }] },
      ],
    };
    const c = cleanContent({ text: "Hi", whatsapp_meta: { template } });
    expect(c.whatsapp_meta?.template).toBe(template);
    expect(cleanContent({ text: "Hi", whatsapp_meta: {} })).toEqual({ text: "Hi" });
    expect(templateSummary(template)).toEqual({ name: "ticket_updated", language: "en", params: ["Alex"] });
  });

  it("needs a subject for email", () => {
    expect(() => checkContent({ text: "Hi" }, [], { auto: true, email: true })).toThrow(/subject/);
    expect(() => checkContent({ text: "Hi" }, [{ channel: "email", status: "skipped", reason: "no_content" }], { auto: false, email: true })).toThrow(
      /subject/,
    );
    expect(() => checkContent({ text: "Hi" }, [], { auto: true, email: false })).not.toThrow();
    expect(() => checkContent({ text: "Hi", subject: "S" }, [], { auto: true, email: true })).not.toThrow();
  });

  it("relays the app's HTML unchanged and renders text and Markdown in the layout, unbranded", async () => {
    const own = await renderEmailContent({ subject: "S", text: "plain", html: "<p>mine</p>" });
    expect(own).toEqual({ subject: "S", text: "plain", html: "<p>mine</p>" });
    const md = await renderEmailContent({ subject: "S", text: "plain", markdown: "**bold** <script>x</script>" });
    expect(md.html).toContain("<strong>bold</strong>");
    expect(md.html).not.toContain("<script>x");
    expect(md.html).not.toContain('class="rb-hr"');
    expect(md.html).not.toContain("<img");
    expect(md.text).toBe("plain");
    const dv = await renderEmailContent({ subject: "ސިޓީ", text: "ރަސްމީ" });
    expect(dv.html).toContain('dir="rtl"');
    expect(dv.html).toContain("https://fonts.mv/css2?family=Faruma");
    const ownFont = await renderEmailContent({ subject: "ސިޓީ", text: "ރަސްމީ" }, { thaanaFontCss: "https://fonts.example.com/dv.css" });
    expect(ownFont.html).toContain('href="https://fonts.example.com/dv.css"');
    const none = await renderEmailContent({ subject: "ސިޓީ", text: "ރަސްމީ" }, { thaanaFontCss: "" });
    expect(none.html).not.toContain('rel="stylesheet"');
  });

  it("puts only the app's header and footer around the email, or no layout at all", async () => {
    const out = await renderEmailContent({
      subject: "S",
      text: "plain",
      email_layout: { header: { name: "Example Shop", href: "https://shop.example.com" }, footer: "Example Org <script>x</script>" },
    });
    expect(out.html).toContain("Example Shop");
    expect(out.html).toContain('href="https://shop.example.com"');
    expect(out.html).toContain("Example Org");
    expect(out.html).not.toContain("<script>x");
    const rawMd = await renderEmailContent({ subject: "S", text: "plain", markdown: "**bold**", email_layout: false });
    expect(rawMd.html).toContain("<strong>bold</strong>");
    expect(rawMd.html).not.toContain("<html");
    const rawText = await renderEmailContent({ subject: "S", text: "plain", email_layout: false });
    expect(rawText).toEqual({ subject: "S", text: "plain", html: undefined });
  });

  it("resolves the message's layout over the app's default, field by field", () => {
    const app = { header: { name: "App" }, footer: "App footer" };
    expect(resolveEmailLayout(null, undefined)).toBeUndefined();
    expect(resolveEmailLayout(app, undefined)).toEqual(app);
    expect(resolveEmailLayout(app, { footer: "Mine" })).toEqual({ header: { name: "App" }, footer: "Mine" });
    expect(resolveEmailLayout(app, { header: null })).toEqual({ footer: "App footer" });
    expect(resolveEmailLayout(app, false)).toBe(false);
    expect(resolveEmailLayout(null, { header: { href: "https://x.example" } })).toBeUndefined();
  });

  it("checks the admin claim", () => {
    expect(hasAdminClaim({ groups: ["a", "b"] }, "groups", "b")).toBe(true);
    expect(hasAdminClaim({ groups: ["a"] }, "groups", "b")).toBe(false);
    expect(hasAdminClaim({ role: "admin" }, "role", "admin")).toBe(true);
    expect(hasAdminClaim({}, "groups", "")).toBe(true);
  });
});

describe("config", () => {
  const base = { DATABASE_URL: "postgres://x", SIGNING_SECRET: "x".repeat(32), ADMIN_AUTH_DISABLED: "true" };
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.SMS_FALLBACK_MINUTES).toBe(10);
    expect(c.WHATSAPP_LOOKUP_TTL_DAYS).toBe(30);
    expect(c.S3_FORCE_PATH_STYLE).toBe(true);
  });
  it("requires provider settings for enabled providers", () => {
    expect(() => loadConfig({ ...base, SMS_PROVIDER: "msgowl" })).toThrow(/MSGOWL_ACCESS_KEY/);
    expect(() => loadConfig({ ...base, ADMIN_AUTH_DISABLED: "false" })).toThrow(/OIDC_ISSUER/);
  });
});

describe("HTTP app", () => {
  it("serves health and an OpenAPI document", async () => {
    const app = createApp(testDeps());
    expect((await app.request("/healthz")).status).toBe(200);
    const doc = (await (await app.request("/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/v1/messages", "/v1/messages/{id}", "/v1/attachments"]));
  });

  it("rejects requests without an API key", async () => {
    const app = createApp(testDeps());
    const res = await app.request("/v1/messages", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
    expect(await res.json()).toMatchObject({ code: "unauthorized", status: 401, type: "https://alee-ibrahim.github.io/relayboss/errors.html#unauthorized" });
  });

  it("serves the Scalar API reference at /docs", async () => {
    const res = await createApp(testDeps()).request("/docs");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("@scalar/api-reference");
    expect(html).toContain("/openapi.json");
  });

  it("rejects bad download tokens", async () => {
    const app = createApp(testDeps());
    expect((await app.request("/d/not-a-token")).status).toBe(404);
  });

  it("answers the Meta verification handshake", async () => {
    const deps = testDeps();
    deps.config.META_VERIFY_TOKEN = "verify-me";
    const app = createApp(deps);
    const ok = await app.request("/webhooks/meta?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42");
    expect(await ok.text()).toBe("42");
    expect((await app.request("/webhooks/meta?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42")).status).toBe(403);
  });

  it("rejects Meta webhooks with a bad signature", async () => {
    const meta = new MetaProvider({ accessToken: "t", phoneNumberId: "1", apiVersion: "v25.0", appSecret: "shh" });
    const app = createApp(testDeps({ providers: { meta, whatsapp: meta } }));
    const res = await app.request("/webhooks/meta", {
      method: "POST",
      body: "{}",
      headers: { "x-hub-signature-256": "sha256=00" },
    });
    expect(res.status).toBe(401);
  });

  it("serves public admin config", async () => {
    const app = createApp(testDeps());
    expect(await (await app.request("/admin/config")).json()).toMatchObject({ authDisabled: true });
  });
});
