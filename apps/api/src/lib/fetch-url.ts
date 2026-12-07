export class UrlFetchError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 | 502 = 400,
  ) {
    super(message);
    this.name = "UrlFetchError";
  }
}

export function parseAllowedHosts(value: string): string[] {
  return value
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

/** Exact host match, or a "*.example.com" entry matching any subdomain. */
export function isHostAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((a) => (a.startsWith("*.") ? h.endsWith(a.slice(1)) : h === a));
}

function filenameFrom(url: URL, disposition: string | null): string {
  const m = disposition?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  if (m?.[1]) return decodeURIComponent(m[1]);
  const last = url.pathname.split("/").filter(Boolean).pop();
  return last ? decodeURIComponent(last) : "attachment";
}

/**
 * Download an attachment by URL. Only hosts on the allowlist are fetched
 * (protects against SSRF), redirects are not followed, and the body is
 * capped at `maxBytes`.
 */
export async function fetchAttachment(
  rawUrl: string,
  opts: { allowedHosts: string[]; maxBytes: number; fetch?: typeof fetch },
): Promise<{ data: Uint8Array; contentType: string; filename: string }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UrlFetchError("invalid url");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UrlFetchError("only http(s) urls are allowed");
  if (opts.allowedHosts.length === 0) throw new UrlFetchError("fetching attachments by url is disabled");
  if (!isHostAllowed(url.hostname, opts.allowedHosts)) throw new UrlFetchError(`host ${url.hostname} is not allowed`);

  const res = await (opts.fetch ?? fetch)(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (!res.ok || !res.body) throw new UrlFetchError(`fetch failed with HTTP ${res.status}`, 502);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > opts.maxBytes) throw new UrlFetchError("attachment too large", 413);

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > opts.maxBytes) {
      await reader.cancel();
      throw new UrlFetchError("attachment too large", 413);
    }
    chunks.push(value);
  }
  const data = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    data.set(c, offset);
    offset += c.byteLength;
  }
  return {
    data,
    contentType: (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim(),
    filename: filenameFrom(url, res.headers.get("content-disposition")),
  };
}
