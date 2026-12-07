/**
 * Build the static documentation site published to GitHub Pages, without a database:
 * `pnpm --filter @relayboss/api docs:site <out-dir>` (default: ./site).
 *
 *   index.html     Scalar API reference (same settings as /docs), code samples for every operation
 *   openapi.json   the OpenAPI document
 *   errors.html    docs/errors.md rendered; each code is an anchor, so problem `type` URLs land on it
 */
import { Scalar } from "@scalar/hono-api-reference";
import { Hono } from "hono";
import { Marked, type Tokens } from "marked";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApp } from "./app";
import { API_REFERENCE_CONFIG } from "./lib/api-reference";
import { testDeps } from "./test-deps";

const REPO_URL = "https://github.com/alee-ibrahim/relayboss";
const out = resolve(process.argv[2] ?? "site");
const root = new URL("../../../", import.meta.url);

const NAV = [
  ["API reference", "./"],
  ["Error catalogue", "errors.html"],
  ["OpenAPI (JSON)", "openapi.json"],
  ["README", `${REPO_URL}#readme`],
  ["GitHub", REPO_URL],
] as const;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

mkdirSync(out, { recursive: true });

// 1. OpenAPI document, with links to the rest of the site in its description.
const doc = (await (await createApp(testDeps()).request("/openapi.json")).json()) as { info: { description?: string } };
doc.info.description =
  `${doc.info.description ?? ""}\n\n` +
  `**More:** [error catalogue](errors.html) · [README](${REPO_URL}#readme) · [source](${REPO_URL}) · ` +
  `[openapi.json](openapi.json)`;
writeFileSync(join(out, "openapi.json"), `${JSON.stringify(doc, null, 2)}\n`);

// 2. Scalar reference page, rendered by the same Hono integration that serves /docs.
const reference = new Hono().get("/", Scalar({ ...API_REFERENCE_CONFIG, url: "./openapi.json" }));
writeFileSync(join(out, "index.html"), await (await reference.request("/")).text());

// 3. Error catalogue. Heading ids follow GitHub's slugs, so `errors.md#code` links keep working as `errors.html#code`.
const seen = new Map<string, number>();
function slug(text: string): string {
  const base = text
    .toLowerCase()
    .trim()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
  const n = seen.get(base) ?? 0;
  seen.set(base, n + 1);
  return n === 0 ? base : `${base}-${n}`;
}

const marked = new Marked({
  gfm: true,
  renderer: {
    heading({ tokens, depth, text }: Tokens.Heading) {
      const id = slug(text);
      return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${this.parser.parseInline(tokens)}</h${depth}>\n`;
    },
  },
});
const body = await marked.parse(readFileSync(new URL("docs/errors.md", root), "utf8"));
const nav = NAV.map(([label, href]) => `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`).join("\n      ");

writeFileSync(
  join(out, "errors.html"),
  `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Errors and statuses · RelayBoss</title>
    <meta name="description" content="RelayBoss error codes, statuses and how provider responses are mapped." />
    <style>
      :root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #fff; --code: #f6f8fa; --line: #d1d9e0; --link: #0969da; }
      @media (prefers-color-scheme: dark) {
        :root { --fg: #f0f6fc; --muted: #9198a1; --bg: #0d1117; --code: #151b23; --line: #3d444d; --link: #4493f8; }
      }
      * { box-sizing: border-box; }
      body { margin: 0; font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
      nav { position: sticky; top: 0; display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; padding: 0.75rem 1.5rem;
            border-bottom: 1px solid var(--line); background: var(--bg); font-weight: 600; }
      nav strong { margin-right: auto; }
      a { color: var(--link); text-decoration: none; }
      a:hover { text-decoration: underline; }
      main { max-width: 960px; margin: 0 auto; padding: 1rem 1.5rem 4rem; }
      h1, h2 { border-bottom: 1px solid var(--line); padding-bottom: 0.3em; }
      h1, h2, h3, h4 { scroll-margin-top: 4rem; position: relative; }
      .anchor { position: absolute; left: -1.1em; opacity: 0; color: var(--muted); }
      h1:hover .anchor, h2:hover .anchor, h3:hover .anchor, h4:hover .anchor, :target .anchor { opacity: 1; }
      :target { background: color-mix(in srgb, var(--link) 12%, transparent); }
      code { font: 0.875em ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--code); padding: 0.15em 0.35em; border-radius: 6px; }
      pre { background: var(--code); padding: 1rem; border-radius: 6px; overflow-x: auto; }
      pre code { padding: 0; background: none; }
      table { border-collapse: collapse; display: block; overflow-x: auto; }
      th, td { border: 1px solid var(--line); padding: 0.4rem 0.75rem; text-align: left; vertical-align: top; }
      blockquote { margin: 0; padding: 0 1rem; color: var(--muted); border-left: 0.25em solid var(--line); }
    </style>
  </head>
  <body>
    <nav>
      <strong>RelayBoss</strong>
      ${nav}
    </nav>
    <main>
${body}
      <p><small>Source: <a href="${REPO_URL}/blob/main/docs/errors.md">docs/errors.md</a></small></p>
    </main>
  </body>
</html>
`,
);

console.log(`docs site written to ${out}`);
