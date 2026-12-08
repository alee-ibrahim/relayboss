import sanitizeHtml from "sanitize-html";

const LAYOUT_ATTRIBUTES = ["style", "align", "valign", "dir", "lang", "width", "height", "bgcolor", "border", "cellpadding", "cellspacing"];

/**
 * Sanitize an HTML email body sent by an app: keeps the
 * usual formatting, tables, inline styles and images, and drops scripts, event handlers, forms, iframes and
 * javascript: links.
 */
export function sanitizeEmailHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: [...sanitizeHtml.defaults.allowedTags, "img", "font", "center"],
    allowedAttributes: {
      "*": LAYOUT_ATTRIBUTES,
      a: ["href", "name", "target", "title", "rel"],
      img: ["src", "alt", "title"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan", "scope"],
      font: ["color", "face", "size"],
    },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["http", "https", "cid", "data"] },
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
  });
}
