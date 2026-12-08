import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { CHANNELS, LANGS, MESSAGE_STATUSES } from "@relayboss/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { variantSchema } from "../admin/routes";
import { DISPLAY_STATUSES } from "../admin/schemas";
import { apps } from "../db/schema";
import type { Deps } from "../deps";
import { audit, bearer, isAdminToken, verifyAdminToken, type AdminPrincipal } from "../lib/auth";
import { ApiError, problemResponse } from "../lib/errors";
import { hasScope, type AdminScope } from "../lib/scopes";
import { addOptOut, findTemplate, listAppsWithSenders, listTemplates, removeOptOut, updateTemplate, upsertVariant } from "../services/admin";
import { getAnalyticsSummary } from "../services/analytics";
import { getMessageLogDetail, listMessages } from "../services/message-log";
import { createMessage } from "../services/messages";
import { getWhatsappStatus } from "../services/whatsapp-connection";

export interface McpTool {
  name: string;
  title: string;
  description: string;
  scope: AdminScope;
  readOnly: boolean;
  inputSchema: z.ZodObject;
  run(args: unknown, who: AdminPrincipal): Promise<unknown>;
}

function tool<S extends z.ZodObject>(def: Omit<McpTool, "run" | "inputSchema"> & {
  inputSchema: S;
  run(args: z.infer<S>, who: AdminPrincipal): Promise<unknown>;
}): McpTool {
  return { ...def, run: (args, who) => def.run(def.inputSchema.parse(args), who) };
}

const templateRef = z.string().min(1).max(200).describe("Template id (uuid) or key, e.g. helpdesk.ticket_updated");

/** Every MCP tool. Each needs one admin scope; tools the token lacks are not offered. */
export function mcpTools(deps: Deps): McpTool[] {
  return [
    tool({
      name: "search_messages",
      title: "Search messages",
      description:
        "Search the message log (newest first) by app, channel, status, template and date range, or find one recipient, " +
        "message id or idempotency key. Each item has per-channel delivery badges. Page with next_cursor.",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({
        app: z.string().max(32).optional().describe("App id"),
        channel: z.enum(CHANNELS).optional().describe("Only messages with a delivery on this channel"),
        status: z.enum(MESSAGE_STATUSES).optional().describe("Message status"),
        delivery_status: z.enum(DISPLAY_STATUSES).optional().describe("Only messages with a delivery in this state, e.g. failed or fallback"),
        template: z.string().max(200).optional().describe("Exact template key"),
        from: z.iso.datetime({ offset: true }).optional().describe("Created at or after (ISO 8601)"),
        to: z.iso.datetime({ offset: true }).optional().describe("Created before (ISO 8601)"),
        q: z.string().trim().max(200).optional().describe("Exact message id, phone number, email address or idempotency key"),
        cursor: z.string().max(200).optional().describe("next_cursor from the previous page"),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      run: async (args) => listMessages(deps, args),
    }),
    tool({
      name: "get_message",
      title: "Get message",
      description:
        "One message: per-channel deliveries with the content as sent (email subject/HTML, SMS and WhatsApp text), " +
        "status history (events), raw provider responses, vars, senders, attachments and the API key used.",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({ id: z.uuid() }),
      run: async ({ id }) => {
        const m = await getMessageLogDetail(deps, id);
        if (!m) throw new ApiError(404, "not_found", "message not found");
        return m;
      },
    }),
    tool({
      name: "analytics_summary",
      title: "Analytics summary",
      description:
        "Totals, deliveries over time by channel, delivery/failure rates and median time to deliver per channel, " +
        "WhatsApp-to-SMS fallback rate, top apps and templates, and failures by reason, for a date range (default: last 30 days).",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({
        from: z.iso.datetime({ offset: true }).optional().describe("Start (ISO 8601). Default: 30 days before `to`"),
        to: z.iso.datetime({ offset: true }).optional().describe("End (ISO 8601). Default: now"),
        app: z.string().max(32).optional().describe("Only this app"),
        tz: z.string().max(64).optional().describe("IANA time zone for the time buckets. Default UTC"),
      }),
      run: async (args) => getAnalyticsSummary(deps, args),
    }),
    tool({
      name: "list_templates",
      title: "List templates",
      description: "Templates with their WhatsApp/SMS/email variants per language, variables and pinned senders.",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({ app: z.string().max(32).optional().describe("Only this app's templates") }),
      run: async ({ app }) => ({ items: await listTemplates(deps, { app }) }),
    }),
    tool({
      name: "get_template",
      title: "Get template",
      description: "One template with all variants.",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({ template: templateRef }),
      run: async ({ template }) => {
        const t = await findTemplate(deps, template);
        if (!t) throw new ApiError(404, "not_found", "template not found");
        return t;
      },
    }),
    tool({
      name: "update_template",
      title: "Update template",
      description:
        "Change a template's description or pinned senders, and create or replace variants (one per channel and language). " +
        "Variables are written as {{name}}.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({
        template: templateRef,
        description: z.string().max(500).optional(),
        emailSender: z.string().max(320).nullable().optional().describe("Pinned email from-address (one of the app's senders), null to unpin"),
        smsSender: z.string().max(11).nullable().optional().describe("Pinned SMS sender ID (one of the app's senders), null to unpin"),
        variants: z.array(variantSchema).max(6).optional(),
      }),
      run: async ({ template, variants, ...patch }) => {
        const t = await findTemplate(deps, template);
        if (!t) throw new ApiError(404, "not_found", "template not found");
        if (patch.description !== undefined || patch.emailSender !== undefined || patch.smsSender !== undefined) {
          await updateTemplate(deps, t.id, patch);
        }
        for (const v of variants ?? []) await upsertVariant(deps, t.id, v);
        return findTemplate(deps, t.id);
      },
    }),
    tool({
      name: "list_apps",
      title: "List apps and senders",
      description: "Calling apps with their settings and senders (email from-addresses, SMS sender IDs, WhatsApp sender).",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({}),
      run: async () => ({
        // API key details stay out of agent hands.
        items: (await listAppsWithSenders(deps)).map((a) => ({ ...a, keys: undefined })),
      }),
    }),
    tool({
      name: "whatsapp_status",
      title: "WhatsApp connection status",
      description:
        "WhatsApp provider connection: live state of the configured instance and, for Evolution, the recorded state of " +
        "every instance (open / connecting / close, close reason such as logged_out, since when, and down_since while " +
        "an incident lasts). While an instance is down, auto routing sends SMS instead.",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({}),
      run: async () => getWhatsappStatus(deps),
    }),
    tool({
      name: "add_opt_out",
      title: "Add opt-out",
      description: "Stop all messages to a phone number or email address.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({
        kind: z.enum(["phone", "email"]),
        value: z.string().min(3).max(200),
        reason: z.string().max(500).optional(),
      }),
      run: async ({ kind, value, reason }) => addOptOut(deps, kind, value, reason),
    }),
    tool({
      name: "remove_opt_out",
      title: "Remove opt-out",
      description: "Allow messages to a phone number or email address again.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({ kind: z.enum(["phone", "email"]), value: z.string().min(3).max(200) }),
      run: async ({ kind, value }) => removeOptOut(deps, kind, value),
    }),
    tool({
      name: "send_test_message",
      title: "Send test message",
      description:
        "Send a real message through RelayBoss as an app (same routing, templates, senders and opt-outs as the API). " +
        "Use a test recipient.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({
        app: z.string().min(1).max(32),
        template: z.string().regex(/^[a-z0-9_-]+\.[a-z0-9_.-]+$/),
        lang: z.enum(LANGS).default("en"),
        to: z.object({ phone: z.string().min(3).max(32).optional(), email: z.email().optional() }),
        vars: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).default({}),
        channels: z.union([z.literal("auto"), z.array(z.enum(CHANNELS)).min(1).max(3)]).default("auto"),
        from: z.object({ email: z.string().max(320).optional(), sms: z.string().max(11).optional() }).optional(),
      }),
      run: async ({ app: appId, ...input }, who) => {
        const [app] = await deps.db.select().from(apps).where(eq(apps.id, appId));
        if (!app) throw new ApiError(404, "not_found", "app not found");
        if (app.disabled) throw new ApiError(422, "app_disabled", "app is disabled");
        const { view } = await createMessage(
          deps,
          app,
          { ...input, attachments: [] },
          { adminTokenId: who.kind === "token" ? who.sub : null },
        );
        return view;
      },
    }),
  ];
}

