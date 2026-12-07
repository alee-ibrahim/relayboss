import { zValidator } from "@hono/zod-validator";
import {
  CHANNELS,
  extractVariables,
  LANGS,
  MESSAGE_STATUSES,
  normalizeEmail,
  normalizePhone,
  renderVariant,
  smsInfo,
  TemplateError,
} from "@relayboss/shared";
import { and, asc, desc, eq, ilike, inArray, lt, or, type SQL } from "drizzle-orm";
import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { apiKeys, apps, deliveryEvents, messages, optOuts, templates, templateVariants } from "../db/schema";
import type { Deps } from "../deps";
import { adminAuth, type AdminEnv } from "../lib/auth";
import { generateApiKey } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { getMessage, listDeliveriesFor, messageView, toVariant } from "../services/messages";

const appIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{1,31}$/, "lowercase letters, digits, _ and -");
const templateKeySchema = z.string().regex(/^[a-z0-9_-]+\.[a-z0-9_.-]+$/, "use <app>.<name>");

const variantSchema = z.object({
  channel: z.enum(CHANNELS),
  lang: z.enum(LANGS),
  subject: z.string().max(300).nullable().optional(),
  body: z.string().min(1).max(10_000),
  html: z.string().max(200_000).nullable().optional(),
  metaTemplateName: z.string().max(200).nullable().optional(),
  metaLanguage: z.string().max(20).nullable().optional(),
  metaParams: z.array(z.string()).nullable().optional(),
});

const appSchema = z.object({
  name: z.string().min(1).max(100),
  statusWebhookUrl: z.url().nullable().optional(),
  rateLimitPerMinute: z.number().int().min(1).max(100_000).optional(),
  allowedTemplates: z.array(templateKeySchema).nullable().optional(),
  disabled: z.boolean().optional(),
});

/**
 * Admin API, mounted at /admin/api and called by the admin UI through hono/client.
 * Every route needs an OIDC access token (see lib/auth.ts).
 */
