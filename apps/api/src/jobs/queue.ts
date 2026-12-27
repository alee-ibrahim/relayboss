import * as Sentry from "@sentry/node";
import { PgBoss, type Job } from "pg-boss";
import type { Deps } from "../deps";
import { cleanupAttachments } from "../services/attachments";
import { pollEmailEvents } from "../services/email-events";
import { QUEUES, type InboxNotifyJob, type NotifyJob, type UrgentPushJob } from "../services/messages";
import { redactExpiredContent, redactExpiredInbox } from "../services/retention";
import { pollWhatsappConnections } from "../services/whatsapp-connection";
import { checkSmsBalance, DELIVER_RETRY_LIMIT, pollSmsStatuses, runDelivery, runPushRepeat, runSmsFallback } from "./deliver";
import { NOTIFY_RETRY_LIMIT, notifyApp, pruneWebhookDeliveries } from "./notify";

export function createBoss(databaseUrl: string): PgBoss {
  const boss = new PgBoss({ connectionString: databaseUrl, schema: "pgboss" });
  boss.on("error", (err) => {
    console.error("pg-boss:", err);
    Sentry.captureException(err, { tags: { component: "pg-boss" } });
  });
  return boss;
}

export async function createQueues(boss: PgBoss) {
  await boss.createQueue(QUEUES.deliver, {
    retryLimit: DELIVER_RETRY_LIMIT,
    retryDelay: 15,
    retryBackoff: true,
    retryDelayMax: 900,
    expireInSeconds: 300,
  });
  // No retries here: a first send that fails is handed to the ordinary queue, and a missed repeat is followed by the next.
  await boss.createQueue(QUEUES.pushUrgent, { retryLimit: 0, expireInSeconds: 60 });
  await boss.createQueue(QUEUES.smsFallback, { retryLimit: 3, retryDelay: 30 });
  await boss.createQueue(QUEUES.notifyApp, { retryLimit: NOTIFY_RETRY_LIMIT, retryDelay: 30, retryBackoff: true, retryDelayMax: 3600 });
  await boss.createQueue(QUEUES.pollSms, { retryLimit: 0, expireInSeconds: 120 });
  await boss.createQueue(QUEUES.cleanup, { retryLimit: 1 });
  await boss.createQueue(QUEUES.redact, { retryLimit: 1, expireInSeconds: 3600 });
  await boss.createQueue(QUEUES.whatsappConnection, { retryLimit: 0, expireInSeconds: 120 });
  await boss.createQueue(QUEUES.emailEvents, { retryLimit: 0, expireInSeconds: 120 });
}

/** A failing job is reported to error tracking on its 3rd consecutive failure, not on a single blip. */
export const REPORT_AFTER_FAILURES = 3;
/** Consecutive failures of each cron queue in this process (reset by a success). */
const cronFailures = new Map<string, number>();

/**
 * Report a job failure. Expected failures (an app's webhook failing) and the first failures in a row only leave a
 * breadcrumb and a log line; the REPORT_AFTER_FAILURES-th failure in a row is reported once, tagged with the queue,
 * provider, target host and operation so the issue says what failed (e.g. "msgowl: balance rest.msgowl.com:
 * connect timeout"). Returns whether it was reported.
 */
export function reportJobFailure(err: unknown, queue: string, failures: number): boolean {
  const e = err as { expected?: boolean; provider?: string; host?: string; operation?: string; message?: string } | null;
  const message = e?.message ?? String(err);
  if (e?.expected || failures !== REPORT_AFTER_FAILURES) {
    console.warn(`job ${queue} failed (${failures} in a row): ${message}`);
    Sentry.addBreadcrumb({ category: "job", level: "warning", message: `${queue}: ${message}`, data: { failures } });
    return false;
  }
  Sentry.captureException(err, {
    tags: {
      queue,
      consecutive_failures: String(failures),
      ...(e?.provider ? { provider: e.provider } : {}),
      ...(e?.host ? { target_host: e.host } : {}),
      ...(e?.operation ? { operation: e.operation } : {}),
    },
    fingerprint: [queue, e?.provider ?? "-", e?.host ?? "-", e?.operation ?? "-", message.replace(/[0-9a-f-]{8,}/gi, "<id>")],
  });
  return true;
}

/**
 * Run a batch handler per job. Failures are rethrown so pg-boss retries the job. Retried jobs count failures by
 * their retryCount; cron jobs (`cron: true`, no retries) by consecutive runs in this process.
 */
