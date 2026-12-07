import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { CHANNELS, DELIVERY_STATUSES, LANGS, MESSAGE_STATUSES } from "@relayboss/shared";
import type { Deps } from "../deps";
import { appAuth, requireApiScope, type AppEnv } from "../lib/auth";
import { ApiError } from "../lib/errors";
import { fetchAttachment, parseAllowedHosts, UrlFetchError } from "../lib/fetch-url";
import { storeAttachment } from "../services/attachments";
import { createMessage, getMessage, messageView } from "../services/messages";

const ErrorSchema = z
  .object({
    error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
  })
  .openapi("Error");

const SendMessageBody = z
  .object({
    to: z
      .object({
        phone: z.string().min(3).max(32).optional().openapi({ example: "+960 7xx xxxx" }),
        email: z.email().optional().openapi({ example: "someone@example.com" }),
      })
      .refine((t) => t.phone || t.email, { message: "give phone and/or email" }),
    template: z
      .string()
      .regex(/^[a-z0-9_-]+\.[a-z0-9_.-]+$/)
      .openapi({ example: "helpdesk.ticket_updated", description: "Namespaced template key: <app>.<name>" }),
    lang: z.enum(LANGS).default("en"),
    vars: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
      .default({})
      .openapi({ example: { visitor: "Alex", gate: "#1042" } }),
    channels: z
      .union([z.literal("auto"), z.array(z.enum(CHANNELS)).min(1).max(3)])
      .default("auto")
      .openapi({ description: '"auto" picks WhatsApp/SMS/email; or force a list such as ["sms"]' }),
    attachments: z.array(z.uuid()).max(10).default([]).openapi({ description: "Ids from POST /v1/attachments" }),
    from: z
      .object({
        email: z.string().min(3).max(320).optional().openapi({ example: "hr@example.com" }),
        sms: z.string().min(1).max(11).optional().openapi({ example: "Example" }),
      })
      .optional()
      .openapi({
        description:
          "Send as one of the app's senders instead of its default. Anything not on the app's list is refused with 403 sender_not_allowed.",
      }),
  })
  .openapi("SendMessage");

const DeliverySchema = z
  .object({
    id: z.string(),
    channel: z.enum(CHANNELS),
    status: z.enum(DELIVERY_STATUSES),
    provider: z.string().nullable(),
    provider_message_id: z.string().nullable(),
    reason: z.string().nullable().openapi({ description: "Why a delivery was skipped" }),
    error: z.string().nullable(),
    fallback_for: z.string().nullable().openapi({ description: "Id of the WhatsApp delivery this SMS replaced" }),
    updated_at: z.string(),
  })
  .openapi("Delivery");

const MessageSchema = z
  .object({
    id: z.string(),
    app: z.string(),
    template: z.string(),
    lang: z.enum(LANGS),
    status: z.enum(MESSAGE_STATUSES),
    created_at: z.string(),
    updated_at: z.string(),
    deliveries: z.array(DeliverySchema),
  })
  .openapi("Message");

const AttachmentSchema = z
  .object({
    id: z.string(),
    filename: z.string(),
    content_type: z.string(),
    size: z.number(),
    sha256: z.string(),
    expires_at: z.string(),
  })
  .openapi("Attachment");

const errors = {
  400: { description: "Invalid request", content: { "application/json": { schema: ErrorSchema } } },
  401: { description: "Missing or invalid API key", content: { "application/json": { schema: ErrorSchema } } },
  403: {
    description: "The API key lacks the scope or channel, or the template or sender is not allowed for this app",
    content: { "application/json": { schema: ErrorSchema } },
  },
  429: { description: "Rate limited", content: { "application/json": { schema: ErrorSchema } } },
};

const sendRoute = createRoute({
  method: "post",
  path: "/v1/messages",
  tags: ["messages"],
  summary: "Send a message",
  security: [{ bearer: [] }],
  request: {
    headers: z.object({
      "idempotency-key": z
        .string()
        .max(200)
        .optional()
        .openapi({ description: "Repeat a request safely: the same key returns the original message" }),
    }),
    body: { required: true, content: { "application/json": { schema: SendMessageBody } } },
  },
  responses: {
    202: { description: "Queued", content: { "application/json": { schema: MessageSchema } } },
    200: { description: "Replay of an earlier request with the same Idempotency-Key", content: { "application/json": { schema: MessageSchema } } },
    ...errors,
    404: { description: "Unknown template", content: { "application/json": { schema: ErrorSchema } } },
    422: { description: "Cannot be sent as requested", content: { "application/json": { schema: ErrorSchema } } },
  },
});