export function adminRoutes(deps: Deps) {
  const { db } = deps;

  return new Hono<AdminEnv>()
    .use(adminAuth(deps.config))
    .get("/me", (c) => c.json(c.var.admin))

    .get(
      "/messages",
      zValidator(
        "query",
        z.object({
          app: z.string().optional(),
          status: z.enum(MESSAGE_STATUSES).optional(),
          q: z.string().max(200).optional(),
          before: z.iso.datetime().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
      ),
      async (c) => {
        const q = c.req.valid("query");
        const conds: SQL[] = [];
        if (q.app) conds.push(eq(messages.appId, q.app));
        if (q.status) conds.push(eq(messages.status, q.status));
        if (q.before) conds.push(lt(messages.createdAt, new Date(q.before)));
        if (q.q) {
          const like = `%${q.q.replace(/[%_\\]/g, "\\$&")}%`;
          conds.push(
            or(ilike(messages.templateKey, like), ilike(messages.toPhone, like), ilike(messages.toEmail, like), eq(messages.idempotencyKey, q.q))!,
          );
        }
        const rows = await db
          .select()
          .from(messages)
          .where(conds.length ? and(...conds) : undefined)
          .orderBy(desc(messages.createdAt))
          .limit(q.limit);
        const ds = await listDeliveriesFor(deps, rows.map((r) => r.id));
        return c.json({
          items: rows.map((m) => ({
            ...messageView(m, ds.filter((d) => d.messageId === m.id)),
            to_phone: m.toPhone,
            to_email: m.toEmail,
          })),
        });
      },
    )

    .get("/messages/:id", zValidator("param", z.object({ id: z.uuid() })), async (c) => {
      const full = await getMessage(deps, c.req.valid("param").id);
      if (!full) throw new ApiError(404, "not_found", "message not found");
      const ids = full.deliveries.map((d) => d.id);
      const events = ids.length
        ? await db.select().from(deliveryEvents).where(inArray(deliveryEvents.deliveryId, ids)).orderBy(asc(deliveryEvents.at))
        : [];
      return c.json({
        ...messageView(full.message, full.deliveries),
        to_phone: full.message.toPhone,
        to_email: full.message.toEmail,
        vars: full.message.vars,
        channels: full.message.requestedChannels,
        attachments: full.message.attachments,
        events: events.map((e) => ({ delivery_id: e.deliveryId, status: e.status, detail: e.detail, at: e.at.toISOString() })),
      });
    })

    .get("/templates", async (c) => {
      const ts = await db.select().from(templates).orderBy(asc(templates.key));
      const vs = ts.length
        ? await db.select().from(templateVariants).where(inArray(templateVariants.templateId, ts.map((t) => t.id)))
        : [];
      return c.json({
        items: ts.map((t) => ({
          id: t.id,
          key: t.key,
          appId: t.appId,
          description: t.description,
          updatedAt: t.updatedAt.toISOString(),
          variants: vs
            .filter((v) => v.templateId === t.id)
            .map((v) => ({
              ...toVariant(v),
              id: v.id,
              variables: extractVariables(`${v.subject ?? ""} ${v.body} ${v.html ?? ""}`),
              sms: v.channel === "sms" ? smsInfo(v.body) : null,
            })),
        })),
      });
    })

    .post(
      "/templates",
      zValidator("json", z.object({ key: templateKeySchema, description: z.string().max(500).default("") })),
      async (c) => {
        const { key, description } = c.req.valid("json");
        const appId = key.split(".")[0]!;
        const [app] = await db.select().from(apps).where(eq(apps.id, appId));
        if (!app) throw new ApiError(422, "unknown_app", `create app "${appId}" first`);
        const [row] = await db.insert(templates).values({ key, appId, description }).onConflictDoNothing().returning();
        if (!row) throw new ApiError(409, "exists", "template already exists");
        return c.json({ id: row.id, key: row.key }, 201);
      },
    )

    .put("/templates/:id/variants", zValidator("param", z.object({ id: z.uuid() })), zValidator("json", variantSchema), async (c) => {
      const { id } = c.req.valid("param");
      const v = c.req.valid("json");
      const values = {
        templateId: id,
        channel: v.channel,
        lang: v.lang,
        subject: v.subject ?? null,
        body: v.body,
        html: v.html ?? null,
        metaTemplateName: v.metaTemplateName ?? null,
        metaLanguage: v.metaLanguage ?? null,
        metaParams: v.metaParams ?? null,
        updatedAt: new Date(),
      };
      const [row] = await db
        .insert(templateVariants)
        .values(values)
        .onConflictDoUpdate({ target: [templateVariants.templateId, templateVariants.channel, templateVariants.lang], set: values })
        .returning();
      await db.update(templates).set({ updatedAt: new Date() }).where(eq(templates.id, id));
      return c.json({ id: row!.id, sms: v.channel === "sms" ? smsInfo(v.body) : null });
    })

    .delete("/templates/:id/variants/:variantId", async (c) => {
      await db
        .delete(templateVariants)
        .where(and(eq(templateVariants.id, c.req.param("variantId")), eq(templateVariants.templateId, c.req.param("id"))));
      return c.json({ ok: true });
    })

    .post(
      "/templates/:id/preview",
      zValidator("json", z.object({ lang: z.enum(LANGS), vars: z.record(z.string(), z.string()).default({}) })),
      async (c) => {
        const { lang, vars } = c.req.valid("json");
        const vs = await db
          .select()
          .from(templateVariants)
          .where(and(eq(templateVariants.templateId, c.req.param("id")), eq(templateVariants.lang, lang)));
        return c.json({
          items: vs.map((v) => {
            try {
              const r = renderVariant(toVariant(v), vars);
              return { channel: v.channel, ok: true as const, ...r, sms: v.channel === "sms" ? smsInfo(r.text) : null };
            } catch (err) {
              if (err instanceof TemplateError) return { channel: v.channel, ok: false as const, missing: err.missing };
              throw err;
            }
          }),
        });
      },
    )

    .get("/apps", async (c) => {
      const as = await db.select().from(apps).orderBy(asc(apps.id));
      const ks = await db.select().from(apiKeys).orderBy(desc(apiKeys.createdAt));
      return c.json({
        items: as.map((a) => ({
          id: a.id,
          name: a.name,
          statusWebhookUrl: a.statusWebhookUrl,
          rateLimitPerMinute: a.rateLimitPerMinute,
          allowedTemplates: a.allowedTemplates,
          disabled: a.disabled,
          keys: ks
            .filter((k) => k.appId === a.id)
            .map((k) => ({
              id: k.id,
              name: k.name,
              prefix: k.prefix,
              createdAt: k.createdAt.toISOString(),
              lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
              revokedAt: k.revokedAt?.toISOString() ?? null,
            })),
        })),
      });
    })

    .post("/apps", zValidator("json", appSchema.extend({ id: appIdSchema })), async (c) => {
      const a = c.req.valid("json");
      const webhookSecret = randomBytes(32).toString("base64url");
      const [row] = await db
        .insert(apps)
        .values({ ...a, statusWebhookUrl: a.statusWebhookUrl ?? null, allowedTemplates: a.allowedTemplates ?? null, webhookSecret })
        .onConflictDoNothing()
        .returning();
      if (!row) throw new ApiError(409, "exists", "app already exists");
      // The webhook secret is shown once, like an API key.
      return c.json({ id: row.id, webhookSecret }, 201);
    })

    .patch("/apps/:id", zValidator("json", appSchema.partial()), async (c) => {
      const patch = c.req.valid("json");
      const [row] = await db.update(apps).set(patch).where(eq(apps.id, c.req.param("id"))).returning({ id: apps.id });
      if (!row) throw new ApiError(404, "not_found", "app not found");
      return c.json({ id: row.id });
    })

    .post("/apps/:id/keys", zValidator("json", z.object({ name: z.string().min(1).max(100) })), async (c) => {
      const appId = c.req.param("id");
      const [app] = await db.select().from(apps).where(eq(apps.id, appId));
      if (!app) throw new ApiError(404, "not_found", "app not found");
      const { key, prefix, hash } = generateApiKey(appId);
      const [row] = await db.insert(apiKeys).values({ appId, name: c.req.valid("json").name, prefix, keyHash: hash }).returning();
      return c.json({ id: row!.id, key, prefix }, 201);
    })

    .delete("/apps/:id/keys/:keyId", async (c) => {
      await db
        .update(apiKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(apiKeys.id, c.req.param("keyId")), eq(apiKeys.appId, c.req.param("id"))));
      return c.json({ ok: true });
    })

    .get("/opt-outs", async (c) => {
      const rows = await db.select().from(optOuts).orderBy(desc(optOuts.createdAt)).limit(1000);
      return c.json({ items: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })) });
    })

    .post(
      "/opt-outs",
      zValidator("json", z.object({ kind: z.enum(["phone", "email"]), value: z.string().min(3).max(200), reason: z.string().max(500).optional() })),
      async (c) => {
        const { kind, value, reason } = c.req.valid("json");
        const normalized =
          kind === "email"
            ? normalizeEmail(value)
            : normalizePhone(value, { defaultCountryCode: deps.config.DEFAULT_COUNTRY_CODE, localLength: deps.config.LOCAL_NUMBER_LENGTH });
        if (!normalized) throw new ApiError(422, "invalid_value", "not a valid phone number");
        await db.insert(optOuts).values({ kind, value: normalized, reason: reason ?? null }).onConflictDoNothing();
        return c.json({ kind, value: normalized }, 201);
      },
    )

    .delete("/opt-outs/:kind/:value", async (c) => {
      const kind = c.req.param("kind") === "email" ? "email" : "phone";
      await db.delete(optOuts).where(and(eq(optOuts.kind, kind), eq(optOuts.value, c.req.param("value"))));
      return c.json({ ok: true });
    })

    .get("/whatsapp/status", async (c) => {
      const wa = deps.providers.whatsapp;
      if (!wa) return c.json({ provider: "none", connected: false, state: "not_configured" as string, detail: {} as Record<string, unknown> });
      const s = await wa.connection();
      return c.json({ provider: s.provider, connected: s.connected, state: s.state, detail: s.detail ?? {} });
    });
}

export type AdminRoutes = ReturnType<typeof adminRoutes>;