function each<T>(fn: (job: Job<T>) => Promise<void>, opts: { cron?: boolean } = {}) {
  return async (jobs: Job<T>[]) => {
    for (const job of jobs) {
      try {
        await fn(job);
        if (opts.cron) cronFailures.delete(job.name);
      } catch (err) {
        let failures = job.retryCount + 1;
        if (opts.cron) {
          failures = (cronFailures.get(job.name) ?? 0) + 1;
          cronFailures.set(job.name, failures);
        }
        reportJobFailure(err, job.name, failures);
        throw err;
      }
    }
  };
}

/**
 * Urgent pushes and repeats: every job of the batch at the same time and on its own, so one slow push service or one
 * failure holds up nobody else's. A first send that failed goes to the ordinary queue, which retries it.
 */
export async function runUrgentPushes(deps: Deps, jobs: ReadonlyArray<{ data: UrgentPushJob }>): Promise<void> {
  await Promise.all(
    jobs.map(async ({ data }) => {
      try {
        if (data.repeat) await runPushRepeat(deps, data.deliveryId, data.repeat);
        else await runDelivery(deps, data.deliveryId, 0);
      } catch (err) {
        reportJobFailure(err, QUEUES.pushUrgent, 1);
        if (!data.repeat) await deps.queue.send(QUEUES.deliver, { deliveryId: data.deliveryId }, { startAfter: 5 });
      }
    }),
  );
}

/** Register workers and cron schedules. Runs in the same process as the API by default. */
export async function startWorkers(boss: PgBoss, deps: Deps) {
  await createQueues(boss);
  await boss.work<{ deliveryId: string }>(
    QUEUES.deliver,
    each(async (job) => runDelivery(deps, job.data.deliveryId, job.retryCount)),
  );
  // The ordinary queue takes one job, then waits out its two-second poll; people notified together would hear it one
  // after the other. This one looks twice a second and takes up to 25 at once.
  await boss.work<UrgentPushJob>(QUEUES.pushUrgent, { batchSize: 25, pollingIntervalSeconds: 0.5 }, (jobs) => runUrgentPushes(deps, jobs));
  await boss.work<{ deliveryId: string }>(
    QUEUES.smsFallback,
    each(async (job) => runSmsFallback(deps, job.data.deliveryId)),
  );
  await boss.work<NotifyJob | InboxNotifyJob>(
    QUEUES.notifyApp,
    each(async (job) => notifyApp(deps, job.data, job.retryCount)),
  );
  await boss.work(
    QUEUES.pollSms,
    each(async () => {
      await pollSmsStatuses(deps);
      await checkSmsBalance(deps);
    }, { cron: true }),
  );
  await boss.work(
    QUEUES.cleanup,
    each(async () => {
      const removed = await cleanupAttachments(deps);
      if (removed) console.info(`attachments: removed ${removed} expired blobs`);
      const pruned = await pruneWebhookDeliveries(deps);
      if (pruned) console.info(`webhook log: removed ${pruned} old deliveries`);
    }),
  );
  await boss.work(
    QUEUES.redact,
    each(async () => {
      const n = await redactExpiredContent(deps);
      if (n) console.info(`message log: redacted content of ${n} messages`);
      const i = await redactExpiredInbox(deps);
      if (i) console.info(`inbox: cleared title and text of ${i} items`);
    }),
  );
  await boss.work(
    QUEUES.whatsappConnection,
    each(async () => {
      await pollWhatsappConnections(deps);
    }, { cron: true }),
  );
  await boss.work(
    QUEUES.emailEvents,
    each(async () => {
      const r = await pollEmailEvents(deps);
      if (r.pulled) console.info(`email events: pulled ${r.pulled}, applied ${r.applied}, unknown ${r.unknown}, ignored ${r.ignored}`);
    }, { cron: true }),
  );
  await boss.schedule(QUEUES.pollSms, "* * * * *");
  // Cloudflare Email Service delivery events (Queues HTTP pull); a no-op when no events queue is configured.
  if (deps.providers.emailEvents) await boss.schedule(QUEUES.emailEvents, "* * * * *");
  else await boss.unschedule(QUEUES.emailEvents).catch(() => undefined);
  // Safety net for missed CONNECTION_UPDATE webhooks.
  await boss.schedule(QUEUES.whatsappConnection, "*/5 * * * *");
  await boss.schedule(QUEUES.cleanup, "17 3 * * *");
  await boss.schedule(QUEUES.redact, "47 3 * * *");
}
