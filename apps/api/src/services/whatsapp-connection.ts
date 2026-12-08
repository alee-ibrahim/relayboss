import type { ConnectionState } from "@relayboss/providers";
import { eq, isNotNull } from "drizzle-orm";
import { apps, whatsappConnections, type MessageSenders } from "../db/schema";
import type { Deps } from "../deps";
import { alertConnection, type ConnectionAlert } from "../lib/alerts";

export type ConnectionRow = typeof whatsappConnections.$inferSelect;
export type ConnectionSource = ConnectionRow["source"];

export interface ConnectionObservation {
  instance: string;
  provider: string;
  state: ConnectionState;
  /** Why it closed, e.g. "logged_out". Undefined = unknown (a poll): kept from the last observation of this state. */
  reason?: string | null;
  statusReason?: number | null;
  source: ConnectionSource;
  at?: Date;
}

export interface Transition {
  downSince: Date | null;
  notice: "disconnected" | "reconnected" | null;
}

/**
 * The incident rule. close starts an incident (once); connecting keeps the current one going (or none);
 * open ends it. A notice goes out on the first close and on the open that ends the incident.
 */
export function connectionTransition(prev: Pick<ConnectionRow, "downSince"> | null, state: ConnectionState, at: Date): Transition {
  const downSince = prev?.downSince ?? null;
  if (state === "close") return downSince ? { downSince, notice: null } : { downSince: at, notice: "disconnected" };
  if (state === "open") return { downSince: null, notice: downSince ? "reconnected" : null };
  return { downSince, notice: null };
}

/** The alert body for a transition notice. */
export function connectionAlert(
  notice: "disconnected" | "reconnected",
  obs: Pick<ConnectionObservation, "instance" | "provider" | "state">,
  row: { reason: string | null; statusReason: number | null },
  downSince: Date,
  at: Date,
): ConnectionAlert {
  return {
    type: notice === "disconnected" ? "whatsapp.disconnected" : "whatsapp.reconnected",
    provider: obs.provider,
    instance: obs.instance,
    state: obs.state,
    reason: notice === "disconnected" ? row.reason : null,
    status_reason: notice === "disconnected" ? row.statusReason : null,
    down_since: downSince.toISOString(),
    down_for_seconds: notice === "reconnected" ? Math.max(0, Math.round((at.getTime() - downSince.getTime()) / 1000)) : null,
    at: at.toISOString(),
  };
}

/**
 * Record a connection state for an instance and alert operators on a transition: "disconnected" once per incident,
 * "reconnected" when it ends. Row-locked, so concurrent webhooks and polls alert once.
 */
export async function recordConnectionState(deps: Pick<Deps, "db" | "config">, obs: ConnectionObservation, fetchFn: typeof fetch = fetch) {
  const at = obs.at ?? new Date();
  // Make sure the row exists so it can be locked (a fresh row starts with no incident).
  await deps.db
    .insert(whatsappConnections)
    .values({ instance: obs.instance, provider: obs.provider, state: obs.state, source: obs.source, changedAt: at, checkedAt: at })
    .onConflictDoNothing();

  const result = await deps.db.transaction(async (tx) => {
    const [prev] = await tx.select().from(whatsappConnections).where(eq(whatsappConnections.instance, obs.instance)).for("update");
    const t = connectionTransition(prev ?? null, obs.state, at);
    const sameState = prev?.state === obs.state;
    const reason = obs.state === "open" ? null : obs.reason !== undefined ? obs.reason : sameState ? (prev?.reason ?? null) : null;
    const statusReason =
      obs.state === "open" ? null : obs.statusReason !== undefined ? obs.statusReason : sameState ? (prev?.statusReason ?? null) : null;
    const [row] = await tx
      .update(whatsappConnections)
      .set({
        provider: obs.provider,
        state: obs.state,
        reason,
        statusReason,
        source: obs.source,
        checkedAt: at,
        ...(prev && !sameState ? { changedAt: at } : {}),
        downSince: t.downSince,
        alertedAt: t.notice === "disconnected" ? at : t.notice === "reconnected" ? null : (prev?.alertedAt ?? null),
      })
      .where(eq(whatsappConnections.instance, obs.instance))
      .returning();
    return { row: row!, t, prevDownSince: prev?.downSince ?? null };
  });

  const { row, t, prevDownSince } = result;
  if (t.notice === "disconnected") {
    await alertConnection(deps.config, connectionAlert("disconnected", obs, row, t.downSince!, at), fetchFn);
  } else if (t.notice === "reconnected" && prevDownSince) {
    await alertConnection(deps.config, connectionAlert("reconnected", obs, row, prevDownSince, at), fetchFn);
  }
  return row;
}

