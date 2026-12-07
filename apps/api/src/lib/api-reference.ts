import type { ApiReferenceConfiguration } from "@scalar/hono-api-reference";

/**
 * Scalar API Reference settings shared by `/docs` and the static reference published to GitHub Pages
 * (src/docs-site.ts). Every operation shows ready-to-run code samples; the featured clients are tabs,
 * the rest (Go, PHP, C#, Java, Ruby, ...) stay in the "More" menu.
 */
export const API_REFERENCE_CONFIG = {
  pageTitle: "RelayBoss API reference",
  defaultHttpClient: { targetKey: "shell", clientKey: "curl" },
  featuredClients: ["shell/curl", "js/fetch", "node/fetch", "python/requests", "go/native", "php/guzzle", "csharp/httpclient"],
} satisfies Partial<ApiReferenceConfiguration>;
