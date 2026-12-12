import { OpenAPIHono } from "@hono/zod-openapi";
import { zValidator } from "@hono/zod-validator";
import { CHANNELS, resolveEmailLayout } from "@relayboss/shared";
import { and, desc, eq, isNull, lt } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { adminAudit, adminTokens, apiKeys, apps, messages } from "../db/schema";
import type { Deps } from "../deps";
import { adminAuth, userOnly, type AdminEnv } from "../lib/auth";
import { generateAdminToken, generateApiKey } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { zodHook } from "../lib/validate";
import { ADMIN_SCOPES, API_KEY_SCOPES } from "../lib/scopes";
import { pingWebhook } from "../jobs/notify";
import { appView, listAppsWithSenders } from "../services/admin";
import { addOptOut, listOptOuts, OPT_OUT_KINDS, removeOptOut, removeOptOutById } from "../services/opt-outs";
import { messageAttachment } from "../services/message-log";
import { addSender, allowedEmailDomains, removeSender, senderView, setDefaultSender, updateSender } from "../services/senders";
import { getWhatsappStatus } from "../services/whatsapp-connection";
import { webhookLog } from "../services/webhook-log";
import { adminReadRoutes } from "./reads";

const appIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{1,31}$/, "lowercase letters, digits, _ and -");
/** Status webhooks carry signed message data, so only https. */
const webhookUrlSchema = z.url({ protocol: /^https$/, error: "an https:// URL" }).max(2_000);
const appSchema = z.object({
  name: z.string().trim().min(1).max(100),
  statusWebhookUrl: webhookUrlSchema.nullable().optional(),
  rateLimitPerMinute: z.number().int().min(1).max(100_000).optional(),
  /** Channels recipients cannot opt out of for this app (opt-outs are ignored on them). */
  optOutLockedChannels: z
    .array(z.enum(CHANNELS))
    .max(3)
    .transform((v) => [...new Set(v)])
    .optional(),
  disabled: z.boolean().optional(),
});

/** Admin opt-out: app null/omitted = every app; channel omitted = every channel. */
export const optOutSchema = z.object({
  kind: z.enum(["phone", "email"]),
  value: z.string().min(3).max(320),
  app: z.string().max(32).nullable().optional(),
  channel: z.enum(CHANNELS).nullable().optional(),
  reason: z.string().trim().max(500).optional(),
});

/** An app's default email header/footer (messages can override it). RelayBoss adds none of its own. */
export const appEmailLayoutSchema = z.object({
  header: z
    .object({
      name: z.string().trim().max(100).optional(),
      logoUrl: z.url({ protocol: /^https$/, error: "an https:// URL" }).max(2_000).optional(),
      href: z.url({ protocol: /^https?$/, error: "an http(s):// URL" }).max(2_000).optional(),
    })
    .nullable()
    .optional(),
  footer: z.string().max(2_000).nullable().optional(),
});

export const senderSchema = z.object({
  channel: z.enum(["email", "sms"]),
  value: z.string().min(1).max(320),
  displayName: z.string().max(100).nullable().optional(),
  replyTo: z.string().max(320).nullable().optional(),
  isDefault: z.boolean().optional(),
});

const keyPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    scopes: z.array(z.enum(API_KEY_SCOPES)).min(1).optional(),
    allowedChannels: z.array(z.enum(CHANNELS)).min(1).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "nothing to change");

const senderPatchSchema = z
  .object({ displayName: z.string().max(100).nullable().optional(), replyTo: z.string().max(320).nullable().optional() })
  .refine((v) => Object.keys(v).length > 0, "nothing to change");

/** Fields of `after` that differ from `before`, as { field: { from, to } } for the audit log. */
function changes(before: Record<string, unknown>, after: Record<string, unknown>) {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of Object.keys(after)) {
    if (JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null)) out[k] = { from: before[k] ?? null, to: after[k] ?? null };
  }
  return out;
}

