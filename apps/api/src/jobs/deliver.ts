import { deliveryError, ProviderError, type DeliveryError, type SendResult } from "@relayboss/providers";
import { needsSmsFallback, phoneText, type MetaTemplatePayload } from "@relayboss/shared";
import { and, eq, gt, lt } from "drizzle-orm";
import { deliveries, deliveryEvents, inboxItems, messages, type SentContent } from "../db/schema";
import type { Deps } from "../deps";
import { alertOperators } from "../lib/alerts";
import { downloadUrl, loadMedia } from "../services/attachments";
import { balanceBurn, BURN_WINDOW_DAYS, costAtSend, costFromReport, daysLeft, readBalanceSamples, storeSmsBalance } from "../services/cost";
import { isWhatsappConfirmed, missingReceiptDecision } from "../services/contacts";
import { renderEmailContent } from "../services/email-render";
import { optedOutNow } from "../services/opt-outs";
import { emailAddressOf, emailNameOf } from "../services/senders";
import {
  applyDeliveryStatus,
  cacheLookup,
  QUEUES,
  triggerSmsFallback,
  type DeliveryRow,
} from "../services/messages";
import { appName, collapses, fanOutPush, pushPayload } from "../services/push";
import { whatsappDownSince, whatsappInstanceFor } from "../services/whatsapp-connection";

export const DELIVER_RETRY_LIMIT = 5;

async function loadDelivery(deps: Pick<Deps, "db">, id: string) {
  const [row] = await deps.db
    .select({ d: deliveries, m: messages })
    .from(deliveries)
    .innerJoin(messages, eq(messages.id, deliveries.messageId))
    .where(eq(deliveries.id, id));
  return row ?? null;
}

async function fail(deps: Deps, d: DeliveryRow, error: DeliveryError, provider?: string, response?: Record<string, unknown>) {
  await applyDeliveryStatus(deps, d, "failed", { error, provider, response });
}

/** Content as handed to the provider; bodies are left out when MESSAGE_CONTENT_REDACT is on. */
export function sentContent(
  config: Pick<Deps["config"], "MESSAGE_CONTENT_REDACT">,
  c: Partial<Omit<SentContent, "redacted">> & { to: string },
): SentContent {
  const redact = config.MESSAGE_CONTENT_REDACT;
  return {
    to: c.to,
    from: c.from ?? null,
    from_name: c.from_name ?? null,
    reply_to: c.reply_to ?? null,
    subject: redact ? null : (c.subject ?? null),
    text: redact ? null : (c.text ?? null),
    html: redact ? null : (c.html ?? null),
    whatsapp_template: redact || !c.whatsapp_template ? null : c.whatsapp_template,
    redacted: redact,
  };
}

/** Name, language and body text parameters of a Meta template, for the admin message view. */
export function templateSummary(t: MetaTemplatePayload): NonNullable<SentContent["whatsapp_template"]> {
  const params: string[] = [];
  for (const c of t.components ?? []) {
    if (String(c.type).toLowerCase() !== "body" || !Array.isArray(c.parameters)) continue;
    for (const p of c.parameters as Array<{ text?: unknown }>) {
      if (typeof p?.text === "string") params.push(p.text);
    }
  }
  return { name: t.name, language: t.language.code, params };
}

async function saveContent(deps: Deps, deliveryId: string, content: SentContent) {
  await deps.db.update(deliveries).set({ content }).where(eq(deliveries.id, deliveryId));
}

/** What a provider error said, for the admin message view. */
function errorResponse(err: ProviderError): Record<string, unknown> {
  return { message: err.message, status: err.status ?? null, code: err.code ?? null, retryable: err.retryable, body: err.body ?? null };
}

const notConfigured = (channel: string) =>
  deliveryError("provider_not_configured", { reason: `No ${channel} provider is configured on this RelayBoss.` });

/**
 * Send one delivery through its channel's provider.
 * Retryable provider errors are rethrown so pg-boss retries with backoff;
 * the last attempt marks the delivery failed instead.
 */
