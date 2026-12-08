/**
 * @relayboss/email: the React Email layout RelayBoss wraps text and Markdown messages in. Apps can use the same
 * components to build their own HTML and send it as `content.html`.
 *
 * Written with createElement so it needs no JSX setup; in an app, use them as JSX:
 *   <EmailLayout brand={{ name: "Example" }} dir="ltr"><Text>Hello</Text></EmailLayout>
 */
import { marked } from "marked";
import { createElement as h, type ReactNode } from "react";
import { Body, Container, Head, Hr, Html, Img, Preview, Section, Text, render, toPlainText } from "react-email";

export * from "react-email";

export interface Brand {
  /** Shown at the top when there is no logo, and as the logo's alt text. */
  name?: string;
  /** HTTPS URL of a logo (shown at most 160 x 48 px). */
  logoUrl?: string;
  /** Links and the header rule, as #rgb or #rrggbb. */
  accentColor?: string;
  /** Small print at the bottom (e.g. the organisation and why the recipient gets this). */
  footerText?: string;
}

export type Direction = "ltr" | "rtl";

const THAANA = /[ހ-޿]/g;
const LATIN = /[A-Za-z]/g;

/** True when Thaana (Dhivehi) letters make up at least as much of the text as Latin letters. */
export function isDhivehi(text: string): boolean {
  const thaana = text.match(THAANA)?.length ?? 0;
  if (thaana === 0) return false;
  return thaana >= (text.match(LATIN)?.length ?? 0);
}

/** Base font size: Thaana is set about 1.3x larger than English to read comfortably. */
export const FONT_PX: Record<Direction, number> = { ltr: 16, rtl: 21 };

export const FONT_FAMILY: Record<Direction, string> = {
  ltr: "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  rtl: "'MV Faseyha', 'Faruma', 'MV Waheed', 'Noto Sans Thaana', sans-serif",
};

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}){1,2}$/;
const DEFAULT_ACCENT = "#2563eb";

function accentOf(brand: Brand): string {
  return brand.accentColor && HEX_COLOR.test(brand.accentColor) ? brand.accentColor : DEFAULT_ACCENT;
}

export interface EmailLayoutProps {
  brand?: Brand;
  dir?: Direction;
  /** Inbox preview line. */
  preview?: string;
  children?: ReactNode;
}

/** The page: brand header, white card with the content, footer. Right to left with Thaana fonts when dir is "rtl". */
export function EmailLayout({ brand = {}, dir = "ltr", preview, children }: EmailLayoutProps) {
  const accent = accentOf(brand);
  const align = dir === "rtl" ? "right" : "left";
  const base = { fontFamily: FONT_FAMILY[dir], fontSize: `${FONT_PX[dir]}px`, lineHeight: "1.6", direction: dir, textAlign: align } as const;
  const header = brand.logoUrl
    ? h(Img, { src: brand.logoUrl, alt: brand.name ?? "", style: { maxWidth: "160px", maxHeight: "48px" } })
    : brand.name
      ? h(Text, { style: { ...base, fontSize: "20px", fontWeight: 700, margin: 0, color: accent } }, brand.name)
      : null;
  return h(
    Html,
    { lang: dir === "rtl" ? "dv" : "en", dir },
    h(Head, null, h("style", null, `a{color:${accent}}`)),
    preview ? h(Preview, null, preview) : null,
    h(
      Body,
      { style: { margin: 0, padding: "24px 0", backgroundColor: "#f4f4f5", ...base } },
      h(
        Container,
        { style: { maxWidth: "600px", margin: "0 auto", backgroundColor: "#ffffff", borderRadius: "8px", padding: "24px" } },
        header ? h(Section, { style: { paddingBottom: "16px", borderBottom: `2px solid ${accent}`, marginBottom: "16px" } }, header) : null,
        h(Section, { style: base }, children),
        brand.footerText
          ? h(
              Section,
              null,
              h(Hr, { style: { borderColor: "#e4e4e7", margin: "24px 0 12px" } }),
              h(Text, { style: { ...base, fontSize: "12px", color: "#71717a", margin: 0 } }, brand.footerText),
            )
          : null,
      ),
    ),
  );
}

/** Plain text as paragraphs: blank lines split paragraphs, single line breaks are kept. */
export function TextBody({ text, dir = "ltr" }: { text: string; dir?: Direction }) {
  const style = { fontFamily: FONT_FAMILY[dir], fontSize: `${FONT_PX[dir]}px`, lineHeight: "1.6", margin: "0 0 12px" };
  return h(
    "div",
    null,
    ...text
      .trim()
      .split(/\n\s*\n/)
      .map((para, i) =>
        h(Text, { key: i, style: style }, ...para.split("\n").flatMap((line, j) => (j === 0 ? [line] : [h("br", { key: `b${j}` }), line]))),
      ),
  );
}

/** Markdown to HTML (GitHub flavoured). The HTML is not sanitized here; RelayBoss sanitizes it before sending. */
export function markdownToHtml(markdown: string): string {
  return marked.parse(markdown, { async: false, gfm: true, breaks: true });
}

export interface RenderInput {
  subject: string;
  /** Plain text: the email body when there is no `bodyHtml`, and always the plain-text part. */
  text: string;
  /** HTML for the body (e.g. from markdownToHtml, sanitized), placed inside the layout. */
  bodyHtml?: string;
  brand?: Brand;
  /** Default: detected from the subject and text (Dhivehi is right to left). */
  dir?: Direction;
}

/** Render a message in the layout: the full HTML document and the plain-text alternative. */
export async function renderEmail(input: RenderInput): Promise<{ html: string; text: string; dir: Direction }> {
  const dir = input.dir ?? (isDhivehi(`${input.subject} ${input.text}`) ? "rtl" : "ltr");
  const body = input.bodyHtml ? h("div", { dangerouslySetInnerHTML: { __html: input.bodyHtml } }) : h(TextBody, { text: input.text, dir });
  const html = await render(h(EmailLayout, { brand: input.brand, dir, preview: input.text.slice(0, 140) }, body));
  return { html, text: input.text, dir };
}

/** Plain text of an HTML email (for apps that build HTML and want a text part to send as `content.text`). */
export function htmlToPlainText(html: string): string {
  return toPlainText(html);
}
