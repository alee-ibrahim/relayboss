import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Deps } from "../deps";
import type { AdminEnv } from "../lib/auth";
import { ApiError } from "../lib/errors";
import { problemResponse } from "../lib/problem-schema";
import { zodHook } from "../lib/validate";
import { getBreakdown, getChannelStats, getVolume } from "../services/analytics";
import { getRatesView, recalculateEstimates, resetRates, saveRates } from "../services/cost";
import { contactEntraOid, createContact, deleteContact, getContact, listContacts, setWhatsappConfirmed, updateContact } from "../services/contacts";
import { costMonthCsv, getCostSummary } from "../services/cost-analytics";
import { getMessageLogDetail, listMessages } from "../services/message-log";
import { listInbox } from "../services/notifications";
import { listOptOutsForAdmin } from "../services/opt-outs";
import { listDevices, removeDevice } from "../services/push";
import {
  AdminInboxQuery,
  AdminInboxSchema,
  AdminPushDeviceListSchema,
  AdminPushDeviceSchema,
  AnalyticsQuery,
  BreakdownSchema,
  ChannelStatsSchema,
  ContactConfirmInput,
  ContactCreateInput,
  ContactDetailSchema,
  ContactListQuery,
  ContactListSchema,
  ContactSchema,
  ContactUpdateInput,
  CostExportQuery,
  CostRatesSchema,
  CostRatesViewSchema,
  CostSummarySchema,
  RecalculateInput,
  RecalculateResultSchema,
  MessageDetailSchema,
  MessageListQuery,
  MessageListSchema,
  OptOutListQuery,
  OptOutListSchema,
  VolumeSchema,
} from "./schemas";

const json = <T extends z.ZodType>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });

const errors = {
  400: problemResponse("Invalid request", [["validation_failed", "query.limit: Must be at most 100."]]),
  401: problemResponse("Not signed in, or an invalid admin token", [["unauthorized", "invalid, revoked or expired admin token"]]),
  403: problemResponse("The admin token lacks admin:read", [["insufficient_scope", "This key or token lacks the \"admin:read\" scope.", { required_scope: "admin:read" }]]),
};

const security = [{ adminToken: [] }];

const adminName = (a: { name?: string | null; sub: string }) => a.name ?? a.sub;

const listRoute = createRoute({
  method: "get",
  path: "/messages",
  tags: ["admin"],
  summary: "Message log (newest first, cursor-paged)",
  security,
  request: { query: MessageListQuery },
  responses: { 200: json(MessageListSchema, "A page of messages"), ...errors },
});

const detailRoute = createRoute({
  method: "get",
  path: "/messages/{id}",
  tags: ["admin"],
  summary: "One message: deliveries, content as sent, status history, request metadata",
  security,
  request: { params: z.object({ id: z.uuid() }) },
  responses: { 200: json(MessageDetailSchema, "The message"), ...errors, 404: problemResponse("Not found", [["not_found", "message not found"]]) },
});

const volumeRoute = createRoute({
  method: "get",
  path: "/analytics/volume",
  tags: ["admin"],
  summary: "Deliveries over time, by channel",
  security,
  request: { query: AnalyticsQuery },
  responses: { 200: json(VolumeSchema, "Time series"), ...errors },
});

const channelsRoute = createRoute({
  method: "get",
  path: "/analytics/channels",
  tags: ["admin"],
  summary: "Delivery, failure and WhatsApp-to-SMS fallback rates and time to deliver, per channel",
  security,
  request: { query: AnalyticsQuery },
  responses: { 200: json(ChannelStatsSchema, "Per-channel statistics"), ...errors },
});

const breakdownRoute = createRoute({
  method: "get",
  path: "/analytics/breakdown",
  tags: ["admin"],
  summary: "Message totals, top apps, failures by reason",
  security,
  request: { query: AnalyticsQuery },
  responses: { 200: json(BreakdownSchema, "Breakdown"), ...errors },
});