export async function runDelivery(deps: Deps, deliveryId: string, retryCount: number): Promise<void> {
  const row = await loadDelivery(deps, deliveryId);
  if (!row || row.d.status !== "pending") return;
  const { d, m } = row;
  if (d.channel === "push") return runPushDelivery(deps, d, m, retryCount);

  // Opted out after the message was accepted (or before an SMS fallback): skip, and hand WhatsApp over to SMS.
  const address = d.channel === "email" ? m.toEmail : m.toPhone;
  if (address && (await optedOutNow(deps, m.appId, d.channel, address))) {
    if (d.channel === "whatsapp") await triggerSmsFallback(deps, d);
    await deps.db.update(deliveries).set({ reason: "opted_out" }).where(eq(deliveries.id, d.id));
    await applyDeliveryStatus(deps, d, "skipped", { detail: { reason: "opted_out" } });
    return;
  }

  await deps.db.update(deliveries).set({ attempts: d.attempts + 1 }).where(eq(deliveries.id, d.id));

  const content = m.content;
  if (!content) {
    return fail(deps, d, deliveryError("template_missing", { reason: "The message has no content (it was redacted, or accepted before content-only sending)." }));
  }
  const attachmentIds = m.attachments.map((a) => a.id);

  let providerName: string | undefined;
  let sentSmsText: string | undefined;
  let sentTemplate = false;
  try {
    let result: SendResult;
    if (d.channel === "whatsapp") {
      const wa = deps.providers.whatsapp;
      if (!wa) return fail(deps, d, notConfigured("WhatsApp"));
      providerName = wa.name;
      const phone = m.toPhone!;
      if (m.requestedChannels === "auto" && m.smsFallback) {
        // Instance went down after the message was queued: hand over to SMS now instead of a send that will fail.
        const downSince = await whatsappDownSince(deps, whatsappInstanceFor(deps, m.senders));
        if (downSince) {
          await triggerSmsFallback(deps, d);
          await deps.db.update(deliveries).set({ reason: "whatsapp_disconnected" }).where(eq(deliveries.id, d.id));
          await applyDeliveryStatus(deps, d, "skipped", {
            provider: wa.name,
            detail: { reason: "whatsapp_disconnected", down_since: downSince.toISOString() },
          });
          return;
        }
      }
      if (m.requestedChannels === "auto") {
        const lookup = (await wa.checkNumbers([phone]))[phone] ?? null;
        if (lookup !== null) await cacheLookup(deps, phone, lookup, wa.name);
        if (lookup === false) {
          // Hand over to SMS first so the message status never flips to "failed" in between.
          await triggerSmsFallback(deps, d);
          await deps.db.update(deliveries).set({ reason: "not_on_whatsapp" }).where(eq(deliveries.id, d.id));
          await applyDeliveryStatus(deps, d, "skipped", { provider: wa.name, detail: { reason: "not_on_whatsapp" } });
          return;
        }
      }
      const text = phoneText(content, "whatsapp");
      // Meta: the app's own Cloud API template, relayed unchanged. Evolution ignores it and sends the text.
      const meta = wa.name === "meta" && content.whatsapp_meta?.template ? content.whatsapp_meta : undefined;
      sentTemplate = Boolean(meta);
      await saveContent(
        deps,
        d.id,
        sentContent(deps.config, {
          to: phone,
          from: m.senders.whatsapp ?? null,
          text: meta ? null : text,
          whatsapp_template: meta?.template ? templateSummary(meta.template) : null,
        }),
      );
      result = await wa.send({
        to: phone,
        text,
        meta,
        media: await loadMedia(deps, attachmentIds),
        from: m.senders.whatsapp,
      });
    } else if (d.channel === "sms") {
      const sms = deps.providers.sms;
      if (!sms) return fail(deps, d, notConfigured("SMS"));
      providerName = sms.name;
      const wait = deps.smsLimiter.hit(sms.name, deps.config.MSGOWL_SENDS_PER_MINUTE);
      if (wait > 0) {
        await deps.queue.send(QUEUES.deliver, { deliveryId: d.id }, { startAfter: wait });
        return;
      }
      // SMS cannot carry files: append short-lived signed download links.
      const links = m.attachments.map((a) => `${a.filename}: ${downloadUrl(deps, a.id)}`);
      const smsText = phoneText(content, "sms");
      const body = links.length ? `${smsText}\n${links.join("\n")}` : smsText;
      await saveContent(deps, d.id, sentContent(deps.config, { to: m.toPhone!, from: m.senders.sms ?? null, text: body }));
      sentSmsText = body;
      result = await sms.send({ to: m.toPhone!, body, senderId: m.senders.sms });
    } else {
      const email = deps.providers.email;
      if (!email) return fail(deps, d, notConfigured("email"));
      providerName = email.name;
      const sender = m.senders.email;
      const from = sender
        ? { from: sender.address, fromName: sender.name ?? undefined, replyTo: sender.replyTo ?? undefined }
        : {
            // EMAIL_FROM may be "Name <address>": the provider gets the address and the name separately.
            from: emailAddressOf(deps.config.EMAIL_FROM) ?? deps.config.EMAIL_FROM!,
            fromName: emailNameOf(deps.config.EMAIL_FROM),
            replyTo: deps.config.EMAIL_REPLY_TO,
          };
      const rendered = await renderEmailContent(content, { thaanaFontCss: deps.config.EMAIL_THAANA_FONT_CSS });
      await saveContent(
        deps,
        d.id,
        sentContent(deps.config, {
          to: m.toEmail!,
          from: from.from,
          from_name: from.fromName ?? null,
          reply_to: from.replyTo || null,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
        }),
      );
      result = await email.send({
        to: m.toEmail!,
        ...from,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        attachments: await loadMedia(deps, attachmentIds),
      });
    }

    const cost =
      result.status === "failed"
        ? undefined
        : await costAtSend(deps, { channel: d.channel, provider: providerName ?? null, smsText: sentSmsText, template: sentTemplate });
    const updated = await applyDeliveryStatus(deps, d, result.status, {
      provider: providerName,
      providerMessageId: result.providerMessageId,
      error: result.error,
      response: { ...result },
      cost,
    });
    if (d.channel === "whatsapp" && m.smsFallback && updated.status === "sent") {
      await deps.queue.send(
        QUEUES.smsFallback,
        { deliveryId: d.id },
        { startAfter: deps.config.SMS_FALLBACK_MINUTES * 60, singletonKey: `fallback:${d.id}` },
      );
    }
  } catch (err) {
    if (err instanceof ProviderError) {
      // Rate limited with a known wait: come back exactly then (does not use up a retry).
      if (err.error.code === "provider_rate_limited" && err.retryAfterSeconds) {
        await deps.queue.send(QUEUES.deliver, { deliveryId: d.id }, { startAfter: err.retryAfterSeconds });
        return;
      }
      // Retryable (timeouts, 5xx, rate limits): let pg-boss retry with backoff. Anything else fails fast,
      // which in auto mode hands a WhatsApp message over to SMS straight away.
      if (err.retryable && retryCount < DELIVER_RETRY_LIMIT) throw err;
      if (err.error.code === "recipient_not_on_whatsapp" && m.toPhone) {
        await cacheLookup(deps, m.toPhone, false, providerName ?? "unknown");
      }
      return fail(deps, d, err.error, providerName, errorResponse(err));
    }
    if (retryCount < DELIVER_RETRY_LIMIT) throw err;
    return fail(
      deps,
      d,
      deliveryError("unknown_provider_error", {
        reason: "RelayBoss could not hand the message to the provider.",
        provider_message: (err as Error).message,
      }),
      providerName,
    );
  }
}

