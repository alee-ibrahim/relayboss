/**
 * @relayboss/email: the React Email layout RelayBoss wraps text and Markdown messages in. Apps can use the same
 * components to build their own HTML and send it as `content.html`.
 *
 * Written with createElement so it needs no JSX setup; in an app, use them as JSX:
 *   <EmailLayout brand={{ name: "Example" }} dir="ltr"><Text>Hello</Text></EmailLayout>
 *
 * The look is deliberately plain: a white page, one centred column, a small brand mark, no cards, bands or coloured
 * rules. Every block (paragraph, heading, list item, table cell) gets its own direction, so Dhivehi paragraphs are
 * right to left in Thaana fonts even inside an English email, and the other way round. Clients that honour
 * `prefers-color-scheme` get a dark version; clients that invert colours (Outlook, Gmail apps) invert a page with no
 * inner backgrounds, which stays clean.
 */
import { marked } from "marked";
import { createElement as h, type CSSProperties, type ReactNode } from "react";
import { Button, Container, Head, Html, Img, Preview, Section, Text, render, toPlainText } from "react-email";

export * from "react-email";

export interface Brand {
  /** Shown at the top when there is no logo, and as the logo's alt text. */
  name?: string;
  /** HTTPS URL of a logo (shown at most 160 x 32 px). */
  logoUrl?: string;
  /** Link colour, as #rgb or #rrggbb. */
  accentColor?: string;
  /** Small print at the bottom, shown as given (e.g. the organisation name and address). Nothing else is added. */
  footerText?: string;
}

export type Direction = "ltr" | "rtl";

const THAANA = /[ހ-޿]/g;
const LATIN = /[A-Za-z]/g;

function letterCounts(text: string): { thaana: number; latin: number } {
  return { thaana: text.match(THAANA)?.length ?? 0, latin: text.match(LATIN)?.length ?? 0 };
}

/** True when Thaana (Dhivehi) letters make up at least as much of the text as Latin letters. */
export function isDhivehi(text: string): boolean {
  const { thaana, latin } = letterCounts(text);
  return thaana > 0 && thaana >= latin;
}

/** Direction of a piece of text, or undefined when it has no letters (numbers, punctuation) and should inherit. */
export function directionOf(text: string): Direction | undefined {
  const { thaana, latin } = letterCounts(text);
  if (thaana + latin === 0) return undefined;
  return thaana >= latin ? "rtl" : "ltr";
}

/** Base font size: Thaana is set about 1.3x larger than English to read comfortably. */
export const FONT_PX: Record<Direction, number> = { ltr: 16, rtl: 21 };
const SCALE: Record<Direction, number> = { ltr: 1, rtl: 1.3 };
const LINE_HEIGHT: Record<Direction, number> = { ltr: 1.6, rtl: 1.8 };

const THAANA_FONTS = "Faruma, 'MV Faseyha', 'MV Boli', 'Noto Sans Thaana', sans-serif";
export const FONT_FAMILY: Record<Direction, string> = {
  // Thaana fonts at the end so a Dhivehi word inside an English paragraph still finds a Thaana glyph.
  ltr: `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, ${THAANA_FONTS}`,
  rtl: THAANA_FONTS,
};
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/** Colours: light values inline; the dark ones are applied by the colour-scheme media query through the classes. */
const COLOR = { text: "#171717", muted: "#6b6b6b", hairline: "#eaeaea", codeBg: "#f5f5f5" } as const;
const DARK = { bg: "#0a0a0a", text: "#ededed", muted: "#a1a1a1", hairline: "#2e2e2e", codeBg: "#1c1c1c" } as const;

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}){1,2}$/;
const DEFAULT_ACCENT = "#2563eb";

function accentOf(brand: Brand): string {
  return brand.accentColor && HEX_COLOR.test(brand.accentColor) ? brand.accentColor : DEFAULT_ACCENT;
}

/** The accent mixed with white, so links stay readable on the dark background. */
function lighten(hex: string, amount: number): string {
  const full = hex.length === 4 ? `#${hex.slice(1).replace(/./g, (c) => c + c)}` : hex;
  const channels = [1, 3, 5].map((i) => Number.parseInt(full.slice(i, i + 2), 16));
  return `#${channels.map((c) => Math.round(c + (255 - c) * amount).toString(16).padStart(2, "0")).join("")}`;
}

