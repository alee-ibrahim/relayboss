import type { MediaFile } from "@relayboss/providers";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { attachments } from "../db/schema";
import type { Deps } from "../deps";
import { sha256Hex, signDownloadToken } from "../lib/crypto";
import { ApiError } from "../lib/errors";

export type AttachmentRow = typeof attachments.$inferSelect;

function cleanFilename(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\\/]/g, "_").trim();
  return (cleaned || "attachment").slice(0, 200);
}

/** Store a file once per content hash; every upload gets its own attachment row. */
export async function storeAttachment(
  deps: Pick<Deps, "db" | "store" | "config">,
  input: { appId: string; filename: string; contentType: string; data: Uint8Array },
): Promise<AttachmentRow> {
  const { config, db, store } = deps;
  if (input.data.byteLength === 0) throw new ApiError(400, "empty_file", "The uploaded file is empty.");
  if (input.data.byteLength > config.ATTACHMENT_MAX_BYTES) {
    throw new ApiError(413, "payload_too_large", `The attachment is larger than ${config.ATTACHMENT_MAX_BYTES} bytes.`, {
      max_bytes: config.ATTACHMENT_MAX_BYTES,
    });
  }
  const sha256 = sha256Hex(input.data);
  const storageKey = `blobs/${sha256.slice(0, 2)}/${sha256}`;
  // Written again even when the blob exists: this resets the object's age, so a bucket lifecycle rule that expires
  // objects after ATTACHMENT_RETENTION_DAYS (a backstop for the cleanup job) never removes a blob a newer row uses.
  await store.put(storageKey, input.data, input.contentType);
  const expiresAt = new Date(Date.now() + config.ATTACHMENT_RETENTION_DAYS * 86_400_000);
  const [row] = await db
    .insert(attachments)
    .values({
      appId: input.appId,
      sha256,
      size: input.data.byteLength,
      contentType: input.contentType || "application/octet-stream",
      filename: cleanFilename(input.filename),
      storageKey,
      expiresAt,
    })
    .returning();
  return row!;
}

/** Attachments of one app by id; throws when any is missing, foreign or expired. */
export async function getAppAttachments(deps: Pick<Deps, "db">, appId: string, ids: string[]): Promise<AttachmentRow[]> {
  if (ids.length === 0) return [];
  const rows = await deps.db
    .select()
    .from(attachments)
    .where(and(eq(attachments.appId, appId), inArray(attachments.id, ids), isNull(attachments.deletedAt)));
  const found = new Set(rows.map((r) => r.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw new ApiError(422, "unknown_attachment", `Unknown or expired attachment(s): ${missing.join(", ")}.`, { missing });
  return ids.map((id) => rows.find((r) => r.id === id)!);
}

export async function loadMedia(deps: Pick<Deps, "db" | "store">, ids: string[]): Promise<MediaFile[]> {
  if (ids.length === 0) return [];
  const rows = await deps.db
    .select()
    .from(attachments)
    .where(and(inArray(attachments.id, ids), isNull(attachments.deletedAt)));
  return Promise.all(
    rows.map(async (r) => ({
      filename: r.filename,
      contentType: r.contentType,
      size: r.size,
      data: await deps.store.get(r.storageKey),
    })),
  );
}

export function downloadUrl(deps: Pick<Deps, "config">, attachmentId: string, now = new Date()): string {
  const { config } = deps;
  const exp = new Date(now.getTime() + config.DOWNLOAD_LINK_DAYS * 86_400_000);
  const base = config.PUBLIC_BASE_URL.replace(/\/+$/, "");
  return `${base}/d/${signDownloadToken(config.SIGNING_SECRET, attachmentId, exp)}`;
}

/** Retention: mark expired rows deleted, then drop blobs no live row points at. */
export async function cleanupAttachments(deps: Pick<Deps, "db" | "store">, now = new Date()): Promise<number> {
  const expired = await deps.db
    .update(attachments)
    .set({ deletedAt: now })
    .where(and(isNull(attachments.deletedAt), lt(attachments.expiresAt, now)))
    .returning({ storageKey: attachments.storageKey });
  const keys = [...new Set(expired.map((e) => e.storageKey))];
  let removed = 0;
  for (const key of keys) {
    const [live] = await deps.db
      .select({ n: sql<number>`count(*)::int` })
      .from(attachments)
      .where(and(eq(attachments.storageKey, key), isNull(attachments.deletedAt)));
    if ((live?.n ?? 0) === 0) {
      await deps.store.delete(key);
      removed += 1;
    }
  }
  return removed;
}