/** The next repeat, timed from when the notification was made, so that waits in the queue do not add up. */
async function queueRepeat(deps: Pick<Deps, "queue">, deliveryId: string, m: typeof messages.$inferSelect, n: number): Promise<void> {
  const repeat = m.content?.push?.repeat;
  if (!repeat || n > repeat.times) return;
  await deps.queue.send(
    QUEUES.pushUrgent,
    { deliveryId, repeat: n },
    { startAfter: new Date(m.createdAt.getTime() + n * repeat.every * 1000), singletonKey: `${deliveryId}:${n}` },
  );
}

/**
 * Repeat number `n` of a push: the same notification to the person's devices again, which sound again. It stops for
 * good once the inbox item is read (the person, or the sending app, dealt with it), when no device is left, or when
 * the last repeat is overdue. The delivery keeps the status of the first send; each repeat is an event under it.
 */
export async function runPushRepeat(deps: Deps, deliveryId: string, n: number): Promise<void> {
  const row = await loadDelivery(deps, deliveryId);
  const push = row?.m.content?.push;
  if (!row || !push?.repeat || !row.m.toUser || !deps.providers.push) return;
  const { d, m } = row;
  const { every, times } = push.repeat;
  if (n > times || Date.now() > m.createdAt.getTime() + (every * times + every) * 1000) return;
  const [item] = await deps.db
    .select({ id: inboxItems.id, kind: inboxItems.kind, approval: inboxItems.approval, sensitive: inboxItems.sensitive, readAt: inboxItems.readAt })
    .from(inboxItems)
    .where(eq(inboxItems.messageId, m.id));
  if (!item || item.readAt) return;
  // The next one first: this one failing must not end the series.
  await queueRepeat(deps, d.id, m, n + 1);
  const payload = pushPayload({ id: m.id, appId: m.appId, content: m.content! }, await appName(deps, m.appId), item);
  const out = await fanOutPush(deps, m.toUser!, payload, {
    urgency: push.urgency ?? undefined,
    ttlSeconds: push.ttl ?? undefined,
    collapse: false,
  });
  await deps.db.insert(deliveryEvents).values({ deliveryId: d.id, status: d.status, detail: { repeat: n, devices: out.devices } });
}

