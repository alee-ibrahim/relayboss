/**
 * Bootstrap helpers for operators (no admin UI needed):
 *   node dist/cli.mjs app:create <id> "<name>" [statusWebhookUrl]
 *   node dist/cli.mjs key:create <appId> "<key name>"
 *   node dist/cli.mjs migrate
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDb, runMigrations } from "./db/client";
import { apiKeys, apps } from "./db/schema";
import { generateApiKey } from "./lib/crypto";

const [cmd, ...args] = process.argv.slice(2);
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const { db, pool } = createDb(databaseUrl);

try {
  switch (cmd) {
    case "migrate": {
      await runMigrations(databaseUrl, process.env.MIGRATIONS_DIR ?? path.resolve(import.meta.dirname, "../drizzle"));
      console.info("migrations applied");
      break;
    }
    case "app:create": {
      const [id, name, url] = args;
      if (!id || !name) throw new Error('usage: app:create <id> "<name>" [statusWebhookUrl]');
      const webhookSecret = randomBytes(32).toString("base64url");
      await db.insert(apps).values({ id, name, statusWebhookUrl: url ?? null, webhookSecret });
      console.info(`app ${id} created\nwebhook secret (shown once): ${webhookSecret}`);
      break;
    }
    case "key:create": {
      const [appId, name] = args;
      if (!appId || !name) throw new Error('usage: key:create <appId> "<key name>"');
      const [app] = await db.select().from(apps).where(eq(apps.id, appId));
      if (!app) throw new Error(`app ${appId} not found`);
      const { key, prefix, hash } = generateApiKey(appId);
      await db.insert(apiKeys).values({ appId, name, prefix, keyHash: hash });
      console.info(`API key (shown once): ${key}`);
      break;
    }
    default:
      console.error("commands: migrate | app:create <id> <name> [webhookUrl] | key:create <appId> <name>");
      process.exitCode = 1;
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
