import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import * as schema from "./schema";

export type Db = ReturnType<typeof createDb>["db"];

export function createDb(databaseUrl: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  const db = drizzle({ client: pool, schema });
  return { db, pool };
}

/** Arbitrary constant: the session-level advisory lock that serialises migrations across replicas. */
const MIGRATION_LOCK_ID = 7_413_920_381;

/**
 * Apply pending migrations. Holds a Postgres advisory lock for the whole run, so several replicas (or a
 * migration job and starting replicas) never apply the same migration twice; the others wait, then find
 * nothing left to do.
 */
export async function runMigrations(databaseUrl: string, migrationsFolder: string) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    await migrate(drizzle({ client }), { migrationsFolder });
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch(() => undefined);
    await client.end();
  }
}

export { schema };