const getRoute = createRoute({
  method: "get",
  path: "/v1/messages/{id}",
  tags: ["messages"],
  summary: "Message status, per channel",
  security: [{ bearer: [] }],
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: { description: "The message", content: { "application/json": { schema: MessageSchema } } },
    ...errors,
    404: { description: "Not found", content: { "application/json": { schema: ErrorSchema } } },
  },
});

const uploadRoute = createRoute({
  method: "post",
  path: "/v1/attachments",
  tags: ["attachments"],
  summary: "Upload an attachment (multipart) or have RelayBoss fetch it from a URL",
  security: [{ bearer: [] }],
  request: {
    body: {
      required: true,
      content: {
        "multipart/form-data": {
          schema: z.object({ file: z.any().openapi({ type: "string", format: "binary" }) }),
        },
        "application/json": {
          schema: z.object({ url: z.url(), filename: z.string().max(200).optional() }),
        },
      },
    },
  },
  responses: {
    201: { description: "Stored", content: { "application/json": { schema: AttachmentSchema } } },
    ...errors,
    413: { description: "Too large", content: { "application/json": { schema: ErrorSchema } } },
  },
});

export function v1Routes(deps: Deps) {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result) => {
      if (!result.success) {
        throw new ApiError(400, "invalid_request", "request validation failed", z.treeifyError(result.error));
      }
    },
  });

  app.use("/v1/*", appAuth(deps));
  // Scope checks run as middleware so they come before the route's body/param validators (403, not 400).
  app.on("POST", "/v1/messages", requireApiScope("messages:send"));
  app.on("GET", "/v1/messages/:id", requireApiScope("messages:read"));
  app.on("POST", "/v1/attachments", requireApiScope("attachments:write"));

  app.openapi(sendRoute, async (c) => {
    const body = c.req.valid("json");
    const headers = c.req.valid("header");
    const { view, created } = await createMessage(
      deps,
      c.var.app,
      { ...body, idempotencyKey: headers["idempotency-key"] },
      { allowedChannels: c.var.apiKey.allowedChannels, apiKeyId: c.var.apiKey.id },
    );
    return created ? c.json(view, 202) : c.json(view, 200);
  });

  app.openapi(getRoute, async (c) => {
    const { id } = c.req.valid("param");
    const full = await getMessage(deps, id, c.var.app.id);
    if (!full) throw new ApiError(404, "not_found", "message not found");
    return c.json(messageView(full.message, full.deliveries), 200);
  });

  app.openapi(uploadRoute, async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    let file: { data: Uint8Array; contentType: string; filename: string };
    if (contentType.includes("application/json")) {
      const { url, filename } = (await c.req.json()) as { url: string; filename?: string };
      try {
        const fetched = await fetchAttachment(url, {
          allowedHosts: parseAllowedHosts(deps.config.ATTACHMENT_URL_ALLOWED_HOSTS),
          maxBytes: deps.config.ATTACHMENT_MAX_BYTES,
        });
        file = { ...fetched, filename: filename ?? fetched.filename };
      } catch (err) {
        if (err instanceof UrlFetchError) {
          throw new ApiError(err.status === 413 ? 413 : err.status === 502 ? 502 : 400, "fetch_failed", err.message);
        }
        throw err;
      }
    } else {
      const form = await c.req.parseBody();
      const f = form.file;
      if (!(f instanceof File)) throw new ApiError(400, "invalid_request", "multipart field 'file' is required");
      if (f.size > deps.config.ATTACHMENT_MAX_BYTES) throw new ApiError(413, "too_large", "attachment too large");
      file = { data: new Uint8Array(await f.arrayBuffer()), contentType: f.type || "application/octet-stream", filename: f.name };
    }
    const row = await storeAttachment(deps, { appId: c.var.app.id, ...file });
    return c.json(
      {
        id: row.id,
        filename: row.filename,
        content_type: row.contentType,
        size: row.size,
        sha256: row.sha256,
        expires_at: row.expiresAt.toISOString(),
      },
      201,
    );
  });

  app.openAPIRegistry.registerComponent("securitySchemes", "bearer", {
    type: "http",
    scheme: "bearer",
    description: "App API key (rb_<app>_...). Scopes: messages:send, messages:read, attachments:write.",
  });

  return app;
}

export const OPENAPI_INFO = {
  openapi: "3.1.0",
  info: {
    title: "RelayBoss API",
    version: "0.1.0",
    description: "Send WhatsApp, SMS and email notifications through one API.",
    license: { name: "Apache-2.0", identifier: "Apache-2.0" },
  },
};
