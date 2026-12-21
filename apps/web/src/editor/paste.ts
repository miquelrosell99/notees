/**
 * paste.ts — clipboard HTML sanitization for the block editor (slice 2).
 *
 * The contentEditable default paste inserts the clipboard's text/html
 * verbatim — foreign markup (styling, classes, sometimes style/script
 * elements) lands in the editable and pollutes the prose projection the
 * whole kernel rides (`el.textContent === proseFromAst`). The editor's
 * contract is honest plain text: rich structure the content grammar can
 * represent arrives through the dedicated gestures (mention/class capture,
 * the verb popover, markdown links — which stay ordinary editable prose and
 * render linked at read time), never through pasted markup.
 *
 * `htmlToPlainText` converts a text/html clipboard payload to plain text:
 * block-level boundaries (p, div, li, headings, table rows, br, …) become
 * newlines — which the multi-line paste path then splits into blocks —
 * and script/style/template/head content is dropped entirely (DOMParser
 * never executes anything; the elements' text is excluded, not just inert).
 */

/** Elements whose content never contributes prose. */
const DROP_TAGS = new Set(["script", "style", "template", "head", "title", "noscript"]);

/** Elements that end a line (their close — or a <br> — emits "\n"). */
const BREAK_TAGS = new Set([
  "p",
  "div",
  "li",
  "ul",
  "ol",
  "table",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "section",
  "article",
  "header",
  "footer",
  "hr",
  "br",
]);

/**
 * Convert an HTML clipboard payload to honest plain text. Returns "" when
 * the payload carries no prose (the caller falls back to text/plain).
 */
export function htmlToPlainText(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node instanceof Element) {
      const tag = node.tagName.toLowerCase();
      if (DROP_TAGS.has(tag)) return;
      if (tag === "br") {
        parts.push("\n");
        return;
      }
      for (const child of Array.from(node.childNodes)) walk(child);
      if (BREAK_TAGS.has(tag)) parts.push("\n");
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
    }
  };
  walk(doc.body);
  return (
    parts
      .join("")
      // Block boundaries stack (</div></div>) — collapse the runs, then trim
      // the edges the outermost blocks added.
      .replace(/\n{3,}/g, "\n\n")
      .replace(/^\n+|\n+$/g, "")
      // Trailing spaces before a newline (and at the very end) are markup
      // noise, not prose.
      .replace(/[ \t]+\n/g, "\n")
      .replace(/[ \t]+$/g, "")
  );
}

/**
 * Convert clipboard HTML into inline Markdown for semantic link decoding:
 * `<a href>` becomes `[label](href)` (unsafe schemes stay plain text), bold /
 * italic / strike / code become their inline markers, and line breaks become
 * `\n`. Script/style content is dropped before any text is read.
 */
export function htmlToInlineMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const escapeText = (s: string): string => s.replace(/([\\[\]*_])/g, "\\$1");
  const walk = (node: Node): string => {
    if (node instanceof Element) {
      const tag = node.tagName.toLowerCase();
      if (DROP_TAGS.has(tag)) return "";
      if (tag === "br") return "\n";
      const inner = Array.from(node.childNodes).map(walk).join("");
      if (tag === "a") {
        const href = (node.getAttribute("href") ?? "").trim();
        return /^(https?:\/\/|mailto:)/i.test(href) ? `[${inner}](${href.replace(/([\\()])/g, "\\$1")})` : inner;
      }
      if (tag === "strong" || tag === "b") return inner.trim() === "" ? inner : `**${inner}**`;
      if (tag === "em" || tag === "i") return inner.trim() === "" ? inner : `*${inner}*`;
      if (tag === "s" || tag === "strike" || tag === "del") return inner.trim() === "" ? inner : `~~${inner}~~`;
      if (tag === "code") return inner === "" ? "" : `\`${inner}\``;
      const text = BREAK_TAGS.has(tag) ? `${inner}\n` : inner;
      return text;
    }
    if (node.nodeType === Node.TEXT_NODE) return escapeText(node.textContent ?? "");
    return "";
  };
  return walk(doc.body)
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "")
    .trimEnd();
}