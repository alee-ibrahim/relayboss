import { markdownToHtml, renderEmail } from "@relayboss/email";
import type { MessageContent } from "@relayboss/shared";
import { sanitizeEmailHtml } from "../lib/sanitize";

/**
 * The email for a message. RelayBoss adds no branding of its own:
 * - `html`: the app's own HTML, unchanged (it was sanitized when the message was accepted);
 * - `markdown` or `text`: the clean layout (right to left for Dhivehi), with only the header, footer and preheader the
 *   app gave (`email_layout`, resolved from the message and the app's default when the message was accepted);
 * - `email_layout: false`: no layout at all, so Markdown goes as its plain HTML and text as a text-only email.
 * The plain-text part is always `text`. `thaanaFontCss` (EMAIL_THAANA_FONT_CSS) is the Thaana web-font stylesheet linked
 * in layout emails with Dhivehi; empty links none.
 */
export async function renderEmailContent(
  content: MessageContent,
  options: { thaanaFontCss?: string } = {},
): Promise<{ subject: string; text: string; html: string | undefined }> {
  const subject = content.subject ?? "";
  if (content.html) return { subject, text: content.text, html: content.html };
  const bodyHtml = content.markdown ? sanitizeEmailHtml(markdownToHtml(content.markdown)) : undefined;
  const layout = content.email_layout;
  if (layout === false) return { subject, text: content.text, html: bodyHtml };
  const out = await renderEmail({
    subject,
    text: content.text,
    bodyHtml,
    header: layout?.header
      ? {
          name: layout.header.name ?? undefined,
          logoUrl: layout.header.logoUrl ?? undefined,
          href: layout.header.href ?? undefined,
        }
      : undefined,
    footerHtml: layout?.footer ? sanitizeEmailHtml(markdownToHtml(layout.footer)) : undefined,
    preview: layout?.preheader ?? undefined,
    thaanaFontCss: options.thaanaFontCss,
  });
  return { subject, text: out.text, html: out.html };
}
