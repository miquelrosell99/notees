/**
 * vCard parsing (contacts-management slice 3) — a tolerant reader for the
 * IMPORT path, accepting vCard 3.x and 4.0 (RFC 2426 / RFC 6350). The strict
 * independent RFC 6350 parser the EXPORT tests verify against lives in the
 * test suite (test/vcard-rfc6350.ts) — deliberately a second implementation,
 * so a shared bug cannot green both sides.
 *
 * The reader's contract:
 *  - line unfolding (CRLF/LF/CR, a leading space/tab continues the previous
 *    line), content-line parsing with quoted parameter values
 *    (`TYPE="work,home"`), and the 3.0 bare-parameter form
 *    (`TEL;WORK;VOICE:` reads as TYPE values);
 *  - value unescaping per the version (`\\n` `\\,` `\\;` `\\\\` — 4.0 drops
 *    the 3.0 `\:` escape, both are accepted on read);
 *  - `ENCODING=QUOTED-PRINTABLE` values (the 3.0 Outlook/Apple shape) decode
 *    (soft line breaks included) with CHARSET utf-8 / iso-8859-1;
 *  - Apple-style item groups (`item1.EMAIL`) strip the group prefix;
 *  - multiple cards per file; a malformed card is REPORTED (with its 1-based
 *    index) and skipped — one bad card never sinks the batch;
 *  - only VERSION 3.x / 4.0 cards import — anything else is a reported
 *    malformed entry (2.1 is a different grammar, never silently mangled).
 *
 * The parser is deliberately loss-RECORDING, not loss-tolerant: every
 * property rides the parsed card verbatim (params included), and the
 * contact mapping layer (contact.ts) decides what maps and what reports.
 */

/** One parsed content line: the property name (upper-cased, group prefix
 *  stripped), its parameters (upper-cased names, values verbatim), and the
 *  unescaped value. */
export interface VCardProperty {
  name: string;
  params: Record<string, string[]>;
  value: string;
}

export interface ParsedCard {
  /** 1-based position in the file (the error/report handle). */
  index: number;
  /** "3.0" | "4.0" (the minor digit rides along — 3.x accepts any). */
  version: string;
  properties: VCardProperty[];
}

export interface CardParseError {
  /** 1-based card position when a BEGIN was seen, else the file line. */
  index: number;
  message: string;
}

export interface VCardParseResult {
  cards: ParsedCard[];
  errors: CardParseError[];
}

/** Unfold continuation lines and split on any EOL convention. */
function unfoldLines(text: string): string[] {
  const raw = text.split(/\r\n|\r|\n/);
  const lines: string[] = [];
  for (const line of raw) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

/** Split on a separator, honoring double-quoted spans (4.0 param values). */
function splitOutsideQuotes(input: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of input) {
    if (char === '"') {
      quoted = !quoted;
      current += char;
    } else if (char === separator && !quoted) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

/** The first `:` outside quotes ends the name/params segment. */
function splitNameValue(line: string): [string, string] | null {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === '"') quoted = !quoted;
    else if (char === ":" && !quoted) return [line.slice(0, i), line.slice(i + 1)];
  }
  return null;
}

/** Unescape a property value (both the 3.0 and 4.0 escape sets read). */
export function unescapeValue(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (char === "\\" && i + 1 < value.length) {
      const next = value[i + 1]!;
      if (next === "n" || next === "N") {
        out += "\n";
        i++;
        continue;
      }
      if (next === "," || next === ";" || next === "\\" || next === ":") {
        out += next;
        i++;
        continue;
      }
    }
    out += char;
  }
  return out;
}

/** Decode a QUOTED-PRINTABLE value (3.0): soft breaks first, then =XX bytes
 *  through the declared charset (utf-8 default, iso-8859-1 honored). */
