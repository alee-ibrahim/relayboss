import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Db } from "../src/db/client";
import {
  contactsByRecipient,
  contactView,
  createContact,
  deleteContact,
  normaliseEntraOid,
  recipientByEntraOid,
  setWhatsappConfirmed,
  updateContact,
} from "../src/services/contacts";
import { testDeps } from "../src/test-deps";

const t0 = new Date("2026-12-07T09:30:00Z");

/** Drizzle stand-in for the contacts service: every select/insert/update/delete takes the next queued result in order. */
function scriptDb(results: unknown[][]) {
  const writes: Array<{ op: string; payload: unknown }> = [];
  const chain = (result: unknown, op: string): unknown => {
    const p: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === "then") return (ok: (v: unknown) => unknown, fail: (e: unknown) => unknown) => Promise.resolve(result).then(ok, fail);
        if (prop === "values" || prop === "set") {
          return (v: unknown) => {
            writes.push({ op, payload: v });
            return p;
          };
        }
        return () => p;
      },
    });
    return p;
  };
  const next = (op: string) => () => chain(results.shift() ?? [], op);
  const db = { select: next("select"), insert: next("insert"), update: next("update"), delete: next("delete") };
  return { db: db as unknown as Db, writes, left: () => results.length };
}

const cid = "6f1c2b9e-0000-4000-8000-0000000000c1";
const row = (over: Record<string, unknown> = {}) => ({
  id: cid,
  name: "Alex Morgan" as string | null,
  phone: "12025550101" as string | null,
  email: null as string | null,
  organisation: null,
  notes: null,
  entraOid: null as string | null,
  whatsappConfirmed: false,
  whatsappConfirmedBy: null as string | null,
  whatsappConfirmedAt: null as Date | null,
  createdBy: "dev",
  createdAt: t0,
  updatedAt: t0,
  ...over,
});
const noLookup = { onWhatsapp: null, provider: null, checkedAt: null };

describe("contact view", () => {
  it("joins the WhatsApp lookup when there is one", () => {
    expect(contactView(row(), noLookup).whatsapp).toBeNull();
    expect(contactView(row(), { onWhatsapp: true, provider: "evolution", checkedAt: t0 }).whatsapp).toEqual({
      on_whatsapp: true,
      provider: "evolution",
      checked_at: t0.toISOString(),
    });
  });
});

describe("createContact", () => {
  it("normalises the phone and email and records who added it", async () => {
    const created = row({ email: "alex@example.com" });
    const s = scriptDb([[], [created], [{ c: created, w: noLookup }]]);
    const c = await createContact(testDeps({ db: s.db }), { name: " Alex Morgan ", phone: "202 555 0101", email: " Alex@Example.com " }, "dev");
    expect(s.writes[0]).toEqual({
      op: "insert",
      payload: expect.objectContaining({
        name: "Alex Morgan",
        phone: "12025550101",
        email: "alex@example.com",
        whatsappConfirmed: false,
        createdBy: "dev",
      }),
    });
    expect(c).toMatchObject({ id: cid, name: "Alex Morgan", phone: "12025550101" });
  });

  it("needs a name and a phone or an email, both valid", async () => {
    const deps = testDeps({ db: scriptDb([]).db });
    await expect(createContact(deps, { name: "  ", phone: "2025550101" }, "dev")).rejects.toMatchObject({ status: 422 });
    await expect(createContact(deps, { name: "Alex" }, "dev")).rejects.toMatchObject({ status: 422, code: "invalid_value" });
    await expect(createContact(deps, { name: "Alex", phone: "call me" }, "dev")).rejects.toMatchObject({ status: 422 });
    await expect(createContact(deps, { name: "Alex", email: "not-an-address" }, "dev")).rejects.toMatchObject({ status: 422 });
    await expect(createContact(deps, { name: "Alex", email: "a@example.com", whatsapp_confirmed: true }, "dev")).rejects.toMatchObject({
      status: 422,
    });
  });

  it("refuses a phone number another contact has", async () => {
    const s = scriptDb([[{ id: "other", name: "Sam", phone: "12025550101", email: null }]]);
    await expect(createContact(testDeps({ db: s.db }), { name: "Alex", phone: "2025550101" }, "dev")).rejects.toMatchObject({
      status: 409,
      code: "contact_exists",
      message: "Sam already has this phone number.",
    });
    expect(s.writes).toEqual([]);
  });
});

