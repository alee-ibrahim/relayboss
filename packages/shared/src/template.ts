import type { Channel, Lang } from "./types";

export interface TemplateVariant {
  channel: Channel;
  lang: Lang;
  /** Email only. */
  subject?: string | null;
  /** Plain text body. For email this is the text part (and the HTML part when `html` is empty). */
  body: string;
  /** Email only: optional HTML body. Variables are HTML-escaped. */
  html?: string | null;
  /** Meta WhatsApp Cloud API: name of the approved template to send outside the 24 h window. */
  metaTemplateName?: string | null;
  /** Meta language code of the approved template, e.g. "en" or "dv". */
  metaLanguage?: string | null;
  /** Variable names, in order, that fill {{1}}, {{2}}, ... of the approved Meta template. */
  metaParams?: string[] | null;
}

export type TemplateVars = Record<string, string | number | boolean | null | undefined>;

export class TemplateError extends Error {
  constructor(
    message: string,
    readonly missing: string[] = [],
  ) {
    super(message);
    this.name = "TemplateError";
  }
}

const VAR_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g;

export function extractVariables(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) names.add(m[1]!);
  return [...names];
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderText(text: string, vars: TemplateVars, opts: { escape?: boolean } = {}): string {
  const missing = extractVariables(text).filter((n) => vars[n] === undefined || vars[n] === null);
  if (missing.length > 0) {
    throw new TemplateError(`missing template variables: ${missing.join(", ")}`, missing);
  }
  return text.replace(VAR_RE, (_, name: string) => {
    const value = String(vars[name]);
    return opts.escape ? escapeHtml(value) : value;
  });
}

/** Base font size of English email bodies; Thaana is set about 1.3x larger to read comfortably. */
export const EMAIL_FONT_PX: Record<Lang, number> = { en: 16, dv: 21 };

export function wrapEmailHtml(lang: Lang, innerHtml: string): string {
  const dir = lang === "dv" ? "rtl" : "ltr";
  const font =
    lang === "dv"
      ? "'MV Faseyha', 'Faruma', 'MV Waheed', 'Noto Sans Thaana', sans-serif"
      : "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
  const size = EMAIL_FONT_PX[lang];
  return (
    `<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"></head>` +
    `<body style="margin:0;padding:24px;direction:${dir};text-align:${lang === "dv" ? "right" : "left"};` +
    `font-family:${font};font-size:${size}px;line-height:1.6">${innerHtml}</body></html>`
  );
}

export interface RenderedMessage {
  channel: Channel;
  text: string;
  subject?: string;
  html?: string;
}

export function renderVariant(variant: TemplateVariant, vars: TemplateVars): RenderedMessage {
  const text = renderText(variant.body, vars);
  if (variant.channel !== "email") return { channel: variant.channel, text };
  const subject = renderText(variant.subject ?? "", vars);
  const inner = variant.html
    ? renderText(variant.html, vars, { escape: true })
    : escapeHtml(text).replace(/\n/g, "<br>");
  return { channel: "email", text, subject, html: wrapEmailHtml(variant.lang, inner) };
}