export function toolsFor(tools: McpTool[], scopes: readonly string[]): McpTool[] {
  return tools.filter((t) => hasScope(scopes, t.scope));
}

function text(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }], isError };
}

/** Run a tool for a principal: scope check, audit log, errors as tool errors. */
export async function callTool(deps: Pick<Deps, "db">, t: McpTool, args: unknown, who: AdminPrincipal): Promise<CallToolResult> {
  if (!hasScope(who.scopes, t.scope)) return text(`insufficient_scope: requires ${t.scope}`, true);
  try {
    const result = await t.run(args, who);
    await audit(deps, who, `mcp:${t.name}`, { status: 200, detail: { args: args as Record<string, unknown> } });
    return text(result);
  } catch (err) {
    const status = err instanceof ApiError ? err.status : 500;
    await audit(deps, who, `mcp:${t.name}`, { status, detail: { args: args as Record<string, unknown> } });
    if (err instanceof ApiError) return text(err.toProblem(), true);
    if (err instanceof z.ZodError) return text(`invalid_arguments: ${z.prettifyError(err)}`, true);
    console.error(err);
    return text("internal error", true);
  }
}

export function buildMcpServer(deps: Deps, who: AdminPrincipal, tools = mcpTools(deps)): McpServer {
  const server = new McpServer({ name: "relayboss", version: "0.1.0" });
  for (const t of toolsFor(tools, who.scopes)) {
    server.registerTool(
      t.name,
      {
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: { readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: t.name === "send_test_message" },
      },
      (args) => callTool(deps, t, args, who),
    );
  }
  return server;
}

/**
 * Streamable HTTP MCP endpoint (POST /mcp), stateless. Authenticated with admin tokens (rba_...);
 * the token's scopes decide which tools are offered.
 */
export function mcpHandler(deps: Deps) {
  const tools = mcpTools(deps);
  const handler = createMcpHandler(({ authInfo }) => {
    const who = authInfo?.extra?.principal as AdminPrincipal | undefined;
    if (!who) throw new ApiError(401, "unauthorized", "admin token required");
    return buildMcpServer(deps, who, tools);
  });

  return async (request: Request): Promise<Response> => {
    const token = bearer(request.headers.get("authorization"));
    if (!token || !isAdminToken(token)) {
      return problemResponse(new ApiError(401, "unauthorized", "An admin token (rba_...) is required."), null, {
        "www-authenticate": 'Bearer realm="relayboss"',
      });
    }
    let who: AdminPrincipal;
    try {
      who = await verifyAdminToken(deps, token);
    } catch (err) {
      if (err instanceof ApiError) {
        return problemResponse(err, null, { "www-authenticate": 'Bearer error="invalid_token"' });
      }
      throw err;
    }
    return handler.fetch(request, {
      authInfo: { token, clientId: who.sub, scopes: who.scopes, extra: { principal: who } },
    });
  };
}
