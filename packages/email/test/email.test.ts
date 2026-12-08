import { describe, expect, it } from "vitest";
import {
  DEFAULT_THAANA_FONT_CSS,
  directionOf,
  hasThaana,
  isDhivehi,
  markdownToHtml,
  previewOf,
  renderEmail,
  styleEmailHtml,
  thaanaFontHref,
} from "../src/index";

describe("isDhivehi", () => {
  it("detects Thaana text", () => {
    expect(isDhivehi("ރަސްމީ ސިޓީ")).toBe(true);
    expect(isDhivehi("Your order has shipped")).toBe(false);
    expect(isDhivehi("Order 4711: ޕާސަލް ފޮނުވިއްޖެ")).toBe(true);
  });
});

describe("renderEmail", () => {
  it("renders text left to right, with the text part", async () => {
    const out = await renderEmail({ subject: "Shipped", text: "Hello Aisha,\n\nYour order has shipped." });
    expect(out.dir).toBe("ltr");
    expect(out.text).toBe("Hello Aisha,\n\nYour order has shipped.");
    expect(out.html).toContain('dir="ltr"');
    expect(out.html).toContain("Your order has shipped.");
    expect(out.html).toContain("font-size:16px");
  });

  it("renders Dhivehi right to left at a larger size", async () => {
    const out = await renderEmail({ subject: "ސިޓީ", text: "ރަސްމީ ސިޓީ" });
    expect(out.dir).toBe("rtl");
    expect(out.html).toContain('dir="rtl"');
    expect(out.html).toContain("font-size:19px");
    expect(out.html).toContain("Faruma");
  });

  it("links the fonts.mv Thaana web fonts when the email has Thaana, with Faruma first in the stack", async () => {
    const out = await renderEmail({ subject: "Notice", text: "Hello\n\nރަސްމީ ސިޓީ" });
    expect(DEFAULT_THAANA_FONT_CSS).toMatch(/^https:\/\/fonts\.mv\/css2\?family=Faruma&/);
    expect(out.html).toContain('rel="stylesheet"');
    expect(out.html).toContain("https://fonts.mv/css2?family=Faruma");
    expect(out.html).toMatch(/font-family:Faruma, (&#x27;|')Noto Sans Thaana(&#x27;|'), sans-serif/);
    expect(out.html).not.toContain("MV Boli");
    expect(out.html).not.toContain("MV Faseyha");
  });

  it("links no web fonts for English-only email, and uses a configured URL or none", async () => {
    const en = await renderEmail({ subject: "S", text: "Hello" });
    expect(en.html).not.toContain('rel="stylesheet"');
    const own = await renderEmail({ subject: "S", text: "ރަސްމީ", thaanaFontCss: "https://fonts.example.com/thaana.css" });
    expect(own.html).toContain('href="https://fonts.example.com/thaana.css"');
    expect(own.html).not.toContain("fonts.mv");
    const none = await renderEmail({ subject: "S", text: "ރަސްމީ", thaanaFontCss: "" });
    expect(none.html).not.toContain('rel="stylesheet"');
    const insecure = await renderEmail({ subject: "S", text: "ރަސްމީ", thaanaFontCss: "http://fonts.example.com/x.css" });
    expect(insecure.html).not.toContain('rel="stylesheet"');
    expect(hasThaana("abc ދ")).toBe(true);
    expect(hasThaana("abc")).toBe(false);
    expect(thaanaFontHref(" https://x.example/a.css ")).toBe("https://x.example/a.css");
  });

  it("places Markdown HTML in the layout", async () => {
    const html = markdownToHtml("# Hi\n\n**bold** and [link](https://example.com)");
    expect(html).toContain("<strong>bold</strong>");
    const out = await renderEmail({ subject: "s", text: "Hi, bold and link", bodyHtml: html });
    expect(out.html).toContain("<strong>bold</strong>");
    expect(out.html).toContain('href="https://example.com"');
  });
});

describe("no RelayBoss branding", () => {
  it("adds no header and no footer by default", async () => {
    const out = await renderEmail({ subject: "S", text: "Hello" });
    expect(out.html).not.toContain('class="rb-hr"');
    expect(out.html).not.toContain("<img");
    expect(out.html).not.toMatch(/relayboss/i);
    expect(out.html).not.toContain("<a ");
    // Only the one paragraph of content is text on the page.
    expect(out.html.match(/class="rb-t"/g)).toHaveLength(1);
  });

  it("shows the app's header: name, linked", async () => {
    const out = await renderEmail({ subject: "S", text: "Hello", header: { name: "Example Shop", href: "https://shop.example.com" } });
    expect(out.html).toMatch(/<a href="https:\/\/shop.example.com"[^>]*>[\s\S]*Example Shop/);
  });

  it("shows the app's logo, and ignores a logo that is not https or a link that is not http(s)", async () => {
    const out = await renderEmail({ subject: "S", text: "Hello", header: { name: "Shop", logoUrl: "https://example.com/l.png" } });
    expect(out.html).toContain('src="https://example.com/l.png"');
    expect(out.html).toContain('alt="Shop"');
    const bad = await renderEmail({ subject: "S", text: "Hello", header: { name: "Shop", logoUrl: "http://x/l.png", href: "javascript:alert(1)" } });
    expect(bad.html).not.toContain("<img");
    expect(bad.html).not.toContain("javascript:");
  });

  it("shows only the app's footer, small and muted, after a hairline", async () => {
    const out = await renderEmail({ subject: "S", text: "Hello", footerHtml: markdownToHtml("Example Org, Male · [Unsubscribe](https://example.com/u)") });
    const footer = out.html.slice(out.html.indexOf('class="rb-hr"'));
    expect(footer).toContain("Example Org, Male");
    expect(footer).toContain('href="https://example.com/u"');
    expect(footer).toMatch(/<p dir="ltr" style="[^"]*font-size:13px[^"]*color:#6b6b6b[^"]*" class="rb-m">/);
  });

  it("uses the app's preheader as the preview", async () => {
    const out = await renderEmail({ subject: "S", text: "Hello", preview: "Your receipt inside" });
    expect(out.html).toContain("Your receipt inside");
  });
});

describe("clean layout", () => {
  it("has a plain white page with colour-scheme support and no grey band or coloured rule", async () => {
    const out = await renderEmail({ subject: "S", text: "Hello", footerHtml: "<p>Footer</p>" });
    expect(out.html).toContain('<meta name="color-scheme" content="light dark"');
    expect(out.html).toContain('<meta name="supported-color-schemes" content="light dark"');
    expect(out.html).toContain("@media (prefers-color-scheme: dark)");
    expect(out.html).not.toContain("#f4f4f5");
    expect(out.html).not.toMatch(/border-bottom:2px/);
    expect(out.html).toContain("max-width:560px");
    expect(out.html).toContain("1px solid #eaeaea");
  });

  it("uses the first line of the text as the preview", () => {
    expect(previewOf("\n  First line\nSecond")).toBe("First line");
    expect(previewOf("x".repeat(200))).toHaveLength(140);
  });
});

describe("per-block direction", () => {
  it("detects direction, leaving text without letters to inherit", () => {
    expect(directionOf("Hello")).toBe("ltr");
    expect(directionOf("ރަސްމީ ސިޓީ.")).toBe("rtl");
    expect(directionOf("12:00 - 14:00")).toBeUndefined();
  });

  it("sets dir, alignment and Thaana fonts on each Dhivehi block of an English email", () => {
    const html = styleEmailHtml(markdownToHtml("Hello there.\n\nރަސްމީ ސިޓީ ލިބިއްޖެއެވެ.\n\n- one\n- ދެ\n"), "ltr");
    expect(html).toMatch(/<p dir="ltr" style="[^"]*text-align:left[^"]*" class="rb-t">Hello there\.<\/p>/);
    expect(html).toMatch(/<p dir="rtl" style="font-family:Faruma[^"]*font-size:19px[^"]*text-align:right/);
    expect(html).toMatch(/<li dir="rtl" style="[^"]*margin-right:24px/);
    expect(html).toMatch(/<li dir="ltr" style="[^"]*text-align:left[^"]*" class="rb-t">one/);
  });

  it("sets English blocks left to right inside a Dhivehi email", async () => {
    const out = await renderEmail({ subject: "ސިޓީ", text: "ރަސްމީ ސިޓީ ލިބިއްޖެއެވެ.\n\nReference: ABC-123 attached" });
    expect(out.dir).toBe("rtl");
    expect(out.html).toContain('<html dir="rtl" lang="dv"');
    expect(out.html).toMatch(/<p dir="ltr" style="[^"]*text-align:left[^"]*" class="rb-t">Reference/);
  });

  it("keeps code left to right and styles links", () => {
    const html = styleEmailHtml(markdownToHtml("ބަލާ [ލިންކް](https://example.com)\n\n```\ncode\n```"), "rtl");
    expect(html).toMatch(/<a href="https:\/\/example.com" style="[^"]*" class="rb-a">/);
    expect(html).toMatch(/<pre style="[^"]*text-align:left/);
  });
});

