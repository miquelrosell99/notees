/**
 * Canonical Markdown interchange codec for inline rich text.
 *
 * Semantic `link` and `verb` marks encode to `[label](href)` and the verb
 * convention; Markdown decodes back into parameterized marks (including
 * formatted labels, balanced-parenthesis destinations, `<https://…>`
 * autolinks, and bare `http(s)://` URLs). Round-trip laws:
 * `decode(encode(ast)) === normalizeAst(ast)` and
 * `encode(decode(md)) === canonicalizeMarkdown(md)`.
 */

import type { ContentToken, InlineToken, Mark, TextMark } from "@notees/protocol";

import { linkMarkOf, normalizeAst, removeTextMark, upsertTextMark, verbMarkOf } from "./ast.js";
import { normalizeExternalHref } from "./links.js";
import { sameMarks } from "./marks.js";

const BOOLEAN_MARKERS: ReadonlyArray<{ token: string; mark: Mark }> = [
  { token: "**", mark: "bold" },
  { token: "__", mark: "bold" },
  { token: "~~", mark: "strike" },
  { token: "==", mark: "highlight" },
  { token: "`", mark: "code" },
  { token: "*", mark: "italic" },
  { token: "_", mark: "italic" },
];

function unescapeMarkdown(raw: string): string {
  return raw.replace(/\\(.)/g, "$1");
}

function findUnescaped(text: string, needle: string, from: number): number {
  let idx = text.indexOf(needle, from);
  while (idx !== -1) {
    let backslashes = 0;
    for (let i = idx - 1; i >= 0 && text[i] === "\\"; i -= 1) backslashes += 1;
    if (backslashes % 2 === 0) return idx;
    idx = text.indexOf(needle, idx + 1);
  }
  return -1;
}

interface ParsedDestination {
  end: number;
  href: string;
}

/** Parse `](…)` starting at the opening `[`; returns the closing-paren offset and unescaped href. */
function parseLinkSpan(text: string, openBracket: number): ParsedDestination | null {
  const closeBracket = findUnescaped(text, "]", openBracket + 1);
  if (closeBracket === -1 || closeBracket + 1 >= text.length || text[closeBracket + 1] !== "(") return null;
  const label = text.slice(openBracket + 1, closeBracket);
  if (label.includes("\n")) return null;

  let cursor = closeBracket + 2;
  let destination: string;
  if (text[cursor] === "<") {
    const closeAngle = findUnescaped(text, ">", cursor + 1);
    if (closeAngle === -1 || text[closeAngle + 1] !== ")") return null;
    destination = unescapeMarkdown(text.slice(cursor + 1, closeAngle));
    cursor = closeAngle + 2;
  } else {
    let depth = 1;
    let i = cursor;
    for (; i < text.length; i += 1) {
      const ch = text[i]!;
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === "\n" || ch === "(" && depth === 0) return null;
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) return null;
    destination = unescapeMarkdown(text.slice(cursor, i));
    cursor = i + 1;
  }
  const href = normalizeExternalHref(destination, "parse");
  return href === null ? null : { end: cursor, href };
}

function pushRun(out: InlineToken[], text: string, marks: readonly TextMark[]): void {
  if (text === "") return;
  const normalized = normalizeAst([{ type: "text", text, ...(marks.length > 0 ? { marks: [...marks] } : {}) }]);
  for (const token of normalized) {
    if (token.type !== "text") continue;
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.type === "text" && sameMarks(prev.marks, token.marks)) {
      prev.text += token.text;
    } else {
      out.push(token);
    }
  }
}

function countChar(text: string, ch: string): number {
  let count = 0;
  for (const c of text) if (c === ch) count += 1;
  return count;
}