/** The Evolution instance a message sends through, or null when connection tracking does not apply (Meta, none). */
export function whatsappInstanceFor(deps: Pick<Deps, "providers">, senders?: MessageSenders | null): string | null {
  const evo = deps.providers.evolution;
  if (!evo) return null;
  return senders?.whatsapp || evo.instance;
}

/** When the instance went down, if it is down now. */
export async function whatsappDownSince(deps: Pick<Deps, "db">, instance: string | null): Promise<Date | null> {
  if (!instance) return null;
  const [row] = await deps.db
    .select({ downSince: whatsappConnections.downSince })
    .from(whatsappConnections)
    .where(eq(whatsappConnections.instance, instance));
  return row?.downSince ?? null;
}

const KNOWN_STATES = new Set<string>(["open", "connecting", "close"]);

/**
 * Safety net for missed CONNECTION_UPDATE webhooks (every 5 minutes): ask Evolution for the state of every
 * instance RelayBoss sends through (the configured one, app senders, and any seen before) and record it.
 * An unreachable Evolution is logged, not recorded. Returns the number of instances recorded.
 */
export async function pollWhatsappConnections(deps: Pick<Deps, "db" | "config" | "providers">): Promise<number> {
  const evo = deps.providers.evolution;
  if (!evo) return 0;
  const instances = new Set<string>([evo.instance]);
  const senders = await deps.db.select({ s: apps.whatsappSender }).from(apps).where(isNotNull(apps.whatsappSender));
  for (const r of senders) if (r.s) instances.add(r.s);
  const known = await deps.db.select({ instance: whatsappConnections.instance }).from(whatsappConnections);
  for (const r of known) instances.add(r.instance);

  let recorded = 0;
  for (const instance of instances) {
    const s = await evo.connection(instance);
    if (!KNOWN_STATES.has(s.state)) {
      console.warn(`whatsapp connection poll ${instance}: ${s.state} ${String(s.detail?.error ?? "")}`.trim());
      continue;
    }
    await recordConnectionState(deps, { instance, provider: evo.name, state: s.state as ConnectionState, source: "poll" });
    recorded += 1;
  }
  return recorded;
}

export interface ConnectionView {
  instance: string;
  provider: string;
  state: ConnectionState;
  connected: boolean;
  reason: string | null;
  status_reason: number | null;
  /** When the state last changed. */
  since: string;
  /** Start of the current disconnection incident, while it lasts. */
  down_since: string | null;
  checked_at: string;
  source: ConnectionSource;
}

export function connectionView(r: ConnectionRow): ConnectionView {
  return {
    instance: r.instance,
    provider: r.provider,
    state: r.state,
    connected: r.state === "open",
    reason: r.reason,
    status_reason: r.statusReason,
    since: r.changedAt.toISOString(),
    down_since: r.downSince?.toISOString() ?? null,
    checked_at: r.checkedAt.toISOString(),
    source: r.source,
  };
}

export interface WhatsappStatus {
  provider: string;
  connected: boolean;
  state: string;
  detail: Record<string, unknown>;
  /** Recorded state per instance (Evolution only). */
  instances: ConnectionView[];
}

/**
 * Live status of the configured instance plus the recorded state of every instance. A live Evolution answer is
 * recorded too (source "check"), so a manual refresh can end or start an incident.
 */
export async function getWhatsappStatus(deps: Pick<Deps, "db" | "config" | "providers">): Promise<WhatsappStatus> {
  const wa = deps.providers.whatsapp;
  if (!wa) return { provider: "none", connected: false, state: "not_configured", detail: {}, instances: [] };
  const s = await wa.connection();
  const evo = deps.providers.evolution;
  if (!evo) return { provider: s.provider, connected: s.connected, state: s.state, detail: s.detail ?? {}, instances: [] };
  if (KNOWN_STATES.has(s.state)) {
    await recordConnectionState(deps, { instance: evo.instance, provider: evo.name, state: s.state as ConnectionState, source: "check" });
  }
  const rows = await deps.db.select().from(whatsappConnections).orderBy(whatsappConnections.instance);
  return { provider: s.provider, connected: s.connected, state: s.state, detail: s.detail ?? {}, instances: rows.map(connectionView) };
}