describe("updateContact", () => {
  it("unticks WhatsApp confirmed when the number changes", async () => {
    const before = row({ whatsappConfirmed: true, whatsappConfirmedBy: "dev", whatsappConfirmedAt: t0 });
    const s = scriptDb([[{ c: before, w: noLookup }], [], [], [{ c: row({ phone: "12025550102" }), w: noLookup }]]);
    await updateContact(testDeps({ db: s.db }), cid, { phone: "2025550102" }, "ops");
    expect(s.writes).toEqual([
      { op: "update", payload: expect.objectContaining({ phone: "12025550102", whatsappConfirmed: false, whatsappConfirmedBy: "ops" }) },
    ]);
  });

  it("ticks WhatsApp confirmed and keeps fields left out", async () => {
    const s = scriptDb([[{ c: row(), w: noLookup }], [], [{ c: row({ whatsappConfirmed: true }), w: noLookup }]]);
    const c = await updateContact(testDeps({ db: s.db }), cid, { whatsapp_confirmed: true, notes: "  " }, "ops");
    const payload = s.writes[0]!.payload as Record<string, unknown>;
    expect(payload).toMatchObject({ whatsappConfirmed: true, whatsappConfirmedBy: "ops", notes: null });
    expect(payload).not.toHaveProperty("name");
    expect(payload).not.toHaveProperty("phone");
    expect(c.whatsapp_confirmed).toBe(true);
  });

  it("keeps a phone or an email", async () => {
    const s = scriptDb([[{ c: row(), w: noLookup }]]);
    await expect(updateContact(testDeps({ db: s.db }), cid, { phone: "" }, "ops")).rejects.toMatchObject({ status: 422 });
    expect(s.writes).toEqual([]);
  });

  it("404s an unknown contact", async () => {
    await expect(updateContact(testDeps({ db: scriptDb([[]]).db }), cid, { name: "X" }, "ops")).rejects.toMatchObject({ status: 404 });
    await expect(deleteContact(testDeps({ db: scriptDb([[]]).db }), cid)).rejects.toMatchObject({ status: 404 });
  });
});

const oid = "3F1C2B9E-0000-4000-8000-0000000000C1";

describe("Entra object id", () => {
  it("is a GUID, stored lower case; blank clears it", () => {
    expect(normaliseEntraOid(` ${oid} `)).toBe(oid.toLowerCase());
    expect(normaliseEntraOid("")).toBeNull();
    expect(normaliseEntraOid(undefined)).toBeUndefined();
    expect(() => normaliseEntraOid("alex@example.com")).toThrow(expect.objectContaining({ status: 422, code: "invalid_value" }));
  });

  it("is saved on create and shown on the contact", async () => {
    const created = row({ entraOid: oid.toLowerCase() });
    const s = scriptDb([[], [created], [{ c: created, w: noLookup }]]);
    const c = await createContact(testDeps({ db: s.db }), { name: "Alex", phone: "2025550101", entra_oid: oid }, "dev");
    expect(s.writes[0]).toEqual({ op: "insert", payload: expect.objectContaining({ entraOid: oid.toLowerCase() }) });
    expect(c.entra_oid).toBe(oid.toLowerCase());
  });

  it("belongs to one contact only", async () => {
    const s = scriptDb([[{ id: "other", name: "Sam", phone: "12025550102", email: null, entraOid: oid.toLowerCase() }]]);
    await expect(createContact(testDeps({ db: s.db }), { name: "Alex", phone: "2025550101", entra_oid: oid }, "dev")).rejects.toMatchObject({
      status: 409,
      code: "contact_exists",
      message: "Sam already has this Entra object id.",
    });
  });

  it("is cleared on update with an empty string", async () => {
    const before = row({ entraOid: oid.toLowerCase() });
    const s = scriptDb([[{ c: before, w: noLookup }], [], [{ c: row(), w: noLookup }]]);
    await updateContact(testDeps({ db: s.db }), cid, { entra_oid: "" }, "ops");
    expect(s.writes).toEqual([{ op: "update", payload: expect.objectContaining({ entraOid: null }) }]);
  });

  it("resolves a send to.user to the contact's phone and email", async () => {
    const s = scriptDb([[{ phone: "12025550101", email: "alex@example.com" }]]);
    expect(await recipientByEntraOid(testDeps({ db: s.db }), oid)).toEqual({
      oid: oid.toLowerCase(),
      phone: "12025550101",
      email: "alex@example.com",
      found: true,
    });
  });

  it("422s a to.user no contact has, or that is not a GUID", async () => {
    await expect(recipientByEntraOid(testDeps({ db: scriptDb([[]]).db }), oid)).rejects.toMatchObject({ status: 422, code: "unknown_user" });
    await expect(recipientByEntraOid(testDeps({ db: scriptDb([]).db }), "nobody")).rejects.toMatchObject({ status: 422 });
  });
});