const costRoute = createRoute({
  method: "get",
  path: "/analytics/cost",
  tags: ["admin"],
  summary: "Cost over time by channel, by app and sender, per message, month to date with projection, SMS balance burn",
  security,
  request: { query: AnalyticsQuery },
  responses: { 200: json(CostSummarySchema, "Cost analytics in the display currency"), ...errors },
});

const costExportRoute = createRoute({
  method: "get",
  path: "/analytics/cost/export.csv",
  tags: ["admin"],
  summary: "Monthly cost per app as CSV (for billing)",
  security,
  request: { query: CostExportQuery },
  responses: {
    200: { description: "CSV: one row per app plus a TOTAL row, costs in the display currency", content: { "text/csv": { schema: z.string() } } },
    ...errors,
  },
});

const writeErrors = {
  ...errors,
  403: problemResponse("The admin token lacks admin:write", [["insufficient_scope", "This key or token lacks the \"admin:write\" scope.", { required_scope: "admin:write" }]]),
};

const ratesRoute = createRoute({
  method: "get",
  path: "/settings/cost-rates",
  tags: ["admin"],
  summary: "Cost rate table in effect, and the environment defaults",
  security,
  responses: { 200: json(CostRatesViewSchema, "Rates"), ...errors },
});

const putRatesRoute = createRoute({
  method: "put",
  path: "/settings/cost-rates",
  tags: ["admin"],
  summary: "Change the cost rates (new deliveries only; recorded costs change only on recalculation)",
  security,
  request: { body: { content: { "application/json": { schema: CostRatesSchema } }, required: true } },
  responses: { 200: json(CostRatesViewSchema, "Rates"), ...writeErrors },
});

const resetRatesRoute = createRoute({
  method: "delete",
  path: "/settings/cost-rates",
  tags: ["admin"],
  summary: "Go back to the COST_* environment defaults",
  security,
  responses: { 200: json(CostRatesViewSchema, "Rates"), ...writeErrors },
});

const recalcRoute = createRoute({
  method: "post",
  path: "/costs/recalculate",
  tags: ["admin"],
  summary: "Re-price estimated costs with the current rates (whole calendar months); provider-reported costs are kept",
  security,
  request: { body: { content: { "application/json": { schema: RecalculateInput } }, required: false } },
  responses: { 200: json(RecalculateResultSchema, "What changed"), ...writeErrors },
});

const contactsRoute = createRoute({
  method: "get",
  path: "/contacts",
  tags: ["admin"],
  summary: "Contacts (address book): name, phone, email, organisation, notes, Entra object id, WhatsApp lookup and WhatsApp confirmed; A-Z by name",
  security,
  request: { query: ContactListQuery },
  responses: { 200: json(ContactListSchema, "Contacts"), ...errors },
});

const optOutsRoute = createRoute({
  method: "get",
  path: "/opt-outs",
  tags: ["admin"],
  summary: "Opt-outs, newest first, with the app's display name and the contact that has the number or address (if any)",
  security,
  request: { query: OptOutListQuery },
  responses: { 200: json(OptOutListSchema, "Opt-outs"), ...errors },
});

const contactNotFound = problemResponse("Unknown contact", [["not_found", "contact not found"]]);
const contactConflict = problemResponse("Another contact has this phone number, email address or Entra object id", [
  ["contact_exists", "Alex Morgan already has this phone number.", { contact_id: "6f1c2b9e-0000-4000-8000-000000000001" }],
]);
const contactInvalid = problemResponse("Invalid phone number, email address or Entra object id, or neither phone nor email given", [["invalid_value", "Not a valid phone number."]]);
const contactId = z.object({ id: z.uuid() });

const contactRoute = createRoute({
  method: "get",
  path: "/contacts/{id}",
  tags: ["admin"],
  summary: "One contact with its opt-outs (every app and channel) and the latest messages to it",
  security,
  request: { params: contactId },
  responses: { 200: json(ContactDetailSchema, "The contact"), ...errors, 404: contactNotFound },
});

const createContactRoute = createRoute({
  method: "post",
  path: "/contacts",
  tags: ["admin"],
  summary: "Add a contact (name, and a phone number, an email address or both)",
  security,
  request: { body: { content: { "application/json": { schema: ContactCreateInput } }, required: true } },
  responses: { 201: json(ContactSchema, "The new contact"), ...writeErrors, 409: contactConflict, 422: contactInvalid },
});

