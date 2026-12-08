import * as Sentry from "@sentry/node";
import { PgBoss, type Job } from "pg-boss";
import type { Deps } from "../deps";
import { cleanupAttachments } from "../services/attachments";
import { pollEmailEvents } from "../services/email-events";
import { QUEUES, type NotifyJob } from "../services/messages";
import { redactExpiredContent } from "../services/retention";
import { pollWhatsappConnections } from "../services/whatsapp-connection";
import { checkSmsBalance, DELIVER_RETRY_LIMIT, pollSmsStatuses, runDelivery, runSmsFallback } from "./deliver";
import { notifyApp } from "./notify";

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
  await boss.createQueue(QUEUES.smsFallback, { retryLimit: 3, retryDelay: 30 });
  await boss.createQueue(QUEUES.notifyApp, { retryLimit: 8, retryDelay: 30, retryBackoff: true, retryDelayMax: 3600 });
  await boss.createQueue(QUEUES.pollSms, { retryLimit: 0, expireInSeconds: 120 });
  await boss.createQueue(QUEUES.cleanup, { retryLimit: 1 });
  await boss.createQueue(QUEUES.redact, { retryLimit: 1, expireInSeconds: 3600 });
  await boss.createQueue(QUEUES.whatsappConnection, { retryLimit: 0, expireInSeconds: 120 });
  await boss.createQueue(QUEUES.emailEvents, { retryLimit: 0, expireInSeconds: 120 });
}

function each<T>(fn: (job: Job<T>) => Promise<void>) {
  return async (jobs: Job<T>[]) => {
    for (const job of jobs) {
      try {
        await fn(job);
      } catch (err) {
        // Reported, then rethrown so pg-boss retries the job.
        Sentry.captureException(err, { tags: { queue: job.name } });
        throw err;
      }
    }
  };
}

/** Register workers and cron schedules. Runs in the same process as the API by default. */
export async function startWorkers(boss: PgBoss, deps: Deps) {
  await createQueues(boss);
  await boss.work<{ deliveryId: string }>(
    QUEUES.deliver,
    each(async (job) => runDelivery(deps, job.data.deliveryId, job.retryCount)),
  );
  await boss.work<{ deliveryId: string }>(
    QUEUES.smsFallback,
    each(async (job) => runSmsFallback(deps, job.data.deliveryId)),
  );
  await boss.work<NotifyJob>(
    QUEUES.notifyApp,
    each(async (job) => notifyApp(deps, job.data)),
  );
  await boss.work(
    QUEUES.pollSms,
    each(async () => {
      await pollSmsStatuses(deps);
      await checkSmsBalance(deps);
    }),
  );
  await boss.work(
    QUEUES.cleanup,
    each(async () => {
      const removed = await cleanupAttachments(deps);
      if (removed) console.info(`attachments: removed ${removed} expired blobs`);
    }),
  );
  await boss.work(
    QUEUES.redact,
    each(async () => {
      const n = await redactExpiredContent(deps);
      if (n) console.info(`message log: redacted content of ${n} messages`);
    }),
  );
  await boss.work(
    QUEUES.whatsappConnection,
    each(async () => {
      await pollWhatsappConnections(deps);
    }),
  );
  await boss.work(
    QUEUES.emailEvents,
    each(async () => {
      const r = await pollEmailEvents(deps);
      if (r.pulled) console.info(`email events: pulled ${r.pulled}, applied ${r.applied}, unknown ${r.unknown}, ignored ${r.ignored}`);
    }),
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
