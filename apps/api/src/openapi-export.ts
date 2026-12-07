/** Print the OpenAPI document without a database: `pnpm --filter @relayboss/api openapi > openapi.json`. */
import { createApp } from "./app";
import { testDeps } from "./test-deps";

const app = createApp(testDeps());
const res = await app.request("/openapi.json");
process.stdout.write(`${JSON.stringify(await res.json(), null, 2)}\n`);
