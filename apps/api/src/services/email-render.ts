import { markdownToHtml, renderEmail, type Brand } from "@relayboss/email";
import type { MessageContent } from "@relayboss/shared";
import type { Config } from "../config";
import { sanitizeEmailHtml } from "../lib/sanitize";

export function brandOf(config: Pick<Config, "EMAIL_BRAND_NAME" | "EMAIL_BRAND_LOGO_URL" | "EMAIL_BRAND_ACCENT" | "EMAIL_BRAND_FOOTER">): Brand {
  return {
    name: config.EMAIL_BRAND_NAME,
    logoUrl: config.EMAIL_BRAND_LOGO_URL,
    accentColor: config.EMAIL_BRAND_ACCENT,
    footerText: config.EMAIL_BRAND_FOOTER,
  };
}

/**
 * The email for a message: the app's own `html` unchanged (it was sanitized when the message was accepted),
 * otherwise `markdown` or `text` in the built-in React Email layout (right to left for Dhivehi).
 * The plain-text part is always `text`.
 */
export async function renderEmailContent(
  config: Parameters<typeof brandOf>[0],
  content: MessageContent,
): Promise<{ subject: string; text: string; html: string }> {
  const subject = content.subject ?? "";
  if (content.html) return { subject, text: content.text, html: content.html };
  const bodyHtml = content.markdown ? sanitizeEmailHtml(markdownToHtml(content.markdown)) : undefined;
  const out = await renderEmail({ subject, text: content.text, bodyHtml, brand: brandOf(config) });
  return { subject, text: out.text, html: out.html };
}