function matchBareUrl(text: string, start: number): string | null {
  const match = /^https?:\/\/[^\s<>"']+/i.exec(text.slice(start));
  if (match === null) return null;
  const raw = match[0];
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1]!;
    if (".,;:!?=".includes(last)) {
      end -= 1;
      continue;
    }
    if (
      (last === ")" && countChar(raw.slice(0, end), ")") > countChar(raw.slice(0, end), "(")) ||
      (last === "]" && countChar(raw.slice(0, end), "]") > countChar(raw.slice(0, end), "["))
    ) {
      end -= 1;
      continue;
    }
    break;
  }
  const candidate = raw.slice(0, end);
  if (!/^https?:\/\/[^/?#]+/i.test(candidate)) return null;
  return normalizeExternalHref(candidate, "parse");
}

function decodeInline(text: string, baseMarks: readonly TextMark[], out: InlineToken[], autolinkBareUrls: boolean): void {
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      pushRun(out, text[i + 1]!, baseMarks);
      i += 2;
      continue;
    }
    if (ch === "[") {
      const span = parseLinkSpan(text, i);
      if (span !== null) {
        const closeBracket = findUnescaped(text, "]", i + 1);
        const label = text.slice(i + 1, closeBracket);
        const marks = upsertTextMark(baseMarks, { type: "link", href: span.href });
        decodeInline(label, marks, out, autolinkBareUrls);
        i = span.end;
        continue;
      }
    }
    let matchedMarker = false;
    for (const { token, mark } of BOOLEAN_MARKERS) {
      if (!text.startsWith(token, i)) continue;
      const close = findUnescaped(text, token, i + token.length);
      if (close === -1 || close === i + token.length) continue;
      const inner = text.slice(i + token.length, close);
      if (mark === "code") {
        pushRun(out, inner, upsertTextMark(baseMarks, mark));
      } else {
        decodeInline(inner, upsertTextMark(baseMarks, mark), out, autolinkBareUrls);
      }
      i = close + token.length;
      matchedMarker = true;
      break;
    }
    if (matchedMarker) continue;

    if (autolinkBareUrls && ch === "<") {
      const close = text.indexOf(">", i + 1);
      if (close !== -1) {
        const href = normalizeExternalHref(text.slice(i + 1, close), "parse");
        if (href !== null) {
          pushRun(out, href, upsertTextMark(baseMarks, { type: "link", href }));
          i = close + 1;
          continue;
        }
      }
    }

    if (autolinkBareUrls && ch === "h" && (text.startsWith("http://", i) || text.startsWith("https://", i) || text.startsWith("HTTP://", i) || text.startsWith("HTTPS://", i))) {
      const href = matchBareUrl(text, i);
      if (href !== null) {
        pushRun(out, href, upsertTextMark(baseMarks, { type: "link", href }));
        i += href.length;
        continue;
      }
    }

    pushRun(out, ch, baseMarks);
    i += 1;
  }
}

/** Decode one line of inline Markdown into semantic inline tokens (hard breaks are line-level). */
export function decodeInlineMarkdown(markdown: string, options?: { autolinkBareUrls?: boolean }): InlineToken[] {
  const out: InlineToken[] = [];
  decodeInline(markdown, [], out, options?.autolinkBareUrls ?? true);
  return out;
}

/** Decode multi-line Markdown into a block token stream, emitting `hard_break` per newline. */
export function decodeMarkdownBlock(markdown: string): ContentToken[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const out: ContentToken[] = [];
  const lines = normalized.split("\n");
  lines.forEach((line, index) => {
    if (index > 0) out.push({ type: "hard_break" });
    out.push(...decodeInlineMarkdown(line));
  });
  return normalizeAst(out);
}

const PLAIN_ESCAPE_RE = /([\\*_\[\]`~])/g;

function escapePlainText(text: string): string {
  return text.replace(PLAIN_ESCAPE_RE, "\\$1");
}

function escapeLinkLabel(text: string): string {
  return text.replace(/([\\[\]])/g, "\\$1");
}

function escapeHref(href: string): string {
  return href.replace(/([\\()])/g, "\\$1");
}

function applyBooleanWraps(escaped: string, marks: readonly TextMark[]): string {
  if (marks.includes("code")) return `\`${escaped.replace(/`/g, "'")}\``;
  const parts = /^(\s*)([\s\S]*?)(\s*)$/.exec(escaped);
  if (parts === null || parts[2] === "") return escaped;
  const [, leading, core, trailing] = parts;
  let out = core;
  if (marks.includes("highlight")) out = `==${out}==`;
  if (marks.includes("strike")) out = `~~${out}~~`;
  if (marks.includes("italic")) out = `*${out}*`;
  if (marks.includes("bold")) out = `**${out}**`;
  return `${leading}${out}${trailing}`;
}