/**
 * Push: one delivery fans out to every device of the person (`to_user`). Sent when any device accepted it; skipped
 * (no_push_device) when the person has none left, e.g. all were gone and removed; failed when every device failed.
 * Retried only when nothing was accepted anywhere, so no device gets the notification twice.
 */
async function runPushDelivery(deps: Deps, d: DeliveryRow, m: typeof messages.$inferSelect, retryCount: number): Promise<void> {
  const push = deps.providers.push;
  if (!push) return fail(deps, d, notConfigured("push"));
  if (!m.toUser) return fail(deps, d, deliveryError("recipient_invalid", { reason: "The message is not addressed to a person (to.user)." }));
  if (!m.content) {
    return fail(deps, d, deliveryError("template_missing", { reason: "The message has no content (it was redacted)." }));
  }
  const pushOptions = m.content.push;
  if (typeof pushOptions?.ttl === "number" && Date.now() > m.createdAt.getTime() + Math.max(pushOptions.ttl, 10) * 1000) {
    // Its time is over before any push service took it (an outage, a queue behind): late is worse than not at all.
    await deps.db.update(deliveries).set({ reason: "expired" }).where(eq(deliveries.id, d.id));
    await applyDeliveryStatus(deps, d, "skipped", { provider: push.name, detail: { reason: "expired" } });
    return;
  }
  await deps.db.update(deliveries).set({ attempts: d.attempts + 1 }).where(eq(deliveries.id, d.id));
  // A notification (POST /v1/notifications) has an inbox item: its id, kind and flags go with the push.
  const [item] = await deps.db
    .select({ id: inboxItems.id, kind: inboxItems.kind, approval: inboxItems.approval, sensitive: inboxItems.sensitive })
    .from(inboxItems)
    .where(eq(inboxItems.messageId, m.id));
  const payload = pushPayload({ id: m.id, appId: m.appId, content: m.content }, await appName(deps, m.appId), item ?? null);
  await saveContent(deps, d.id, sentContent(deps.config, { to: m.toUser, subject: payload.title, text: payload.body }));
  // Approvals: someone is waiting, so ask the push service to deliver at once (wakes the device).
  const out = await fanOutPush(deps, m.toUser, payload, {
    urgency: pushOptions?.urgency ?? (item?.approval ? "high" : undefined),
    ttlSeconds: pushOptions?.ttl ?? undefined,
    collapse: collapses(pushOptions),
  });
  if (pushOptions?.repeat && item && out.kind !== "no_device") await queueRepeat(deps, d.id, m, 1);
  const response = { devices: out.devices };
  if (out.kind === "sent") {
    await applyDeliveryStatus(deps, d, "sent", { provider: push.name, providerMessageId: out.providerMessageId ?? undefined, response });
    return;
  }
  if (out.kind === "no_device") {
    await deps.db.update(deliveries).set({ reason: "no_push_device" }).where(eq(deliveries.id, d.id));
    await applyDeliveryStatus(deps, d, "skipped", { provider: push.name, response, detail: { reason: "no_push_device" } });
    return;
  }
  if (out.retry && retryCount < DELIVER_RETRY_LIMIT) {
    if (out.retry.error.code === "provider_rate_limited" && out.retry.retryAfterSeconds) {
      await deps.queue.send(QUEUES.deliver, { deliveryId: d.id }, { startAfter: out.retry.retryAfterSeconds });
      return;
    }
    throw out.retry;
  }
  return fail(deps, d, out.error, push.name, response);
}

let lastBalanceCheck = 0;

/**
 * Read the SMS provider balance at most once an hour: store it (analytics show its history, the account burn rate
 * and the days it lasts) and warn operators when it is below SMS_BALANCE_ALERT_BELOW or lasts fewer than
 * SMS_BALANCE_ALERT_DAYS days at the account burn rate (0 = no alert). Errors are logged, never thrown.
 */