type Style = Record<string, string | number | undefined>;

function css(style: Style): string {
  return Object.entries(style)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${typeof v === "number" ? `${v}px` : v}`)
    .join(";");
}

function textStyle(dir: Direction, latinPx: number, lineHeight = LINE_HEIGHT[dir]): Style {
  return {
    fontFamily: FONT_FAMILY[dir],
    fontSize: Math.round(latinPx * SCALE[dir]),
    lineHeight: String(lineHeight),
    color: COLOR.text,
    textAlign: dir === "rtl" ? "right" : "left",
  };
}

const HEADING_PX: Record<string, number> = { h1: 24, h2: 20, h3: 17, h4: 16, h5: 16, h6: 16 };

/** Inline style and classes for one element of the body (Markdown output or text paragraphs). */
function blockLook(tag: string, dir: Direction, inPre: boolean): { style: Style; cls: string } | undefined {
  const start = dir === "rtl" ? "Right" : "Left";
  const end = dir === "rtl" ? "Left" : "Right";
  switch (tag) {
    case "p":
      return { style: { ...textStyle(dir, 16), margin: "0 0 16px" }, cls: "rb-t" };
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return {
        style: {
          ...textStyle(dir, HEADING_PX[tag] ?? 16, dir === "rtl" ? 1.6 : 1.35),
          fontWeight: "600",
          letterSpacing: dir === "ltr" && tag === "h1" ? "-0.01em" : undefined,
          margin: tag === "h1" ? "0 0 20px" : "28px 0 12px",
        },
        cls: "rb-t",
      };
    case "ul":
    case "ol":
      return { style: { margin: "0 0 16px", [`padding${start}`]: 24, [`padding${end}`]: 0, textAlign: dir === "rtl" ? "right" : "left" }, cls: "" };
    case "li":
      return { style: { ...textStyle(dir, 16), margin: "0 0 6px" }, cls: "rb-t" };
    case "blockquote":
      return {
        style: { margin: "0 0 16px", [`padding${start}`]: 16, [`padding${end}`]: 0, [`border${start}`]: `3px solid ${COLOR.hairline}`, color: COLOR.muted },
        cls: "rb-m rb-hr",
      };
    case "pre":
      return {
        style: {
          fontFamily: MONO,
          fontSize: 13,
          lineHeight: "1.6",
          backgroundColor: COLOR.codeBg,
          color: COLOR.text,
          padding: "12px 16px",
          borderRadius: 6,
          margin: "0 0 16px",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          textAlign: "left",
        },
        cls: "rb-t rb-code",
      };
    case "code":
      return inPre
        ? { style: { fontFamily: MONO, fontSize: 13 }, cls: "" }
        : { style: { fontFamily: MONO, fontSize: "0.875em", backgroundColor: COLOR.codeBg, padding: "2px 5px", borderRadius: 4 }, cls: "rb-code" };
    case "hr":
      return { style: { border: "none", borderTop: `1px solid ${COLOR.hairline}`, margin: "28px 0" }, cls: "rb-hr" };
    case "table":
      return { style: { borderCollapse: "collapse", width: "100%", margin: "0 0 16px" }, cls: "" };
    case "th":
    case "td":
      return {
        style: {
          ...textStyle(dir, 14, 1.5),
          fontWeight: tag === "th" ? "600" : undefined,
          padding: "8px 12px",
          borderBottom: `1px solid ${COLOR.hairline}`,
          verticalAlign: "top",
        },
        cls: "rb-t rb-hr",
      };
    case "img":
      return { style: { maxWidth: "100%", height: "auto", border: 0 }, cls: "" };
    case "a":
      return { style: { textDecoration: "underline", textUnderlineOffset: "2px" }, cls: "rb-a" };
    default:
      return undefined;
  }
}

/** Blocks that take their own direction from their text. */
const DIRECTED = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "td", "th", "blockquote", "ul", "ol", "div"]);
/** Containers: direction from all the text inside; the others from their own first run of text. */
const CONTAINERS = new Set(["blockquote", "ul", "ol", "div"]);
/** Anything that starts a new block (ends the "own text" of the block before it). */
const BLOCKS = new Set([...DIRECTED, "pre", "table", "thead", "tbody", "tr", "hr"]);
const VOID = new Set(["br", "hr", "img", "wbr", "col", "area", "source"]);
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

function textOf(html: string): string {
  return html.replace(/<[^>]*>/g, " ");
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs);
  return m ? (m[2] ?? m[3] ?? m[4]) : undefined;
}

function withoutAttr(attrs: string, name: string): string {
  return attrs.replace(new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>]+)`, "gi"), "");
}

