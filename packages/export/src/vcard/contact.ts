/**
 * The vCard → contact mapping (contacts-management slice 3/4 — ONE mapping
 * table serves both directions; the import reads it, the export writes it,
 * and docs/features/contacts.md documents it):
 *
 *   FN        → the node's display title (title-is-content). Missing FN
 *               derives from N ("Given Family"), else the first email —
 *               reported as a loss either way.
 *   N         → givenName / familyName (the structured split stays OPTIONAL
 *               metadata — never a requirement). The additional / prefix /
 *               suffix components have no Notees property → reported losses.
 *   ORG       → worksAt: the organization resolved by exact case-insensitive
 *               title among the workspace's organizations, else created.
 *               The department component is a reported loss. On a KIND:org
 *               card, ORG names the organization itself.
 *   TITLE     → jobTitle.
 *   EMAIL     → email (multi) — TYPE maps to the metadata.kind qualifier:
 *               work/home ride verbatim, cell/mobile → "mobile", fax/pager
 *               ride verbatim; the internet/x400/voice/pref transport types
 *               are documented non-losses (ignored); an unrecognized type
 *               survives verbatim as the kind (the first one wins the slot);
 *               any further unrecognized types are reported losses.
 *   TEL       → phone (multi), same TYPE mapping.
 *   ADR       → address (multi): the structured components flatten to one
 *               line ("PO box, extended, street, locality, region, postal,
 *               country" — empty components skipped); TYPE as above.
 *   URL       → website — SINGLE value: the first URL maps, further URLs
 *               are reported losses.
 *   UID       → the external_ref externalKey (never a property).
 *   REV       → conflict-report context ONLY — never stored, never an
 *               authority to overwrite (Notees-wins is the default).
 *   KIND      → org → the organization class; individual/person/absent →
 *               person; any other kind imports as a bare agent + a loss.
 *   everything else (PHOTO, NOTE, BDAY, CATEGORIES, X-*, …) → reported
 *               losses, never silently dropped.
 */

import type { ParsedCard, VCardProperty } from "./parse.js";

/** A channel value with its qualifier (the import-side shape). */
export interface VCardChannel {
  value: string;
  /** The metadata.kind qualifier — a documented vocabulary member or a
   *  custom type preserved verbatim; null = unqualified. */
  kind: string | null;
}

/** The contact record a card maps to (pre-reconciliation). */
export interface VCardContact {
  /** "person" | "organization" | "agent" (KIND mapping). */
  kind: "person" | "organization" | "agent";
  /** The display title (FN, or the documented derivation). */
  title: string;
  givenName: string | null;
  familyName: string | null;
  jobTitle: string | null;
  /** The organization NAME (worksAt resolves/creates the node). */
  org: string | null;
  website: string | null;
  emails: VCardChannel[];
  phones: VCardChannel[];
  addresses: VCardChannel[];
  uid: string | null;
  rev: string | null;
  /** Human-readable loss entries (unsupported properties, dropped
   *  components) — reported, never silently dropped. */
  losses: string[];
}

/** Transport/preference TYPE tokens every reader ignores (documented). */
const IGNORABLE_TYPES = new Set(["internet", "x400", "voice", "pref"]);

/** The TYPE token → qualifier mapping (the documented vocabulary). */
function typeToKind(token: string): string | null {
  const lower = token.toLowerCase();
  if (lower === "cell" || lower === "mobile") return "mobile";
  if (lower === "work" || lower === "home" || lower === "fax" || lower === "pager") return lower;
  return null;
}

/** Map a property's TYPE params to one qualifier + per-card losses. */
function qualifierOf(property: VCardProperty, losses: string[]): string | null {
  const types = (property.params["TYPE"] ?? []).map((token) => token.trim()).filter(Boolean);
  let kind: string | null = null;
  for (const token of types) {
    const mapped = typeToKind(token);
    if (mapped !== null) {
      if (kind === null) kind = mapped;
      else if (kind !== mapped) losses.push(`${property.name}: extra TYPE "${token}" dropped (qualifier "${kind}" kept)`);
      continue;
    }
    if (IGNORABLE_TYPES.has(token.toLowerCase())) continue;
    if (kind === null) {
      // A custom type survives verbatim as the qualifier.
      kind = token;
    } else {
      losses.push(`${property.name}: custom TYPE "${token}" dropped (qualifier "${kind}" kept)`);
    }
  }
  return kind;
}

function firstProperty(card: ParsedCard, name: string): VCardProperty | undefined {
  return card.properties.find((property) => property.name === name);
}

