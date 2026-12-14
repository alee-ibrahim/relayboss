import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { ADDRESS_CHANNELS, CHANNELS, MESSAGE_STATUSES } from "@relayboss/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { DISPLAY_STATUSES } from "../admin/schemas";
import { apps } from "../db/schema";
import type { Deps } from "../deps";
import { audit, bearer, isAdminToken, verifyAdminToken, type AdminPrincipal } from "../lib/auth";
import { ApiError, problemResponse } from "../lib/errors";
import { hasScope, type AdminScope } from "../lib/scopes";
import { listAppsWithSenders } from "../services/admin";
import { addOptOut, listOptOutsForAdmin, removeOptOut } from "../services/opt-outs";
import { getAnalyticsSummary } from "../services/analytics";
import { createContact, deleteContact, getContact, listContacts, setWhatsappConfirmed, updateContact } from "../services/contacts";
import { getCostSummary } from "../services/cost-analytics";
import { getMessageLogDetail, listMessages } from "../services/message-log";
import { EmailLayoutBody } from "../routes/v1";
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

/** Every MCP tool. Each needs one admin scope; tools the token lacks are not offered. */
export function mcpTools(deps: Deps): McpTool[] {
  return [
    tool({
      name: "search_messages",
      title: "Search messages",
      description:
        "Search the message log (newest first) by app, channel, status, subject/text and date range, or find one recipient, " +
        "message id or idempotency key. Each item has per-channel delivery badges. Page with next_cursor.",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({
        app: z.string().max(32).optional().describe("App id"),
        channel: z.enum(CHANNELS).optional().describe("Only messages with a delivery on this channel"),
        status: z.enum(MESSAGE_STATUSES).optional().describe("Message status"),
        delivery_status: z.enum(DISPLAY_STATUSES).optional().describe("Only messages with a delivery in this state, e.g. failed or fallback"),
        search: z.string().trim().min(2).max(200).optional().describe("Words in the subject or text (case-insensitive)"),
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
        "status history (events), raw provider responses, the content the app sent, senders, attachments and the API key used.",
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
        "WhatsApp-to-SMS fallback rate, top apps, and failures by reason, for a date range (default: last 30 days). " +
        "`cost` (display currency): cost over time by channel, by app and sender, cost per message and per delivered " +
        "message, month to date / previous month / projection to month end, and the SMS balance (credits left): the account burn rate of " +
        "every system sharing the provider account (7-day trend of the hourly balance samples, top-ups left out) with days left, " +
        "RelayBoss's own credits a day and its share of the burn, and the balance history (30 days).",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({
        from: z.iso.datetime({ offset: true }).optional().describe("Start (ISO 8601). Default: 30 days before `to`"),
        to: z.iso.datetime({ offset: true }).optional().describe("End (ISO 8601). Default: now"),
        app: z.string().max(32).optional().describe("Only this app"),
        tz: z.string().max(64).optional().describe("IANA time zone for the time buckets. Default UTC"),
      }),
      run: async (args) => {
        const [summary, cost] = await Promise.all([getAnalyticsSummary(deps, args), getCostSummary(deps, args)]);
        return { ...summary, cost };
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
      name: "list_contacts",
      title: "List contacts",
      description:
        "The address book, A-Z by name: name, phone, email, organisation, notes, Entra object id, the last WhatsApp lookup of " +
        "the number and whether an admin marked it WhatsApp confirmed (no missing-receipt backup SMS). Filter by q (name, " +
        "organisation, email or digits of the number), whatsapp_confirmed, on_whatsapp or entra_oid.",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({
        q: z.string().trim().max(200).optional().describe("Name, organisation or email (substring), or digits of the phone number"),
        whatsapp_confirmed: z.boolean().optional(),
        on_whatsapp: z.boolean().optional(),
        entra_oid: z.string().trim().max(64).optional().describe("Only the contact with this Entra object id"),
        limit: z.number().int().min(1).max(500).default(100),
      }),
      run: async (args) => listContacts(deps, args),
    }),
    tool({
      name: "get_contact",
      title: "Get contact",
      description: "One contact by id, with its opt-outs (every app and channel) and the latest 10 messages to its phone or email.",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({ id: z.uuid() }),
      run: async ({ id }) => getContact(deps, id),
    }),
    tool({
      name: "create_contact",
      title: "Create contact",
      description:
        "Add a contact: a name and a phone number, an email address or both (normalised; each can belong to one contact only). " +
        "Organisation, notes and the person's Entra object id (a GUID, unique; apps can then send with to.user) are optional.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({
        name: z.string().trim().min(1).max(200),
        phone: z.string().max(32).optional(),
        email: z.string().max(254).optional(),
        organisation: z.string().max(200).optional(),
        notes: z.string().max(2000).optional(),
        entra_oid: z.string().max(64).optional(),
      }),
      run: async (args, who) => createContact(deps, args, who.name ?? who.sub),
    }),
    tool({
      name: "update_contact",
      title: "Update contact",
      description:
        "Change a contact by id. Fields left out stay as they are; an empty string clears phone, email, organisation, notes or entra_oid " +
        "(a contact keeps a phone or an email). A new phone number unticks WhatsApp confirmed; use set_whatsapp_confirmed to tick it.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({
        id: z.uuid(),
        name: z.string().trim().min(1).max(200).optional(),
        phone: z.string().max(32).optional(),
        email: z.string().max(254).optional(),
        organisation: z.string().max(200).optional(),
        notes: z.string().max(2000).optional(),
        entra_oid: z.string().max(64).optional(),
      }),
      run: async ({ id, ...patch }, who) => updateContact(deps, id, patch, who.name ?? who.sub),
    }),
    tool({
      name: "delete_contact",
      title: "Delete contact",
      description:
        "Delete a contact by id. Only on a person's explicit request. Opt-outs of its number and address stay; " +
        "WhatsApp confirmed is lost, so the number gets backup SMS again.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({ id: z.uuid() }),
      run: async ({ id }) => deleteContact(deps, id),
    }),
    tool({
      name: "set_whatsapp_confirmed",
      title: "Set WhatsApp confirmed",
      description:
        "Tick or untick WhatsApp confirmed on the contact with this phone number (ticking a number no contact has adds an " +
        "unnamed contact). Only on a person's explicit request: when ticked, WhatsApp messages the server accepted get no " +
        "backup SMS if no delivery receipt arrives (also those already waiting). Failed WhatsApp sends and numbers not on " +
        "WhatsApp still fall back to SMS.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({ phone: z.string().min(3).max(32), confirmed: z.boolean() }),
      run: async ({ phone, confirmed }, who) => setWhatsappConfirmed(deps, phone, confirmed, who.name ?? who.sub),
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
      name: "list_opt_outs",
      title: "List opt-outs",
      description:
        "Recipient opt-outs, newest first. Each has app (null = every app) with app_name, channel (null = every channel) " +
        "and contact ({id, name, organisation} of the contact with that number or address, or null). " +
        "Filter by app, global (only every-app ones), channel (opt-outs that block it), kind or q (number or address " +
        "substring, contact name, or the number's digits).",
      scope: "admin:read",
      readOnly: true,
      inputSchema: z.object({
        app: z.string().max(32).optional(),
        global: z.boolean().optional(),
        channel: z.enum(ADDRESS_CHANNELS).optional(),
        kind: z.enum(["phone", "email"]).optional(),
        q: z.string().max(200).optional(),
      }),
      run: async (f) => ({ items: await listOptOutsForAdmin(deps, { ...f, limit: 200 }) }),
    }),
    tool({
      name: "add_opt_out",
      title: "Add opt-out",
      description:
        "Stop messages to a phone number or email address: from one app (app) or every app (leave app out), on one " +
        "channel (channel: whatsapp or sms for a phone) or every channel (leave channel out).",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({
        kind: z.enum(["phone", "email"]),
        value: z.string().min(3).max(200),
        app: z.string().max(32).optional(),
        channel: z.enum(ADDRESS_CHANNELS).optional(),
        reason: z.string().max(500).optional(),
      }),
      run: async ({ kind, value, app, channel, reason }) =>
        (await addOptOut(deps, { kind, value, appId: app ?? null, channel: channel ?? null, reason, source: "admin" })).optOut,
    }),
    tool({
      name: "remove_opt_out",
      title: "Remove opt-out",
      description:
        "Allow messages to a phone number or email address again. Removes the opt-out with exactly this scope " +
        "(app and channel as given; left out = every app / every channel).",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({
        kind: z.enum(["phone", "email"]),
        value: z.string().min(3).max(200),
        app: z.string().max(32).optional(),
        channel: z.enum(ADDRESS_CHANNELS).optional(),
      }),
      run: async ({ kind, value, app, channel }) => removeOptOut(deps, kind, value, { appId: app ?? null, channel: channel ?? null }),
    }),
    tool({
      name: "send_test_message",
      title: "Send test message",
      description:
        "Send a real message through RelayBoss as an app (same routing, senders and opt-outs as the API). " +
        "Use a test recipient.",
      scope: "admin:write",
      readOnly: false,
      inputSchema: z.object({
        app: z.string().min(1).max(32),
        to: z.object({
          phone: z.string().min(3).max(32).optional(),
          email: z.email().optional(),
          user: z.string().max(64).optional().describe("Entra object id: sends to that contact's phone and email"),
        }),
        content: z.object({
          subject: z.string().min(1).max(300).optional(),
          text: z.string().min(1).max(10_000),
          html: z.string().max(200_000).optional(),
          markdown: z.string().max(50_000).optional(),
          sms: z.string().min(1).max(2_000).optional(),
          whatsapp: z.string().min(1).max(4_096).optional(),
          email: z.object({ layout: z.union([EmailLayoutBody, z.literal(false)]).optional() }).optional(),
        }),
        channels: z.union([z.literal("auto"), z.array(z.enum(CHANNELS)).min(1).max(4)]).default("auto"),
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