/**
 * Style an HTML body for email: inline styles on every block, and `dir` plus right alignment and Thaana fonts on
 * each paragraph, heading, list item or cell whose text is mainly Thaana. Expects well-formed (sanitized) HTML.
 */
export function styleEmailHtml(html: string, dir: Direction = "ltr"): string {
  const tokens = [...html.matchAll(TAG)].map((m) => ({
    index: m.index,
    end: m.index + m[0].length,
    close: m[1] === "/",
    tag: (m[2] ?? "").toLowerCase(),
    attrs: m[3] ?? "",
  }));
  const endAt = (j: number) => (j < tokens.length ? (tokens[j]?.index ?? html.length) : html.length);
  const stack: { tag: string; dir: Direction }[] = [];
  let pre = 0;
  let first = true;
  let out = "";
  let pos = 0;
  tokens.forEach((t, i) => {
    out += html.slice(pos, t.index);
    pos = t.end;
    if (t.close) {
      if (t.tag === "pre") pre = Math.max(0, pre - 1);
      const at = stack.map((s) => s.tag).lastIndexOf(t.tag);
      if (at >= 0) stack.length = at;
      out += `</${t.tag}>`;
      return;
    }
    const parent = stack.at(-1)?.dir ?? dir;
    let own: Direction | undefined;
    const given = attr(t.attrs, "dir");
    if (given === "rtl" || given === "ltr") own = given;
    else if (DIRECTED.has(t.tag)) {
      // Text up to the matching close tag (containers) or up to the next block (leaf blocks); a block with no
      // letters of its own (e.g. a loose list item holding a paragraph) looks at everything inside it.
      let depth = 0;
      let stop = tokens.length;
      let firstBlock = tokens.length;
      for (let j = i + 1; j < tokens.length; j++) {
        const u = tokens[j];
        if (!u) break;
        if (firstBlock === tokens.length && BLOCKS.has(u.tag)) firstBlock = j;
        if (u.tag === t.tag) {
          if (!u.close) depth++;
          else if (depth-- === 0) {
            stop = j;
            break;
          }
        }
      }
      const whole = textOf(html.slice(t.end, endAt(stop)));
      own = CONTAINERS.has(t.tag)
        ? directionOf(whole)
        : (directionOf(textOf(html.slice(t.end, endAt(Math.min(firstBlock, stop))))) ?? directionOf(whole));
    }
    const effective: Direction = t.tag === "pre" || t.tag === "code" ? "ltr" : (own ?? parent);
    const look = blockLook(t.tag, effective, pre > 0);
    if (t.tag === "pre") pre++;
    if (!VOID.has(t.tag)) stack.push({ tag: t.tag, dir: effective });
    if (!look) {
      out += `<${t.tag}${t.attrs}>`;
      return;
    }
    let attrs = withoutAttr(withoutAttr(withoutAttr(t.attrs, "style"), "class"), "dir").replace(/\s*\/\s*$/, "");
    const align = t.tag === "td" || t.tag === "th" ? attr(t.attrs, "align") : undefined;
    const extra: Style = {};
    if (align) extra.textAlign = align;
    // A list item in the other direction from its list: room for its marker, which sits on its own start side.
    if (t.tag === "li" && effective !== parent) extra[effective === "rtl" ? "marginRight" : "marginLeft"] = 24;
    // No space above the first block: the brand mark already sets the gap.
    if (first && BLOCKS.has(t.tag)) {
      extra.marginTop = 0;
      first = false;
    }
    const style = css({ ...look.style, ...extra });
    const kept = attr(t.attrs, "style");
    const classes = [attr(t.attrs, "class"), look.cls].filter(Boolean).join(" ");
    if (DIRECTED.has(t.tag) && (own !== undefined || effective !== parent)) attrs += ` dir="${effective}"`;
    attrs += ` style="${style}${kept ? `;${kept}` : ""}"`;
    if (classes) attrs += ` class="${classes}"`;
    out += `<${t.tag}${attrs}${VOID.has(t.tag) ? " /" : ""}>`;
  });
  return out + html.slice(pos);
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Plain text as HTML paragraphs: blank lines split paragraphs, single line breaks are kept. */
export function textToHtml(text: string): string {
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((para) => `<p>${para.split("\n").map(escapeHtml).join("<br>")}</p>`)
    .join("\n");
}

function headCss(accent: string): string {
  const link = lighten(accent, 0.45);
  const dark = [
    `.rb-body{background-color:${DARK.bg}!important;color:${DARK.text}!important}`,
    `.rb-t{color:${DARK.text}!important}`,
    `.rb-m{color:${DARK.muted}!important}`,
    `.rb-hr{border-color:${DARK.hairline}!important}`,
    `.rb-code{background-color:${DARK.codeBg}!important}`,
    `.rb-a,.rb-a *{color:${link}!important}`,
    `.rb-btn{background-color:${DARK.text}!important;color:${DARK.bg}!important}`,
  ];
  return [
    ":root{color-scheme:light dark;supported-color-schemes:light dark}",
    `a{color:${accent}}`,
    `@media (prefers-color-scheme: dark){${dark.join("")}}`,
    // Outlook.com and the Outlook apps mark the colours they rewrote; keep text light and links readable there too.
    `[data-ogsc] .rb-t{color:${DARK.text}!important}[data-ogsc] .rb-m{color:${DARK.muted}!important}[data-ogsc] .rb-a{color:${link}!important}`,
    `[data-ogsb] .rb-body{background-color:${DARK.bg}!important}`,
  ].join("\n");
}

export interface EmailLayoutProps {
  brand?: Brand;
  dir?: Direction;
  /** Inbox preview line (preheader). */
  preview?: string;
  children?: ReactNode;
}

/** The page: small brand mark, the content in one centred column, a hairline and the footer. */
export function EmailLayout({ brand = {}, dir = "ltr", preview, children }: EmailLayoutProps) {
  const accent = accentOf(brand);
  const align = dir === "rtl" ? "right" : "left";
  const base: CSSProperties = {
    fontFamily: FONT_FAMILY[dir],
    fontSize: `${FONT_PX[dir]}px`,
    lineHeight: String(LINE_HEIGHT[dir]),
    color: COLOR.text,
    direction: dir,
    textAlign: align,
  };
  const nameDir = brand.name ? (directionOf(brand.name) ?? dir) : dir;
  const header = brand.logoUrl
    ? h(Img, {
        src: brand.logoUrl,
        alt: brand.name ?? "",
        height: 32,
        style: { display: "block", maxWidth: "160px", maxHeight: "32px", width: "auto", height: "32px", border: 0 },
      })
    : brand.name
      ? h(
          Text,
          {
            className: "rb-t",
            dir: nameDir,
            style: {
              fontFamily: FONT_FAMILY[nameDir],
              fontSize: `${Math.round(15 * SCALE[nameDir])}px`,
              lineHeight: "1.4",
              fontWeight: 600,
              color: COLOR.text,
              margin: 0,
              textAlign: align,
            },
          },
          brand.name,
        )
      : null;
  const footerDir = brand.footerText ? (directionOf(brand.footerText) ?? dir) : dir;
  return h(
    Html,
    { lang: dir === "rtl" ? "dv" : "en", dir },
    h(
      Head,
      null,
      h("meta", { name: "color-scheme", content: "light dark" }),
      h("meta", { name: "supported-color-schemes", content: "light dark" }),
      h("style", null, headCss(accent)),
    ),
    preview ? h(Preview, null, preview) : null,
    // A plain <body> rather than React Email's Body, which moves the styles (and the white background) onto an inner
    // table cell: an inner background is what dark-mode inversion and the colour-scheme media query trip over.
    h(
      "body",
      { className: "rb-body", style: { margin: 0, padding: 0, backgroundColor: "#ffffff", ...base } },
      h(
        Container,
        { style: { maxWidth: "560px", width: "100%", margin: "0 auto", padding: "40px 24px 48px" } },
        header ? h(Section, { style: { paddingBottom: "32px" } }, header) : null,
        h(Section, { style: base }, children),
        brand.footerText
          ? h(
              Section,
              { style: { paddingTop: "16px" } },
              h("hr", { className: "rb-hr", style: { border: "none", borderTop: `1px solid ${COLOR.hairline}`, margin: "16px 0 20px" } }),
              h(
                Text,
                {
                  className: "rb-m",
                  dir: footerDir,
                  style: {
                    fontFamily: FONT_FAMILY[footerDir],
                    fontSize: `${Math.round(13 * SCALE[footerDir])}px`,
                    lineHeight: "1.6",
                    color: COLOR.muted,
                    margin: 0,
                    textAlign: footerDir === "rtl" ? "right" : "left",
                  },
                },
                brand.footerText,
              ),
            )
          : null,
      ),
    ),
  );
}

/** A call-to-action link styled as a quiet button (near-black, or the given colour). Text direction follows the label. */
export function EmailButton({ href, color = COLOR.text, children }: { href: string; color?: string; children?: ReactNode }) {
  const label = typeof children === "string" ? children : "";
  const dir = directionOf(label) ?? "ltr";
  return h(
    Button,
    {
      href,
      dir,
      className: color === COLOR.text ? "rb-btn" : undefined,
      style: {
        display: "inline-block",
        backgroundColor: HEX_COLOR.test(color) ? color : COLOR.text,
        color: "#ffffff",
        fontFamily: FONT_FAMILY[dir],
        fontSize: `${Math.round(14 * SCALE[dir])}px`,
        fontWeight: 500,
        lineHeight: "1",
        textDecoration: "none",
        borderRadius: "6px",
        padding: "12px 18px",
      },
    },
    children,
  );
}

/** Plain text as paragraphs, each right to left in Thaana fonts when it is mainly Dhivehi. */
export function TextBody({ text, dir = "ltr" }: { text: string; dir?: Direction }) {
  return h("div", { dangerouslySetInnerHTML: { __html: styleEmailHtml(textToHtml(text), dir) } });
}

/** Markdown to HTML (GitHub flavoured). The HTML is not sanitized here; RelayBoss sanitizes it before sending. */
export function markdownToHtml(markdown: string): string {
  return marked.parse(markdown, { async: false, gfm: true, breaks: true });
}

/** The inbox preview line: the first line of the text, up to 140 characters. */
export function previewOf(text: string): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

export interface RenderInput {
  subject: string;
  /** Plain text: the email body when there is no `bodyHtml`, and always the plain-text part. */
  text: string;
  /** HTML for the body (e.g. from markdownToHtml, sanitized), styled and placed inside the layout. */
  bodyHtml?: string;
  brand?: Brand;
  /** Default: detected from the subject and text (Dhivehi is right to left). */
  dir?: Direction;
  /** Inbox preview line. Default: the first line of `text`. */
  preview?: string;
}

/** Render a message in the layout: the full HTML document and the plain-text alternative. */
export async function renderEmail(input: RenderInput): Promise<{ html: string; text: string; dir: Direction }> {
  const dir = input.dir ?? (isDhivehi(`${input.subject} ${input.text}`) ? "rtl" : "ltr");
  const bodyHtml = styleEmailHtml(input.bodyHtml ?? textToHtml(input.text), dir);
  const body = h("div", { dangerouslySetInnerHTML: { __html: bodyHtml } });
  const html = await render(h(EmailLayout, { brand: input.brand, dir, preview: input.preview ?? previewOf(input.text) }, body));
  return { html, text: input.text, dir };
}

/** Plain text of an HTML email (for apps that build HTML and want a text part to send as `content.text`). */
export function htmlToPlainText(html: string): string {
  return toPlainText(html);
}