const updateContactRoute = createRoute({
  method: "patch",
  path: "/contacts/{id}",
  tags: ["admin"],
  summary: "Change a contact; fields left out stay as they are",
  security,
  request: { params: contactId, body: { content: { "application/json": { schema: ContactUpdateInput } }, required: true } },
  responses: { 200: json(ContactSchema, "The contact"), ...writeErrors, 404: contactNotFound, 409: contactConflict, 422: contactInvalid },
});

const deleteContactRoute = createRoute({
  method: "delete",
  path: "/contacts/{id}",
  tags: ["admin"],
  summary: "Delete a contact. Opt-outs of its number and address stay; WhatsApp confirmed goes with it",
  security,
  request: { params: contactId },
  responses: { 200: json(ContactSchema, "The deleted contact"), ...writeErrors, 404: contactNotFound },
});

const confirmContactRoute = createRoute({
  method: "put",
  path: "/contacts/{phone}/whatsapp-confirmed",
  tags: ["admin"],
  summary:
    "Tick or untick WhatsApp confirmed by phone number (ticking a number no contact has adds an unnamed contact). When ticked, " +
    "WhatsApp messages the server accepted get no missing-receipt backup SMS (also those already waiting). Failed sends and " +
    "numbers not on WhatsApp still fall back to SMS",
  security,
  request: {
    params: z.object({ phone: z.string().min(3).max(32) }),
    body: { content: { "application/json": { schema: ContactConfirmInput } }, required: true },
  },
  responses: {
    200: json(ContactSchema, "The contact"),
    ...writeErrors,
    404: problemResponse("No contact has this number (unticking)", [["not_found", "no contact has this phone number"]]),
  },
});

const contactDevicesRoute = createRoute({
  method: "get",
  path: "/contacts/{id}/devices",
  tags: ["admin"],
  summary: "The contact's push devices (by its Entra object id), most recently seen first; empty without an Entra object id",
  security,
  request: { params: contactId },
  responses: { 200: json(AdminPushDeviceListSchema, "Devices"), ...errors, 404: contactNotFound },
});

const removeContactDeviceRoute = createRoute({
  method: "delete",
  path: "/contacts/{id}/devices/{deviceId}",
  tags: ["admin"],
  summary: "Remove one of the contact's push devices (it gets no more pushes until the app registers it again)",
  security,
  request: { params: contactId.extend({ deviceId: z.uuid() }) },
  responses: {
    200: json(AdminPushDeviceSchema, "The removed device"),
    ...writeErrors,
    404: problemResponse("Unknown contact, or not one of its devices", [["not_found", "device not found"]]),
  },
});

const contactInboxRoute = createRoute({
  method: "get",
  path: "/contacts/{id}/inbox",
  tags: ["admin"],
  summary: "The contact's notification inbox (by its Entra object id), newest first, cursor-paged; read only (nothing is marked read)",
  security,
  request: { params: contactId, query: AdminInboxQuery },
  responses: { 200: json(AdminInboxSchema, "A page of the inbox"), ...errors, 404: contactNotFound },
});

/**
 * Documented admin endpoints (message log, analytics, cost rates), documented in /openapi.json under "admin".
 * Mounted inside adminRoutes, so they share its authentication: a signed-in admin or an admin token with admin:read.
 */
