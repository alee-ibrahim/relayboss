import { describe, expect, it } from "vitest";
import { isDhivehi, markdownToHtml, renderEmail } from "../src/index";

describe("isDhivehi", () => {
  it("detects Thaana text", () => {
    expect(isDhivehi("ރަސްމީ ސިޓީ")).toBe(true);
    expect(isDhivehi("Your order has shipped")).toBe(false);
    expect(isDhivehi("Order 4711: ޕާސަލް ފޮނުވިއްޖެ")).toBe(true);
  });
});

describe("renderEmail", () => {
  it("renders text in the branded layout, left to right, with the text part", async () => {
    const out = await renderEmail({
      subject: "Shipped",
      text: "Hello Aisha,\n\nYour order has shipped.",
      brand: { name: "Example Shop", accentColor: "#ff0000", footerText: "Example Shop, Male" },
    });
    expect(out.dir).toBe("ltr");
    expect(out.text).toBe("Hello Aisha,\n\nYour order has shipped.");
    expect(out.html).toContain('dir="ltr"');
    expect(out.html).toContain("Example Shop");
    expect(out.html).toContain("Your order has shipped.");
    expect(out.html).toContain("a{color:#ff0000}");
    expect(out.html).toContain("font-size:16px");
  });

  it("renders Dhivehi right to left at a larger size", async () => {
    const out = await renderEmail({ subject: "ސިޓީ", text: "ރަސްމީ ސިޓީ" });
    expect(out.dir).toBe("rtl");
    expect(out.html).toContain('dir="rtl"');
    expect(out.html).toContain("font-size:21px");
    expect(out.html).toContain("Faruma");
  });

  it("ignores an accent colour that is not a hex colour", async () => {
    const out = await renderEmail({ subject: "s", text: "t", brand: { accentColor: "red}body{display:none" } });
    // The preview text is hidden with display:none, so look for the injected rule itself.
    expect(out.html).not.toContain("body{display:none");
    expect(out.html).not.toContain("red}");
  });

  it("places Markdown HTML in the layout", async () => {
    const html = markdownToHtml("# Hi\n\n**bold** and [link](https://example.com)");
    expect(html).toContain("<strong>bold</strong>");
    const out = await renderEmail({ subject: "s", text: "Hi, bold and link", bodyHtml: html });
    expect(out.html).toContain("<strong>bold</strong>");
    expect(out.html).toContain('href="https://example.com"');
  });
});
