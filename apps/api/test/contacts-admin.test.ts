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
  name: "Aisha Ahmed" as string | null,
  phone: "9607771234" as string | null,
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
    const created = row({ email: "aisha@example.com" });
    const s = scriptDb([[], [created], [{ c: created, w: noLookup }]]);
    const c = await createContact(testDeps({ db: s.db }), { name: " Aisha Ahmed ", phone: "777 1234", email: " Aisha@Example.com " }, "dev");
    expect(s.writes[0]).toEqual({
      op: "insert",
      payload: expect.objectContaining({
        name: "Aisha Ahmed",
        phone: "9607771234",
        email: "aisha@example.com",
        whatsappConfirmed: false,
        createdBy: "dev",
      }),
    });
    expect(c).toMatchObject({ id: cid, name: "Aisha Ahmed", phone: "9607771234" });
  });

  it("needs a name and a phone or an email, both valid", async () => {
    const deps = testDeps({ db: scriptDb([]).db });
    await expect(createContact(deps, { name: "  ", phone: "7771234" }, "dev")).rejects.toMatchObject({ status: 422 });
    await expect(createContact(deps, { name: "Aisha" }, "dev")).rejects.toMatchObject({ status: 422, code: "invalid_value" });
    await expect(createContact(deps, { name: "Aisha", phone: "call me" }, "dev")).rejects.toMatchObject({ status: 422 });
    await expect(createContact(deps, { name: "Aisha", email: "not-an-address" }, "dev")).rejects.toMatchObject({ status: 422 });
    await expect(createContact(deps, { name: "Aisha", email: "a@example.com", whatsapp_confirmed: true }, "dev")).rejects.toMatchObject({
      status: 422,
    });
  });

  it("refuses a phone number another contact has", async () => {
    const s = scriptDb([[{ id: "other", name: "Ali", phone: "9607771234", email: null }]]);
    await expect(createContact(testDeps({ db: s.db }), { name: "Aisha", phone: "7771234" }, "dev")).rejects.toMatchObject({
      status: 409,
      code: "contact_exists",
      message: "Ali already has this phone number.",
    });
    expect(s.writes).toEqual([]);
  });
});

describe("updateContact", () => {
  it("unticks WhatsApp confirmed when the number changes", async () => {
    const before = row({ whatsappConfirmed: true, whatsappConfirmedBy: "dev", whatsappConfirmedAt: t0 });
    const s = scriptDb([[{ c: before, w: noLookup }], [], [], [{ c: row({ phone: "9607654321" }), w: noLookup }]]);
    await updateContact(testDeps({ db: s.db }), cid, { phone: "7654321" }, "ops");
    expect(s.writes).toEqual([
      { op: "update", payload: expect.objectContaining({ phone: "9607654321", whatsappConfirmed: false, whatsappConfirmedBy: "ops" }) },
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
    expect(() => normaliseEntraOid("aisha@example.com")).toThrow(expect.objectContaining({ status: 422, code: "invalid_value" }));
  });

  it("is saved on create and shown on the contact", async () => {
    const created = row({ entraOid: oid.toLowerCase() });
    const s = scriptDb([[], [created], [{ c: created, w: noLookup }]]);
    const c = await createContact(testDeps({ db: s.db }), { name: "Aisha", phone: "7771234", entra_oid: oid }, "dev");
    expect(s.writes[0]).toEqual({ op: "insert", payload: expect.objectContaining({ entraOid: oid.toLowerCase() }) });
    expect(c.entra_oid).toBe(oid.toLowerCase());
  });

  it("belongs to one contact only", async () => {
    const s = scriptDb([[{ id: "other", name: "Ali", phone: "9607654321", email: null, entraOid: oid.toLowerCase() }]]);
    await expect(createContact(testDeps({ db: s.db }), { name: "Aisha", phone: "7771234", entra_oid: oid }, "dev")).rejects.toMatchObject({
      status: 409,
      code: "contact_exists",
      message: "Ali already has this Entra object id.",
    });
  });

  it("is cleared on update with an empty string", async () => {
    const before = row({ entraOid: oid.toLowerCase() });
    const s = scriptDb([[{ c: before, w: noLookup }], [], [{ c: row(), w: noLookup }]]);
    await updateContact(testDeps({ db: s.db }), cid, { entra_oid: "" }, "ops");
    expect(s.writes).toEqual([{ op: "update", payload: expect.objectContaining({ entraOid: null }) }]);
  });

  it("resolves a send to.user to the contact's phone and email", async () => {
    const s = scriptDb([[{ phone: "9607771234", email: "aisha@example.com" }]]);
    expect(await recipientByEntraOid(testDeps({ db: s.db }), oid)).toEqual({
      oid: oid.toLowerCase(),
      phone: "9607771234",
      email: "aisha@example.com",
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
    const c = await setWhatsappConfirmed(testDeps({ db: s.db }), "+960 777 1234", true, "ops");
    expect(s.writes).toEqual([{ op: "update", payload: expect.objectContaining({ whatsappConfirmed: true, whatsappConfirmedBy: "ops" }) }]);
    expect(c.whatsapp_confirmed).toBe(true);
  });

  it("adds an unnamed contact when ticking a number no contact has", async () => {
    const s = scriptDb([[], [row({ name: null, whatsappConfirmed: true })], []]);
    const c = await setWhatsappConfirmed(testDeps({ db: s.db }), "7771234", true, "ops");
    expect(s.writes[1]).toEqual({ op: "insert", payload: expect.objectContaining({ phone: "9607771234", whatsappConfirmed: true }) });
    expect(c).toMatchObject({ name: null, whatsapp_confirmed: true });
  });

  it("404s unticking a number no contact has", async () => {
    await expect(setWhatsappConfirmed(testDeps({ db: scriptDb([[]]).db }), "7771234", false, "ops")).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("contactsByRecipient", () => {
  it("finds contacts by email first, then by phone", async () => {
    const s = scriptDb([
      [
        { id: "a", name: "Aisha", phone: "9607771234", email: null },
        { id: "b", name: "Bilal", phone: null, email: "bilal@example.com" },
      ],
    ]);
    const find = await contactsByRecipient(testDeps({ db: s.db }), ["9607771234", null], [null, "bilal@example.com"]);
    expect(find("9607771234", null)).toEqual({ id: "a", name: "Aisha" });
    expect(find("9607771234", "bilal@example.com")).toEqual({ id: "b", name: "Bilal" });
    expect(find("9600000000", null)).toBeNull();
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
    expect((await post({ name: "", phone: "7771234" })).status).toBe(400);
    const bad = await post({ name: "Aisha", phone: "call me" });
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ code: "invalid_value" });
    expect((await app.request("/admin/api/contacts/not-a-uuid")).status).toBe(400);
  });

  it("returns a contact with its opt-outs and latest messages", async () => {
    const s = scriptDb([
      [{ c: row(), w: { onWhatsapp: true, provider: "evolution", checkedAt: t0 } }],
      [{ id: "o1", kind: "phone", value: "9607771234", appId: "vms", channel: "sms", reason: null, source: "admin", createdAt: t0 }],
      [],
    ]);
    const res = await createApp(testDeps({ db: s.db })).request(`/admin/api/contacts/${cid}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: cid,
      name: "Aisha Ahmed",
      whatsapp: { on_whatsapp: true },
      opt_outs: [{ id: "o1", app: "vms", channel: "sms" }],
      recent_messages: [],
    });
  });
});