/**
 * Admin API, mounted at /admin/api and called by the admin UI through hono/client.
 * Every route needs an OIDC access token or an admin token (see lib/auth.ts).
 * An OpenAPIHono, so the documented read routes (adminReadRoutes) reach /openapi.json.
 */
export function adminRoutes(deps: Deps) {
  const { db } = deps;

  return new OpenAPIHono<AdminEnv>()
    .use(adminAuth(deps))
    .get("/me", (c) => c.json(c.var.admin))

    // Message log and analytics (typed, documented).
    .route("/", adminReadRoutes(deps))

    // Attachment of a logged message, while it is within ATTACHMENT_RETENTION_DAYS.
    .get(
      "/messages/:id/attachments/:attachmentId",
      zValidator("param", z.object({ id: z.uuid(), attachmentId: z.uuid() }), zodHook),
      async (c) => {
        const { id, attachmentId } = c.req.valid("param");
        const row = await messageAttachment(deps, id, attachmentId);
        if (!row) throw new ApiError(410, "gone", "the file is past its retention and was deleted");
        const data = await deps.store.get(row.storageKey);
        return c.body(data.slice().buffer, 200, {
          "content-type": row.contentType,
          "content-length": String(row.size),
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        });
      },
    )

    .get("/apps", async (c) => c.json({ items: await listAppsWithSenders(deps) }))

    .post("/apps", userOnly, zValidator("json", appSchema.extend({ id: appIdSchema }), zodHook), async (c) => {
      const a = c.req.valid("json");
      const webhookSecret = randomBytes(32).toString("base64url");
      const [row] = await db
        .insert(apps)
        .values({ ...a, statusWebhookUrl: a.statusWebhookUrl ?? null, webhookSecret })
        .onConflictDoNothing()
        .returning();
      if (!row) throw new ApiError(409, "exists", "app already exists");
      // The webhook secret is shown once, like an API key.
      return c.json({ id: row.id, webhookSecret }, 201);
    })

    .patch(
      "/apps/:id",
      userOnly,
      zValidator("json", appSchema.partial().refine((v) => Object.keys(v).length > 0, "nothing to change"), zodHook),
      async (c) => {
        const patch = c.req.valid("json");
        const id = c.req.param("id");
        const [before] = await db.select().from(apps).where(eq(apps.id, id));
        if (!before) throw new ApiError(404, "not_found", "app not found");
        const [row] = await db.update(apps).set(patch).where(eq(apps.id, id)).returning();
        c.set("auditDetail", { app: id, changes: changes(before, patch) });
        return c.json(appView(row ?? { ...before, ...patch }));
      },
    )

    // Delete an app that never sent a message (its keys, senders and pending uploads go with it).
    // An app with messages keeps its history: disable it instead.
    .delete("/apps/:id", userOnly, async (c) => {
      const id = c.req.param("id");
      const [app] = await db.select({ id: apps.id }).from(apps).where(eq(apps.id, id));
      if (!app) throw new ApiError(404, "not_found", "app not found");
      const [used] = await db.select({ id: messages.id }).from(messages).where(eq(messages.appId, id)).limit(1);
      if (used) throw new ApiError(409, "has_messages", "the app has sent messages; disable it instead");
      await db.delete(apps).where(eq(apps.id, id));
      c.set("auditDetail", { app: id, deleted: true });
      return c.json({ ok: true });
    })

    // New webhook signing secret, shown once. The old one stops working at once.
    .post("/apps/:id/webhook-secret", userOnly, async (c) => {
      const id = c.req.param("id");
      const webhookSecret = randomBytes(32).toString("base64url");
      const [row] = await db.update(apps).set({ webhookSecret }).where(eq(apps.id, id)).returning({ id: apps.id });
      if (!row) throw new ApiError(404, "not_found", "app not found");
      c.set("auditDetail", { app: id, rotated: "webhook_secret" });
      return c.json({ id: row.id, webhookSecret });
    })

    // POST a signed `ping` event to the saved webhook URL and report the answer.
    .post("/apps/:id/webhook-test", async (c) => {
      const id = c.req.param("id");
      const [app] = await db.select().from(apps).where(eq(apps.id, id));
      if (!app) throw new ApiError(404, "not_found", "app not found");
      if (!app.statusWebhookUrl) throw new ApiError(422, "no_webhook", "the app has no status webhook URL");
      const result = await pingWebhook({ id: app.id, statusWebhookUrl: app.statusWebhookUrl, webhookSecret: app.webhookSecret });
      c.set("auditDetail", { app: id, webhookTest: result.status ?? result.error });
      return c.json(result);
    })

    .put(
      "/apps/:id/whatsapp-sender",
      zValidator("json", z.object({ whatsappSender: z.string().trim().max(200).nullable() }), zodHook),
      async (c) => {
        const value = c.req.valid("json").whatsappSender || null;
        c.set("auditDetail", { app: c.req.param("id"), whatsappSender: value });
        const [row] = await db.update(apps).set({ whatsappSender: value }).where(eq(apps.id, c.req.param("id"))).returning({ id: apps.id });
        if (!row) throw new ApiError(404, "not_found", "app not found");
        return c.json({ id: row.id, whatsappSender: value });
      },
    )

    .put(
      "/apps/:id/email-layout",
      zValidator("json", z.object({ emailLayout: appEmailLayoutSchema.nullable() }), zodHook),
      async (c) => {
        const given = c.req.valid("json").emailLayout;
        const resolved = given ? resolveEmailLayout(null, given) : undefined;
        const value = resolved || null;
        c.set("auditDetail", { app: c.req.param("id"), emailLayout: value });
        const [row] = await db.update(apps).set({ emailLayout: value }).where(eq(apps.id, c.req.param("id"))).returning({ id: apps.id });
        if (!row) throw new ApiError(404, "not_found", "app not found");
        return c.json({ id: row.id, emailLayout: value });
      },
    )

    .post("/apps/:id/senders", zValidator("json", senderSchema, zodHook), async (c) => {
      const appId = c.req.param("id");
      const [app] = await db.select({ id: apps.id }).from(apps).where(eq(apps.id, appId));
      if (!app) throw new ApiError(404, "not_found", "app not found");
      return c.json(senderView(await addSender(deps, appId, c.req.valid("json"))), 201);
    })

    .post("/apps/:id/senders/:senderId/default", async (c) =>
      c.json(senderView(await setDefaultSender(deps, c.req.param("id"), c.req.param("senderId")))),
    )

    .patch("/apps/:id/senders/:senderId", zValidator("json", senderPatchSchema, zodHook), async (c) => {
      const body = c.req.valid("json");
      const row = await updateSender(deps, c.req.param("id"), c.req.param("senderId"), body);
      c.set("auditDetail", { app: c.req.param("id"), sender: row.value, ...body });
      return c.json(senderView(row));
    })

    .delete("/apps/:id/senders/:senderId", async (c) => {
      await removeSender(deps, c.req.param("id"), c.req.param("senderId"));
      return c.json({ ok: true });
    })

    .post(
      "/apps/:id/keys",
      userOnly,
      zValidator(
        "json",
        z.object({
          name: z.string().min(1).max(100),
          scopes: z.array(z.enum(API_KEY_SCOPES)).min(1).default([...API_KEY_SCOPES]),
          allowedChannels: z.array(z.enum(CHANNELS)).min(1).nullable().optional(),
        }),
        zodHook,
      ),
      async (c) => {
        const appId = c.req.param("id");
        const [app] = await db.select().from(apps).where(eq(apps.id, appId));
        if (!app) throw new ApiError(404, "not_found", "app not found");
        const body = c.req.valid("json");
        const { key, prefix, hash } = generateApiKey(appId);
        const [row] = await db
          .insert(apiKeys)
          .values({
            appId,
            name: body.name,
            prefix,
            keyHash: hash,
            scopes: [...new Set(body.scopes)],
            allowedChannels: body.allowedChannels ? [...new Set(body.allowedChannels)] : null,
          })
          .returning();
        // The key is shown once; only its hash is stored.
        return c.json({ id: row!.id, key, prefix, scopes: row!.scopes, allowedChannels: row!.allowedChannels }, 201);
      },
    )

    .patch("/apps/:id/keys/:keyId", userOnly, zValidator("json", keyPatchSchema, zodHook), async (c) => {
      const { id: appId, keyId } = c.req.param();
      const body = c.req.valid("json");
      const [key] = await db.select().from(apiKeys).where(and(eq(apiKeys.id, keyId), eq(apiKeys.appId, appId)));
      if (!key) throw new ApiError(404, "not_found", "key not found");
      if (key.revokedAt) throw new ApiError(409, "revoked", "the key is revoked");
      const set = {
        ...(body.name !== undefined && { name: body.name }),
        ...(body.scopes && { scopes: [...new Set(body.scopes)] }),
        ...(body.allowedChannels !== undefined && { allowedChannels: body.allowedChannels ? [...new Set(body.allowedChannels)] : null }),
      };
      const [row] = await db.update(apiKeys).set(set).where(eq(apiKeys.id, key.id)).returning();
      const after = row ?? { ...key, ...set };
      c.set("auditDetail", { app: appId, key: key.prefix, changes: changes(key, set) });
      return c.json({ id: after.id, name: after.name, prefix: after.prefix, scopes: after.scopes, allowedChannels: after.allowedChannels });
    })

    .delete("/apps/:id/keys/:keyId", userOnly, async (c) => {
      const [row] = await db
        .update(apiKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(apiKeys.id, c.req.param("keyId")), eq(apiKeys.appId, c.req.param("id")), isNull(apiKeys.revokedAt)))
        .returning({ prefix: apiKeys.prefix });
      c.set("auditDetail", { app: c.req.param("id"), revokedKey: row?.prefix ?? null });
      return c.json({ ok: true });
    })

    // Status webhook deliveries to the app (latest first) and whether its webhook is failing.
    .get("/apps/:id/webhook-deliveries", async (c) => c.json(await webhookLog(deps, c.req.param("id"))))

    .get("/sender-options", async (c) => {
      const sms = deps.providers.sms;
      let smsSenderIds: { name: string; status: string }[] | null = null;
      let smsSenderIdsError: string | null = null;
      if (sms?.listSenderIds) {
        try {
          smsSenderIds = await sms.listSenderIds();
        } catch (err) {
          smsSenderIdsError = (err as Error).message;
        }
      }
      return c.json({
        emailDomains: allowedEmailDomains(deps.config),
        smsProvider: sms?.name ?? null,
        smsSenderIds,
        smsSenderIdsError,
        whatsappProvider: deps.providers.whatsapp?.name ?? null,
      });
    })

    .get(
      "/opt-outs",
      zValidator(
        "query",
        z.object({
          app: z.string().max(32).optional(),
          global: z.enum(["true", "false"]).optional(),
          channel: z.enum(CHANNELS).optional(),
          kind: z.enum(OPT_OUT_KINDS).optional(),
          q: z.string().trim().max(200).optional(),
        }),
        zodHook,
      ),
      async (c) => {
        const q = c.req.valid("query");
        return c.json({ items: await listOptOuts(deps, { ...q, global: q.global === "true", q: q.q || undefined }) });
      },
    )

    .post("/opt-outs", zValidator("json", optOutSchema, zodHook), async (c) => {
      const { app, ...body } = c.req.valid("json");
      const { optOut, created } = await addOptOut(deps, { ...body, appId: app ?? null, source: "admin" });
      c.set("auditDetail", { optOut: optOut.id, app: optOut.app, channel: optOut.channel });
      return c.json(optOut, created ? 201 : 200);
    })

    .delete("/opt-outs/:id", async (c) => {
      const id = c.req.param("id");
      const removed = z.uuid().safeParse(id).success ? await removeOptOutById(deps, id) : null;
      if (!removed) throw new ApiError(404, "not_found", "opt-out not found");
      return c.json({ ok: true });
    })

    // Older clients: remove the opt-out with exactly this scope (default: every app, every channel).
    .delete("/opt-outs/:kind/:value", async (c) => {
      const kind = c.req.param("kind") === "email" ? "email" : "phone";
      const channel = c.req.query("channel");
      await removeOptOut(deps, kind, c.req.param("value"), {
        appId: c.req.query("app") || null,
        channel: (CHANNELS as readonly string[]).includes(channel ?? "") ? (channel as (typeof CHANNELS)[number]) : null,
      });
      return c.json({ ok: true });
    })

    .get("/admin-tokens", userOnly, async (c) => {
      const rows = await db.select().from(adminTokens).orderBy(desc(adminTokens.createdAt));
      return c.json({
        items: rows.map((t) => ({
          id: t.id,
          name: t.name,
          prefix: t.prefix,
          scopes: t.scopes,
          createdByName: t.createdByName ?? t.createdBy,
          createdAt: t.createdAt.toISOString(),
          expiresAt: t.expiresAt.toISOString(),
          lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
          revokedAt: t.revokedAt?.toISOString() ?? null,
        })),
      });
    })

    .post(
      "/admin-tokens",
      userOnly,
      zValidator(
        "json",
        z.object({
          name: z.string().min(1).max(100),
          scopes: z.array(z.enum(ADMIN_SCOPES)).min(1),
          expiresInDays: z.number().int().min(1).max(3650).default(30),
        }),
        zodHook,
      ),
      async (c) => {
        const body = c.req.valid("json");
        if (body.expiresInDays > deps.config.ADMIN_TOKEN_MAX_DAYS) {
          throw new ApiError(422, "too_long", `admin tokens may last at most ${deps.config.ADMIN_TOKEN_MAX_DAYS} days`);
        }
        const who = c.var.admin;
        const { token, prefix, hash } = generateAdminToken();
        const expiresAt = new Date(Date.now() + body.expiresInDays * 86_400_000);
        const [row] = await db
          .insert(adminTokens)
          .values({
            name: body.name,
            prefix,
            tokenHash: hash,
            scopes: [...new Set(body.scopes)],
            createdBy: who.sub,
            createdByName: who.name ?? null,
            expiresAt,
          })
          .returning();
        // The token is shown once; only its hash is stored.
        return c.json({ id: row!.id, token, prefix, scopes: row!.scopes, expiresAt: expiresAt.toISOString() }, 201);
      },
    )

    .delete("/admin-tokens/:id", userOnly, async (c) => {
      await db
        .update(adminTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(adminTokens.id, c.req.param("id")), isNull(adminTokens.revokedAt)));
      return c.json({ ok: true });
    })

    .get(
      "/audit",
      zValidator(
        "query",
        z.object({
          before: z.coerce.number().int().positive().optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        zodHook,
      ),
      async (c) => {
        const q = c.req.valid("query");
        const rows = await db
          .select()
          .from(adminAudit)
          .where(q.before ? lt(adminAudit.id, q.before) : undefined)
          .orderBy(desc(adminAudit.id))
          .limit(q.limit);
        return c.json({ items: rows.map((r) => ({ ...r, at: r.at.toISOString() })) });
      },
    )

    // Live state of the configured instance plus the recorded state (and current incident) of every instance.
    .get("/whatsapp/status", async (c) => c.json(await getWhatsappStatus(deps)));
}

export type AdminRoutes = ReturnType<typeof adminRoutes>;
