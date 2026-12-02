/**
 * An INDEPENDENT strict RFC 6350 (vCard 4.0) parser — TEST-ONLY code.
 *
 * The export suite verifies the serializer against THIS parser, not against
 * the importer's reader (src/vcard/parse.ts): two implementations written
 * from the RFC, so a shared bug cannot green both sides. It is deliberately
 * strict where the importer is tolerant:
 *
 *  - CRLF line endings are required (a bare LF is an error);
 *  - the content-line grammar is enforced (NAME *(";" PARAM) ":" value,
 *    parameter values quoted when they carry ":" ";" ",");
 *  - only the 4.0 escape set decodes (\\n \\, \\; \\\\) — any other
 *    backslash sequence is an error;
 *  - VERSION must be exactly "4.0" and FN must be present (both REQUIRED
 *    by RFC 6350 §6.1/§6.2).
 *
 * No dependency: the lockfile carries no vCard library, and the slice's
 * rule is that none is added — this strict reader is the independent check.
 */

export interface StrictProperty {
  name: string;
  params: Record<string, string[]>;
  value: string;
}

export interface StrictCard {
  properties: StrictProperty[];
}

function strictUnescape(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const char = value[i]!;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = value[i + 1];
    if (next === "n" || next === "N") out += "\n";
    else if (next === ",") out += ",";
    else if (next === ";") out += ";";
    else if (next === "\\") out += "\\";
    else throw new Error(`invalid 4.0 escape: \\${next ?? "<eof>"}`);
    i++;
  }
  return out;
}

function parseContentLine(line: string): StrictProperty {
  // Split name/params from the value at the first ":" outside quotes.
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ":" && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon === -1) throw new Error(`content line without ":": ${line}`);
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);

  // Split the head on ";" outside quotes.
  const segments: string[] = [];
  let current = "";
  quoted = false;
  for (const char of head) {
    if (char === '"') quoted = !quoted;
    if (char === ";" && !quoted) {
      segments.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  segments.push(current);

  const name = segments[0]!;
  if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error(`invalid property name: ${name}`);
  const params: Record<string, string[]> = {};
  for (const segment of segments.slice(1)) {
    const eq = segment.indexOf("=");
    if (eq === -1) throw new Error(`4.0 forbids bare parameters: ${segment}`);
    const key = segment.slice(0, eq);
    const rawValues: string[] = [];
    let buf = "";
    let inQuotes = false;
    const raw = segment.slice(eq + 1);
    for (const char of raw) {
      if (char === '"') inQuotes = !inQuotes;
      else if (char === "," && !inQuotes) {
        rawValues.push(buf);
        buf = "";
      } else buf += char;
    }
    rawValues.push(buf);
    if (inQuotes) throw new Error(`unbalanced quotes in parameter: ${segment}`);
    params[key.toUpperCase()] = rawValues.map((entry) => {
      const trimmed = entry.trim();
      const unquoted = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
      if (unquoted === "") throw new Error(`empty parameter value in: ${segment}`);
      if (!trimmed.startsWith('"') && /[:;]/.test(unquoted)) {
        throw new Error(`unquoted structural character in parameter: ${segment}`);
      }
      return unquoted;
    });
  }
  return { name: name.toUpperCase(), params, value: strictUnescape(value) };
}

/** Parse a vCard 4.0 document strictly; throws on any grammar violation. */
export function parseStrictVCard(text: string): StrictCard[] {
  if (text.includes("\r") === false && text.includes("\n")) {
    throw new Error("bare LF line endings — RFC 6350 requires CRLF");
  }
  const physical = text.split("\r\n");
  if (physical[physical.length - 1] === "") physical.pop();
  // Unfold: a leading space/tab continues the previous line.
  const lines: string[] = [];
  for (const line of physical) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (lines.length === 0) throw new Error("continuation line with no parent");
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }

  const cards: StrictCard[] = [];
  let current: StrictProperty[] | null = null;
  for (const line of lines) {
    if (line === "") continue;
    const property = parseContentLine(line);
    if (property.name === "BEGIN") {
      if (property.value !== "VCARD") throw new Error(`BEGIN:${property.value}`);
      if (current !== null) throw new Error("nested BEGIN:VCARD");
      current = [];
      continue;
    }
    if (property.name === "END") {
      if (property.value !== "VCARD") throw new Error(`END:${property.value}`);
      if (current === null) throw new Error("END:VCARD with no BEGIN");
      const version = current.find((entry) => entry.name === "VERSION");
      if (version === undefined || version.value !== "4.0") {
        throw new Error("VERSION:4.0 is REQUIRED");
      }
      if (!current.some((entry) => entry.name === "FN")) {
        throw new Error("FN is REQUIRED");
      }
      cards.push({ properties: current });
      current = null;
      continue;
    }
    if (current === null) throw new Error(`content outside a card: ${property.name}`);
    current.push(property);
  }
  if (current !== null) throw new Error("unterminated card");
  return cards;
}

/** The structured components of a value (strict unescape already ran). */
export function strictComponents(value: string): string[] {
  return value.split(";");
}
