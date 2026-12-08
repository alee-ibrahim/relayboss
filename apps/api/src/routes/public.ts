import type { StatusUpdate } from "@relayboss/providers";
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { attachments } from "../db/schema";
import type { Deps } from "../deps";
import { safeEqual, verifyDownloadToken } from "../lib/crypto";
import { costFromReport } from "../services/cost";
import { applyDeliveryStatus, findDeliveryByProviderId } from "../services/messages";
import { recordConnectionState } from "../services/whatsapp-connection";

async function applyUpdates(deps: Deps, provider: string, updates: StatusUpdate[]) {
  for (const u of updates) {
    const d = await findDeliveryByProviderId(deps, provider, u.providerMessageId);
    if (!d) continue;
    const cost = await costFromReport(deps, d, u.cost);
    await applyDeliveryStatus(deps, d, u.status, { error: u.error, raw: u.raw, cost, detail: { source: "webhook" } });
  }
}

/**
 * Routes reachable without an API key.
 *   GET  /d/:token           signed attachment download (public; linked from SMS)
 *   GET  /webhooks/meta      Meta webhook verification (public)
 *   POST /webhooks/meta      Meta status webhook, signature-checked (public)
 *   POST /webhooks/evolution Evolution MESSAGES_UPDATE and CONNECTION_UPDATE webhook, token-checked (keep internal)
 */
export function publicRoutes(deps: Deps) {
  const app = new Hono();

  app.get("/d/:token", async (c) => {
    const id = verifyDownloadToken(deps.config.SIGNING_SECRET, c.req.param("token"));
    if (!id) return c.text("link expired or invalid", 404);
    const [row] = await deps.db
      .select()
      .from(attachments)
      .where(and(eq(attachments.id, id), isNull(attachments.deletedAt)));
    if (!row) return c.text("file no longer available", 404);
    const data = await deps.store.get(row.storageKey);
    return c.body(data.slice().buffer, 200, {
      "content-type": row.contentType,
      "content-length": String(row.size),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
  });

  app.get("/webhooks/meta", (c) => {
    const mode = c.req.query("hub.mode");
    const token = c.req.query("hub.verify_token") ?? "";
    const challenge = c.req.query("hub.challenge") ?? "";
    const expected = deps.config.META_VERIFY_TOKEN;
    if (mode === "subscribe" && expected && safeEqual(token, expected)) return c.text(challenge);
    return c.text("forbidden", 403);
  });

  app.post("/webhooks/meta", async (c) => {
    const meta = deps.providers.meta;
    if (!meta) return c.text("not configured", 404);
    const raw = await c.req.text();
    if (!meta.verifySignature(raw, c.req.header("x-hub-signature-256"))) return c.text("bad signature", 401);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.text("bad json", 400);
    }
    await applyUpdates(deps, meta.name, meta.parseWebhook(body));
    return c.text("ok");
  });

  app.post("/webhooks/evolution", async (c) => {
    const evo = deps.providers.evolution;
    const expected = deps.config.EVOLUTION_WEBHOOK_TOKEN;
    if (!evo || !expected) return c.text("not configured", 404);
    const token = c.req.query("token") ?? c.req.header("x-relayboss-token") ?? "";
    if (!safeEqual(token, expected)) return c.text("forbidden", 403);
    const body = await c.req.json().catch(() => null);
    const conn = evo.parseConnectionUpdate(body);
    if (conn) {
      await recordConnectionState(deps, { ...conn, provider: evo.name, source: "webhook" });
      return c.text("ok");
    }
    await applyUpdates(deps, evo.name, evo.parseWebhook(body));
    return c.text("ok");
  });

  return app;
}
