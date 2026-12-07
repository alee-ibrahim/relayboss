import { serve } from "@hono/node-server";
import path from "node:path";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createDb, runMigrations } from "./db/client";
import { createProviders, type Deps } from "./deps";
import { createBoss, startWorkers } from "./jobs/queue";
import { RateLimiter } from "./lib/rate-limit";
import { S3BlobStore } from "./lib/storage";

const config = loadConfig();
const { db, pool } = createDb(config.DATABASE_URL);
// MIGRATE_ON_START=false when a separate step (`node dist/cli.mjs migrate`, e.g. a Kubernetes init container or
// Job) applies them. Either way runs are serialised with an advisory lock, so replicas starting together are safe.
if (process.env.MIGRATE_ON_START !== "false") {
  await runMigrations(config.DATABASE_URL, process.env.MIGRATIONS_DIR ?? path.resolve(import.meta.dirname, "../drizzle"));
}

const boss = createBoss(config.DATABASE_URL);
await boss.start();

const store = S3BlobStore.fromConfig(config);
await store.ensureBucket().catch((err: Error) => console.warn(`S3 bucket check failed: ${err.message}`));

const deps: Deps = {
  config,
  db,
  store,
  queue: boss,
  providers: createProviders(config),
  apiLimiter: new RateLimiter(),
  smsLimiter: new RateLimiter(),
};

if (process.env.RELAYBOSS_WORKERS !== "false") await startWorkers(boss, deps);

const app = createApp(deps);
const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.info(`relayboss listening on :${info.port}`);
});

async function shutdown(signal: string) {
  console.info(`${signal}: shutting down`);
  server.close();
  await boss.stop({ graceful: true, timeout: 20_000 });
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