function verbLabel(mark: { verb: string | { propertySchemaId: string } }): string {
  return typeof mark.verb === "string" ? mark.verb : mark.verb.propertySchemaId;
}

function encodeTextToken(token: Extract<ContentToken, { type: "text" }>, marks: readonly TextMark[]): string {
  const verb = verbMarkOf(marks);
  const withoutVerb = removeTextMark(marks, "verb");
  const escaped = withoutVerb.includes("code") ? token.text : escapePlainText(token.text);
  let out = applyBooleanWraps(escaped, withoutVerb);
  if (verb !== undefined) {
    const locator = verb.metadata?.locator;
    out = `**${escapePlainText(verbLabel(verb))}** ${out}${locator !== undefined ? ` (${escapePlainText(locator)})` : ""}`;
  }
  return out;
}

function encodeToken(token: ContentToken): string {
  if ((token as { type: string }).type === "typed_link") {
    const legacy = token as unknown as { verb: string | { propertySchemaId: string }; text: string; metadata?: { locator?: string } };
    const locator = legacy.metadata?.locator;
    return `**${escapePlainText(verbLabel(legacy))}** ${escapePlainText(legacy.text)}${locator !== undefined ? ` (${escapePlainText(locator)})` : ""}`;
  }
  switch (token.type) {
    case "hard_break":
      return "\n";
    case "mention":
      return `[[${escapeLinkLabel(token.customLabel ?? token.targetNodeId)}]]`;
    case "class_link":
      return `#${escapeLinkLabel(token.displayText ?? token.classId)}`;
    case "math":
      return `$${token.expression}$`;
    default:
      return "";
  }
}

/** Encode inline tokens into canonical Markdown (`[label](href)` for link-marked runs). */
export function encodeInlineMarkdown(tokens: readonly ContentToken[]): string {
  let out = "";
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token.type !== "text") {
      out += encodeToken(token);
      i += 1;
      continue;
    }
    const link = linkMarkOf(token.marks);
    if (link === undefined) {
      out += encodeTextToken(token, token.marks ?? []);
      i += 1;
      continue;
    }
    let j = i;
    let inner = "";
    while (j < tokens.length) {
      const candidate = tokens[j]!;
      if (candidate.type !== "text" || linkMarkOf(candidate.marks)?.href !== link.href) break;
      const stripped = removeTextMark(candidate.marks, "link");
      inner += encodeTextToken(candidate, stripped);
      j += 1;
    }
    const single = tokens[i] as Extract<ContentToken, { type: "text" }>;
    if (j === i + 1 && (single.marks?.length ?? 0) === 1 && single.text === link.href) {
      out += link.href.startsWith("mailto:") ? `<${link.href}>` : link.href;
    } else {
      out += `[${inner}](${escapeHref(link.href)})`;
    }
    i = j;
  }
  return out;
}

/** Reduce semantic link marks and legacy Markdown link/image spans to their visible label text. */
export function flattenAstToMarkdown(tokens: readonly ContentToken[]): string {
  return tokens
    .map((token) => {
      if (token.type === "text") return flattenMarkdownText(token.text, linkMarkOf(token.marks) !== undefined);
      if (token.type === "quote" || token.type === "heading") return flattenAstToMarkdown(token.children);
      if ((token as { type: string }).type === "typed_link") return String((token as unknown as { text?: unknown }).text ?? "");
      if (token.type === "mention") return token.customLabel ?? token.targetNodeId;
      if (token.type === "class_link") return token.displayText ?? token.classId;
      if (token.type === "math") return token.expression;
      if (token.type === "hard_break") return " ";
      return "";
    })
    .join("");
}

function flattenMarkdownText(text: string, hasSemanticLink: boolean): string {
  if (hasSemanticLink) return text;
  return text
    .replace(/!\[([^\]\n]*)\]\(([^()\s]+)\)/g, "$1")
    .replace(/\[([^\]\n]+)\]\(([^()\s]+)\)/g, (raw, _label: string, href: string) =>
      normalizeExternalHref(href, "parse") !== null ? raw.replace(/^\[([^\]\n]+)\]\([^()\s]+\)$/, "$1") : raw,
    );
}
