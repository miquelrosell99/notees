/**
 * vCard 4.0 serialization (contacts-management slice 4) — the export half
 * of the ONE mapping table (contact.ts documents it; docs/features/
 * contacts.md is the user-facing contract). RFC 6350 output: CRLF lines,
 * 75-octet folding (UTF-8 aware — a multibyte sequence never splits),
 * the 4.0 escape set (\, \; \n \\), quoted parameter values.
 *
 * The mapping (import's inverse):
 *   FN ← the display title (required — a titleless contact is SKIPPED and
 *        reported, never exported as a blank card);
 *   N  ← familyName;givenName;;; (emitted only when either is set);
 *   ORG ← one line per worksAt target, by title;
 *   TITLE ← jobTitle; URL ← website;
 *   EMAIL/TEL/ADR ← the channels; the metadata.kind qualifier rides TYPE
 *        (work/home/fax/pager verbatim, mobile → "cell" — the registered
 *        4.0 token — custom kinds verbatim, so qualifiers round-trip);
 *        ADR's one-line address rides the street component (the import
 *        flatten's inverse — documented);
 *   KIND ← "org" on organizations (persons ride the individual default);
 *   UID ← the contact's existing vcard externalKey when one exists (a UID
 *        card stays UID-keyed, a fingerprint card exports UID "fp:<hash>" —
 *        a re-import reproduces the SAME external_ref either way), else
 *        "urn:uuid:<node id>" (the importer reconciles a urn:uuid UID onto
 *        the node with that exact id — an export→import round-trip of a
 *        Notees-native contact updates instead of duplicating);
 *   REV ← the export instant (injected clock — deterministic tests).
 *
 * Losses are reported, never silently dropped: skipped titleless cards and
 * channel values with no text are the only unrepresentable shapes (the
 * contacts model maps fully otherwise).
 */

import type { VCardChannel } from "./contact.js";

/** The export-side contact (the web adapter builds it from the workspace). */
export interface VCardExportContact {
  /** The node id (the urn:uuid UID fallback). */
  nodeId: string;
  title: string;
  kind: "person" | "organization" | "agent";
  givenName: string | null;
  familyName: string | null;
  jobTitle: string | null;
  /** worksAt targets by title (one ORG line each). */
  orgs: string[];
  website: string | null;
  emails: VCardChannel[];
  phones: VCardChannel[];
  addresses: VCardChannel[];
  /** The node's existing vcard externalKey (uid or "fp:<hash>"), else null. */
  externalKey: string | null;
}

export interface VCardExportResult {
  text: string;
  /** Human-readable loss entries (skipped cards, dropped values). */
  losses: string[];
}

/** The 4.0 text escape set. */
function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** A parameter value: quoted when it carries a structural character. */
function paramValue(value: string): string {
  return /[:;,]/.test(value) ? `"${value.replace(/"/g, "'")}"` : value;
}

/** The qualifier → TYPE mapping (mobile rides the registered "cell"). */
function kindToType(kind: string | null): string | null {
  if (kind === null) return null;
  return kind === "mobile" ? "cell" : kind;
}

/** Fold a content line at 75 UTF-8 octets (continuation = CRLF + space). */
function foldLine(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let budget = 75;
  for (const char of line) {
    const width = encoder.encode(char).length;
    if (encoder.encode(current).length + width > budget) {
      parts.push(current);
      current = " " + char; // the continuation space rides the next line
      budget = 75;
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.join("\r\n");
}

function line(name: string, value: string, params: Record<string, string> = {}): string {
  const paramText = Object.entries(params)
    .map(([key, val]) => `;${key}=${paramValue(val)}`)
    .join("");
  return foldLine(`${name}${paramText}:${value}`);
}

function channelLines(
  name: "EMAIL" | "TEL" | "ADR",
  channels: VCardChannel[],
  losses: string[],
  contactTitle: string,
): string[] {
  const lines: string[] = [];
  for (const channel of channels) {
    const value = channel.value.trim();
    if (value === "") {
      losses.push(`${contactTitle}: an empty ${name} value was not exported`);
      continue;
    }
    const type = kindToType(channel.kind);
    const params = type !== null ? { TYPE: type } : {};
    lines.push(
      name === "ADR"
        ? line("ADR", `;;${escapeText(value)};;;;`, params)
        : line(name, escapeText(value), params),
    );
  }
  return lines;
}

/** Serialize contacts to one vCard 4.0 document (CRLF, folded). */
export function serializeVCard(
  contacts: VCardExportContact[],
  options: { now: string },
): VCardExportResult {
  const losses: string[] = [];
  const cards: string[] = [];
  for (const contact of contacts) {
    const title = contact.title.trim();
    if (title === "") {
      losses.push(`${contact.nodeId}: no display title — the card was not exported`);
      continue;
    }
    const uid =
      contact.externalKey !== null && contact.externalKey !== ""
        ? contact.externalKey
        : `urn:uuid:${contact.nodeId}`;
    const lines: string[] = [
      line("BEGIN", "VCARD"),
      line("VERSION", "4.0"),
      line("PRODID", "-//Notees//contacts//EN"),
      line("UID", escapeText(uid)),
      line("REV", options.now),
      line("FN", escapeText(title)),
    ];
    if (contact.kind === "organization") lines.push(line("KIND", "org"));
    if (contact.familyName !== null || contact.givenName !== null) {
      lines.push(
        line(
          "N",
          `${escapeText(contact.familyName ?? "")};${escapeText(contact.givenName ?? "")};;;`,
        ),
      );
    }
    for (const org of contact.orgs) {
      if (org.trim() !== "") lines.push(line("ORG", escapeText(org.trim())));
    }
    if (contact.jobTitle !== null && contact.jobTitle.trim() !== "") {
      lines.push(line("TITLE", escapeText(contact.jobTitle.trim())));
    }
    lines.push(...channelLines("EMAIL", contact.emails, losses, title));
    lines.push(...channelLines("TEL", contact.phones, losses, title));
    lines.push(...channelLines("ADR", contact.addresses, losses, title));
    if (contact.website !== null && contact.website.trim() !== "") {
      lines.push(line("URL", escapeText(contact.website.trim())));
    }
    lines.push(line("END", "VCARD"));
    cards.push(lines.join("\r\n"));
  }
  return { text: cards.length === 0 ? "" : cards.join("\r\n") + "\r\n", losses };
}