describe("setWhatsappConfirmed by phone", () => {
  it("ticks the contact with that number", async () => {
    const s = scriptDb([[row({ whatsappConfirmed: true })], [{ c: row({ whatsappConfirmed: true }), w: noLookup }]]);
    const c = await setWhatsappConfirmed(testDeps({ db: s.db }), "+1 202 555 0101", true, "ops");
    expect(s.writes).toEqual([{ op: "update", payload: expect.objectContaining({ whatsappConfirmed: true, whatsappConfirmedBy: "ops" }) }]);
    expect(c.whatsapp_confirmed).toBe(true);
  });

  it("adds an unnamed contact when ticking a number no contact has", async () => {
    const s = scriptDb([[], [row({ name: null, whatsappConfirmed: true })], []]);
    const c = await setWhatsappConfirmed(testDeps({ db: s.db }), "2025550101", true, "ops");
    expect(s.writes[1]).toEqual({ op: "insert", payload: expect.objectContaining({ phone: "12025550101", whatsappConfirmed: true }) });
    expect(c).toMatchObject({ name: null, whatsapp_confirmed: true });
  });

  it("404s unticking a number no contact has", async () => {
    await expect(setWhatsappConfirmed(testDeps({ db: scriptDb([[]]).db }), "2025550101", false, "ops")).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("contactsByRecipient", () => {
  it("finds contacts by email first, then by phone", async () => {
    const s = scriptDb([
      [
        { id: "a", name: "Alex", phone: "12025550101", email: null },
        { id: "b", name: "Jordan", phone: null, email: "jordan@example.com" },
      ],
    ]);
    const find = await contactsByRecipient(testDeps({ db: s.db }), ["12025550101", null], [null, "jordan@example.com"]);
    expect(find("12025550101", null)).toEqual({ id: "a", name: "Alex" });
    expect(find("12025550101", "jordan@example.com")).toEqual({ id: "b", name: "Jordan" });
    expect(find("12025550100", null)).toBeNull();
  });

  it("does not query without recipients", async () => {
    const s = scriptDb([[{ id: "x" }]]);
    const find = await contactsByRecipient(testDeps({ db: s.db }), [null], [null]);
    expect(find(null, null)).toBeNull();
    expect(s.left()).toBe(1);
  });
});

describe("admin contacts API", () => {
  it("validates the body and the id", async () => {
    const app = createApp(testDeps({ db: scriptDb([]).db }));
    const post = (body: unknown) =>
      app.request("/admin/api/contacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ name: "", phone: "2025550101" })).status).toBe(400);
    const bad = await post({ name: "Alex", phone: "call me" });
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ code: "invalid_value" });
    expect((await app.request("/admin/api/contacts/not-a-uuid")).status).toBe(400);
  });

  it("returns a contact with its opt-outs and latest messages", async () => {
    const s = scriptDb([
      [{ c: row(), w: { onWhatsapp: true, provider: "evolution", checkedAt: t0 } }],
      [{ id: "o1", kind: "phone", value: "12025550101", appId: "helpdesk", channel: "sms", reason: null, source: "admin", createdAt: t0 }],
      [],
    ]);
    const res = await createApp(testDeps({ db: s.db })).request(`/admin/api/contacts/${cid}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: cid,
      name: "Alex Morgan",
      whatsapp: { on_whatsapp: true },
      opt_outs: [{ id: "o1", app: "helpdesk", channel: "sms" }],
      recent_messages: [],
    });
  });
});

const personOid = "3f2a8c10-5b6d-4e7f-8a9b-0c1d2e3f4a5b";

describe("contactsByRecipient by Entra object id", () => {
  it("matches to.user before email and phone", async () => {
    const s = scriptDb([
      [
        { id: "a", name: "Alex", phone: "12025550101", email: null, entraOid: null },
        { id: "b", name: "Sam", phone: null, email: "sam@example.com", entraOid: personOid },
      ],
    ]);
    const find = await contactsByRecipient(testDeps({ db: s.db }), ["12025550101"], [null], [personOid]);
    expect(find("12025550101", null, personOid)).toEqual({ id: "b", name: "Sam" });
    expect(find("12025550101", null, null)).toEqual({ id: "a", name: "Alex" });
  });
});

const deviceRow = (over: Record<string, unknown> = {}) => ({
  id: "7a1b2c3d-0000-4000-8000-0000000000d1",
  userOid: personOid,
  appId: "launcher",
  endpoint: "https://push.example.com/send/abc",
  p256dh: "k",
  auth: "a",
  label: "Firefox on Linux",
  userAgent: null,
  createdAt: t0,
  lastSeenAt: t0,
  lastPushedAt: null,
  ...over,
});

describe("admin person view (devices and inbox)", () => {
  it("lists the contact's devices without the endpoint, and nothing without an Entra object id", async () => {
    const s = scriptDb([[{ entraOid: personOid }], [deviceRow()]]);
    const res = await createApp(testDeps({ db: s.db })).request(`/admin/api/contacts/${cid}/devices`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items).toEqual([expect.objectContaining({ label: "Firefox on Linux", push_service: "push.example.com", last_pushed_at: null })]);
    expect(JSON.stringify(body)).not.toContain("/send/abc");

    const none = scriptDb([[{ entraOid: null }]]);
    const empty = await createApp(testDeps({ db: none.db })).request(`/admin/api/contacts/${cid}/devices`);
    expect(await empty.json()).toEqual({ items: [] });
    expect((await createApp(testDeps({ db: scriptDb([[]]).db })).request(`/admin/api/contacts/${cid}/devices`)).status).toBe(404);
  });

  it("removes only a device of that person", async () => {
    const d = deviceRow();
    const s = scriptDb([[{ entraOid: personOid }], [d], [d]]);
    const ok = await createApp(testDeps({ db: s.db })).request(`/admin/api/contacts/${cid}/devices/${d.id}`, { method: "DELETE" });
    expect(ok.status).toBe(200);
    expect(s.writes).toEqual([{ op: "insert", payload: expect.objectContaining({ detail: expect.objectContaining({ removedDevice: d.id }) }) }]);
    expect(s.left()).toBe(0);

    const other = scriptDb([[{ entraOid: personOid }], [deviceRow({ id: "7a1b2c3d-0000-4000-8000-0000000000d2" })]]);
    const res = await createApp(testDeps({ db: other.db })).request(`/admin/api/contacts/${cid}/devices/${d.id}`, { method: "DELETE" });
    expect(res.status).toBe(404);
  });

  it("pages the inbox newest first with the unread count", async () => {
    const item = {
      id: "8b2c3d4e-0000-4000-8000-0000000000e1",
      userOid: personOid,
      appId: "helpdesk",
      messageId: "9c3d4e5f-0000-4000-8000-0000000000f1",
      kind: "ticket_assigned",
      approval: true,
      title: "Ticket assigned",
      text: "A ticket needs your review.",
      link: "https://helpdesk.example.com/t/1",
      groupKey: null,
      sensitive: false,
      createdAt: t0,
      readAt: null,
      redactedAt: null,
    };
    const s = scriptDb([[{ entraOid: personOid }], [{ i: item, appName: "Helpdesk" }], [{ n: 3 }]]);
    const res = await createApp(testDeps({ db: s.db })).request(`/admin/api/contacts/${cid}/inbox?limit=5`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [expect.objectContaining({ app_name: "Helpdesk", approval: true, read_at: null, link: "https://helpdesk.example.com/t/1" })],
      unread_count: 3,
      next_cursor: null,
    });
    expect((await createApp(testDeps({ db: scriptDb([]).db })).request(`/admin/api/contacts/${cid}/inbox?limit=0`)).status).toBe(400);
  });
});