export function adminReadRoutes(deps: Deps) {
  const app = new OpenAPIHono<AdminEnv>({
    defaultHook: zodHook,
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "adminToken", {
    type: "http",
    scheme: "bearer",
    description: "Admin token (rba_...) with admin:read, or an OIDC access token of a signed-in administrator. Base path /admin/api.",
  });

  return app
    .openapi(listRoute, async (c) => c.json(await listMessages(deps, c.req.valid("query")), 200))
    .openapi(detailRoute, async (c) => {
      const detail = await getMessageLogDetail(deps, c.req.valid("param").id);
      if (!detail) throw new ApiError(404, "not_found", "message not found");
      return c.json(detail, 200);
    })
    .openapi(volumeRoute, async (c) => c.json(await getVolume(deps, c.req.valid("query")), 200))
    .openapi(channelsRoute, async (c) => c.json(await getChannelStats(deps, c.req.valid("query")), 200))
    .openapi(breakdownRoute, async (c) => c.json(await getBreakdown(deps, c.req.valid("query")), 200))
    .openapi(costRoute, async (c) => c.json(await getCostSummary(deps, c.req.valid("query")), 200))
    .openapi(costExportRoute, async (c) => {
      const { filename, csv } = await costMonthCsv(deps, c.req.valid("query"));
      return c.body(csv, 200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "private, no-store",
      });
    })
    .openapi(ratesRoute, async (c) => c.json(await getRatesView(deps), 200))
    .openapi(putRatesRoute, async (c) => c.json(await saveRates(deps, c.req.valid("json"), c.var.admin.name ?? c.var.admin.sub), 200))
    .openapi(resetRatesRoute, async (c) => c.json(await resetRates(deps), 200))
    .openapi(recalcRoute, async (c) => {
      const body = c.req.valid("json") ?? {};
      return c.json(await recalculateEstimates(deps, body), 200);
    })
    .openapi(optOutsRoute, async (c) => {
      const q = c.req.valid("query");
      return c.json({ items: await listOptOutsForAdmin(deps, { ...q, global: q.global === "true", q: q.q || undefined }) }, 200);
    })
    .openapi(contactsRoute, async (c) => c.json(await listContacts(deps, c.req.valid("query")), 200))
    .openapi(contactRoute, async (c) => c.json(await getContact(deps, c.req.valid("param").id), 200))
    .openapi(contactDevicesRoute, async (c) => {
      const oid = await contactEntraOid(deps, c.req.valid("param").id);
      return c.json({ items: oid ? await listDevices(deps, oid) : [] }, 200);
    })
    .openapi(removeContactDeviceRoute, async (c) => {
      const { id, deviceId } = c.req.valid("param");
      const oid = await contactEntraOid(deps, id);
      const owned = oid ? (await listDevices(deps, oid)).some((d) => d.id === deviceId) : false;
      const removed = owned ? await removeDevice(deps, deviceId) : null;
      if (!removed) throw new ApiError(404, "not_found", "device not found");
      c.set("auditDetail", { contact: id, removedDevice: removed.id, label: removed.label, pushService: removed.push_service });
      return c.json(removed, 200);
    })
    .openapi(contactInboxRoute, async (c) => {
      const oid = await contactEntraOid(deps, c.req.valid("param").id);
      const q = c.req.valid("query");
      if (!oid) return c.json({ items: [], unread_count: 0, next_cursor: null }, 200);
      return c.json(await listInbox(deps, { user: oid, limit: q.limit, cursor: q.cursor }), 200);
    })
    .openapi(createContactRoute, async (c) => {
      const contact = await createContact(deps, c.req.valid("json"), adminName(c.var.admin));
      c.set("auditDetail", { contact: contact.id, created: true });
      return c.json(contact, 201);
    })
    .openapi(updateContactRoute, async (c) => {
      const body = c.req.valid("json");
      const contact = await updateContact(deps, c.req.valid("param").id, body, adminName(c.var.admin));
      c.set("auditDetail", { contact: contact.id, fields: Object.keys(body), whatsapp_confirmed: body.whatsapp_confirmed });
      return c.json(contact, 200);
    })
    .openapi(deleteContactRoute, async (c) => {
      const contact = await deleteContact(deps, c.req.valid("param").id);
      c.set("auditDetail", { contact: contact.id, deleted: true });
      return c.json(contact, 200);
    })
    .openapi(confirmContactRoute, async (c) => {
      const { phone } = c.req.valid("param");
      const { confirmed } = c.req.valid("json");
      const contact = await setWhatsappConfirmed(deps, phone, confirmed, adminName(c.var.admin));
      c.set("auditDetail", { contact: contact.id, whatsapp_confirmed: confirmed });
      return c.json(contact, 200);
    });
}