function allProperties(card: ParsedCard, name: string): VCardProperty[] {
  return card.properties.filter((property) => property.name === name);
}

/** Properties the mapping consumes (everything else reports a loss). */
const MAPPED_PROPERTIES = new Set([
  "FN",
  "N",
  "ORG",
  "TITLE",
  "EMAIL",
  "TEL",
  "ADR",
  "URL",
  "UID",
  "REV",
  "KIND",
  "VERSION",
  "PRODID",
]);

/** Split a structured value on UNESCAPED semicolons (the parser already
 *  unescaped `\;` to `;`, so a literal semicolon inside a component is
 *  indistinguishable — the 4.0 escape round-trip re-escapes on export; the
 *  flatten is documented). */
function components(value: string): string[] {
  return value.split(";").map((component) => component.trim());
}

/** Map one parsed card to the contact record (+ its loss list). */
export function cardToContact(card: ParsedCard): VCardContact {
  const losses: string[] = [];

  // KIND (4.0): org → organization; anything non-individual → bare agent.
  const kindValue = firstProperty(card, "KIND")?.value.trim().toLowerCase() ?? "";
  const kind: VCardContact["kind"] =
    kindValue === "org"
      ? "organization"
      : kindValue === "" || kindValue === "individual" || kindValue === "person"
        ? "person"
        : "agent";
  if (kind === "agent") losses.push(`KIND "${kindValue}" has no contact class — imported as a bare agent`);

  // N → the optional structured split.
  const n = firstProperty(card, "N");
  let familyName: string | null = null;
  let givenName: string | null = null;
  if (n !== undefined) {
    const [family = "", given = "", additional = "", prefix = "", suffix = ""] = components(n.value);
    familyName = family === "" ? null : family;
    givenName = given === "" ? null : given;
    if (additional !== "") losses.push(`N additional name "${additional}" not mapped`);
    if (prefix !== "") losses.push(`N prefix "${prefix}" not mapped`);
    if (suffix !== "") losses.push(`N suffix "${suffix}" not mapped`);
  }

  // FN → the title; the documented derivation when absent.
  const fn = firstProperty(card, "FN")?.value.trim() ?? "";
  const orgProp = firstProperty(card, "ORG");
  const orgName = orgProp !== undefined ? (components(orgProp.value)[0] ?? "") : "";
  if (orgProp !== undefined && (components(orgProp.value)[1] ?? "") !== "") {
    losses.push(`ORG department "${components(orgProp.value)[1]}" not mapped`);
  }

  const channels = (name: string): VCardChannel[] =>
    allProperties(card, name)
      .map((property) => ({ value: property.value.trim(), kind: qualifierOf(property, losses) }))
      .filter((channel) => channel.value !== "");

  const emails = channels("EMAIL");
  const phones = channels("TEL");
  const addresses = allProperties(card, "ADR")
    .map((property) => ({
      value: components(property.value).filter((component) => component !== "").join(", "),
      kind: qualifierOf(property, losses),
    }))
    .filter((channel) => channel.value !== "");

  const urls = allProperties(card, "URL").map((property) => property.value.trim()).filter(Boolean);
  const website = urls[0] ?? null;
  for (const extra of urls.slice(1)) losses.push(`URL "${extra}" not mapped (Website is single-value)`);

  const derivedTitle =
    fn !== ""
      ? fn
      : [givenName, familyName].filter(Boolean).join(" ") !== ""
        ? [givenName, familyName].filter(Boolean).join(" ")
        : kind === "organization" && orgName !== ""
          ? orgName
          : (emails[0]?.value ?? "");
  if (fn === "") {
    losses.push(
      derivedTitle === ""
        ? "FN missing and nothing to derive a title from"
        : `FN missing — title derived ("${derivedTitle}")`,
    );
  }

  // Every unmapped property reports (PHOTO/NOTE/BDAY/X-…), once per name.
  const unmapped = new Set<string>();
  for (const property of card.properties) {
    if (MAPPED_PROPERTIES.has(property.name) || unmapped.has(property.name)) continue;
    unmapped.add(property.name);
    losses.push(`${property.name} not supported — value not imported`);
  }

  return {
    kind,
    title: derivedTitle,
    givenName,
    familyName,
    jobTitle: firstProperty(card, "TITLE")?.value.trim() || null,
    org: kind === "organization" ? null : orgName === "" ? null : orgName,
    website,
    emails,
    phones,
    addresses,
    uid: firstProperty(card, "UID")?.value.trim() || null,
    rev: firstProperty(card, "REV")?.value.trim() || null,
    losses,
  };
}