export async function checkSmsBalance(deps: Deps, now = Date.now()): Promise<number | null> {
  const sms = deps.providers.sms;
  const threshold = deps.config.SMS_BALANCE_ALERT_BELOW;
  const alertDays = deps.config.SMS_BALANCE_ALERT_DAYS;
  if (!sms?.getBalance || now - lastBalanceCheck < 60 * 60 * 1000) return null;
  lastBalanceCheck = now;
  try {
    const balance = await sms.getBalance();
    if (balance === null) return null;
    await storeSmsBalance(deps, sms.name, balance, new Date(now));
    const credits = deps.config.MSGOWL_BALANCE_UNIT === "credits";
    const reasons: string[] = [];
    if (threshold && balance < threshold) {
      reasons.push(
        credits
          ? `The ${sms.name} account has ${balance} SMS credits left, below the alert threshold of ${threshold} credits.`
          : `The ${sms.name} balance is ${balance} ${deps.config.COST_SMS_CURRENCY}, below the alert threshold of ${threshold}.`,
      );
    }
    if (alertDays) {
      const burn = balanceBurn(await readBalanceSamples(deps, new Date(now - BURN_WINDOW_DAYS * 86_400_000)));
      const left = daysLeft(balance, burn);
      if (left !== null && burn !== null && left < alertDays) {
        const perDay = Math.round(burn * 100) / 100;
        reasons.push(
          `At the account's burn rate (all systems, last ${BURN_WINDOW_DAYS} days) of ${perDay} ${credits ? "credits" : deps.config.COST_SMS_CURRENCY} a day, ` +
            `the ${sms.name} balance lasts about ${left} days, fewer than the alert threshold of ${alertDays} days.`,
        );
      }
    }
    if (reasons.length) {
      await alertOperators(
        deps.config,
        {
          provider: sms.name,
          channel: "sms",
          error: deliveryError("provider_balance_low", {
            reason: reasons.join(" "),
            provider_code: "balance",
            provider_message: String(balance),
          }),
        },
        fetch,
        now,
      );
    }
    return balance;
  } catch (err) {
    console.warn(`balance check ${sms.name}: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Fallback timer: WhatsApp not delivered in time -> SMS. Skipped when WhatsApp accepted the message and an admin
 * marked the number "WhatsApp confirmed" (its phone sends no receipts); checked now, so ticking it cancels
 * fallbacks already waiting.
 */
export async function runSmsFallback(deps: Deps, deliveryId: string): Promise<void> {
  const row = await loadDelivery(deps, deliveryId);
  if (!row || row.d.supersededBy) return;
  if (!needsSmsFallback(row.d.status)) return;
  const confirmed = row.d.channel === "whatsapp" && row.m.toPhone ? await isWhatsappConfirmed(deps, row.m.toPhone) : false;
  if (missingReceiptDecision(row.d, confirmed) === "skip_confirmed") {
    await deps.db.insert(deliveryEvents).values({
      deliveryId: row.d.id,
      status: row.d.status,
      detail: { sms_fallback: "skipped", reason: "whatsapp_confirmed" },
    });
    return;
  }
  await triggerSmsFallback(deps, row.d);
}

/** MsgOwl has no webhooks: poll recent SMS deliveries still marked "sent". */
export async function pollSmsStatuses(deps: Deps, now = new Date()): Promise<number> {
  const sms = deps.providers.sms;
  if (!sms) return 0;
  const rows = await deps.db
    .select()
    .from(deliveries)
    .where(
      and(
        eq(deliveries.channel, "sms"),
        eq(deliveries.status, "sent"),
        eq(deliveries.provider, sms.name),
        gt(deliveries.createdAt, new Date(now.getTime() - 3 * 86_400_000)),
        lt(deliveries.updatedAt, new Date(now.getTime() - 45_000)),
      ),
    )
    .limit(200);
  let updated = 0;
  for (const d of rows) {
    if (!d.providerMessageId) continue;
    try {
      const s = await sms.getStatus(d.providerMessageId);
      const cost = await costFromReport(deps, d, s.cost);
      if (s.status !== "sent") {
        await applyDeliveryStatus(deps, d, s.status, { error: s.error, raw: s.raw, cost, detail: { source: "poll" } });
        updated += 1;
      } else if (cost) {
        await applyDeliveryStatus(deps, d, "sent", { cost });
      } else {
        await deps.db.update(deliveries).set({ updatedAt: new Date() }).where(eq(deliveries.id, d.id));
      }
    } catch (err) {
      console.warn(`poll ${sms.name} ${d.providerMessageId}: ${(err as Error).message}`);
    }
  }
  return updated;
}