function decodeQuotedPrintable(value: string, charset: string): string {
  const joined = value.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === "=" && i + 2 < joined.length && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i) & 0xff);
    }
  }
  const buffer = Uint8Array.from(bytes);
  try {
    return new TextDecoder(charset === "" ? "utf-8" : charset).decode(buffer);
  } catch {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

interface RawLine {
  name: string;
  params: Record<string, string[]>;
  value: string;
}

/** Parse one content line; null on a line with no name:value shape. */
function parseLine(line: string): RawLine | null {
  const split = splitNameValue(line);
  if (split === null) return null;
  const [head, rawValue] = split;
  const segments = splitOutsideQuotes(head, ";");
  const rawName = segments[0]!.trim();
  if (rawName === "") return null;
  // Apple-style item groups: item1.EMAIL → EMAIL (the group is placement
  // metadata, never meaning — documented).
  const name = (rawName.includes(".") ? rawName.slice(rawName.lastIndexOf(".") + 1) : rawName)
    .trim()
    .toUpperCase();
  const params: Record<string, string[]> = {};
  for (const segment of segments.slice(1)) {
    const eq = segment.indexOf("=");
    if (eq === -1) {
      // The 3.0 bare-parameter form (TEL;WORK;VOICE:) reads as TYPE values.
      const bare = segment.trim().replace(/^"|"$/g, "");
      if (bare === "") continue;
      (params["TYPE"] ??= []).push(bare);
      continue;
    }
    const key = segment.slice(0, eq).trim().toUpperCase();
    const rawParam = segment.slice(eq + 1);
    // RFC 6350: parameter values are comma-separated even inside a quoted
    // span (TYPE="cell, voice" is TWO values) — split outside quotes first
    // (unquoted lists), unquote, then split the quoted remainder.
    const values = splitOutsideQuotes(rawParam, ",").flatMap((part) =>
      part
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .split(",")
        .map((value) => value.trim()),
    );
    (params[key] ??= []).push(...values.filter((value) => value !== ""));
  }
  return { name, params, value: rawValue };
}

function paramValues(params: Record<string, string[]>, key: string): string[] {
  return params[key] ?? [];
}

/** Parse a .vcf payload into cards + per-card errors (never throws). */
export function parseVCard(text: string): VCardParseResult {
  const lines = unfoldLines(text);
  const cards: ParsedCard[] = [];
  const errors: CardParseError[] = [];
  let current: { properties: VCardProperty[]; startLine: number } | null = null;
  let cardIndex = 0;

  for (const [lineNumber, line] of lines.entries()) {
    if (line.trim() === "") continue;
    const parsed = parseLine(line);
    if (parsed === null) {
      if (current !== null) {
        errors.push({ index: cardIndex, message: `unparseable line ${lineNumber + 1}: ${line.slice(0, 60)}` });
      }
      continue;
    }
    const { name, params, value } = parsed;
    if (name === "BEGIN") {
      if (value.trim().toUpperCase() === "VCARD") {
        if (current !== null) {
          errors.push({ index: cardIndex, message: "nested BEGIN:VCARD — the previous card was truncated" });
        }
        cardIndex += 1;
        current = { properties: [], startLine: lineNumber };
      }
      continue;
    }
    if (name === "END") {
      if (value.trim().toUpperCase() === "VCARD" && current !== null) {
        const versionProp = current.properties.find((property) => property.name === "VERSION");
        const version = versionProp?.value.trim() ?? "";
        if (version === "4.0" || version.startsWith("3.")) {
          cards.push({ index: cardIndex, version, properties: current.properties });
        } else {
          errors.push({
            index: cardIndex,
            message:
              version === ""
                ? "missing VERSION — only vCard 3.x and 4.0 import"
                : `unsupported VERSION ${version} — only vCard 3.x and 4.0 import`,
          });
        }
        current = null;
      }
      continue;
    }
    if (current === null) continue; // content outside a card — ignored
    let decoded = value;
    if (paramValues(params, "ENCODING").some((encoding) => encoding.toUpperCase() === "QUOTED-PRINTABLE")) {
      const charset = (paramValues(params, "CHARSET")[0] ?? "").toLowerCase();
      decoded = decodeQuotedPrintable(value, charset);
    } else {
      decoded = unescapeValue(value);
    }
    current.properties.push({ name, params, value: decoded });
  }
  if (current !== null) {
    errors.push({ index: cardIndex, message: "unterminated card — missing END:VCARD" });
  }
  return { cards, errors };
}
