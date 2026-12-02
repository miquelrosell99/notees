/**
 * vCard parse + mapping golden tests (contacts-management slice 3): the
 * 3.x/4.0 reader, the escaped-text and quoted-printable shapes, the TYPE →
 * qualifier mapping, the loss recording, and the malformed-card taxonomy.
 * Fixtures live in test/fixtures/vcard/ (the .vcf files are the golden
 * corpus — the plan suite replays the same files).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { cardToContact, parseVCard } from "../src/index.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "vcard");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

describe("parseVCard", () => {
  it("parses a 3.0 card (bare params, escaped text) and a QP-encoded card", () => {
    const { cards, errors } = parseVCard(fixture("v30-basic.vcf"));
    expect(errors).toEqual([]);
    expect(cards).toHaveLength(2);
    const [ada, jose] = cards;
    expect(ada!.version).toBe("3.0");
    // Escaped comma in FN unescapes; the bare 3.0 params read as TYPE.
    expect(ada!.properties.find((p) => p.name === "FN")?.value).toBe("Lovelace, Ada");
    const tel = ada!.properties.find((p) => p.name === "TEL");
    expect(tel?.params["TYPE"]).toEqual(["WORK", "VOICE"]);
    // The quoted-printable card decodes UTF-8.
    expect(jose!.properties.find((p) => p.name === "FN")?.value).toBe("José García");
  });

  it("parses a 4.0 card with quoted TYPE params and structured values", () => {
    const { cards, errors } = parseVCard(fixture("v40-basic.vcf"));
    expect(errors).toEqual([]);
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.version).toBe("4.0");
    const tel = card.properties.find((p) => p.name === "TEL");
    expect(tel?.params["TYPE"]).toEqual(["cell", "voice"]);
    expect(card.properties.find((p) => p.name === "KIND")?.value).toBe("individual");
  });

  it("unfolds continuation lines", () => {
    const { cards } = parseVCard(
      "BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Folded\r\n Name\r\nEND:VCARD\r\n",
    );
    expect(cards[0]!.properties.find((p) => p.name === "FN")?.value).toBe("FoldedName");
  });

  it("reports malformed cards and keeps the good ones", () => {
    const { cards, errors } = parseVCard(fixture("malformed.vcf"));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.properties.find((p) => p.name === "FN")?.value).toBe("Good Card");
    expect(errors.map((error) => error.message)).toEqual([
      "missing VERSION — only vCard 3.x and 4.0 import",
      "unsupported VERSION 2.1 — only vCard 3.x and 4.0 import",
      "unterminated card — missing END:VCARD",
    ]);
  });
});

describe("cardToContact", () => {
  it("maps the full 3.0 card: split, org, channels + qualifiers, losses", () => {
    const { cards } = parseVCard(fixture("v30-basic.vcf"));
    const contact = cardToContact(cards[0]!);
    expect(contact.kind).toBe("person");
    expect(contact.title).toBe("Lovelace, Ada");
    expect(contact.givenName).toBe("Ada");
    expect(contact.familyName).toBe("Lovelace");
    expect(contact.jobTitle).toBe("Chief Mathematician");
    expect(contact.org).toBe("Analytical Engines Ltd");
    expect(contact.website).toBe("https://ada.example");
    expect(contact.emails).toEqual([
      { value: "ada@engines.example", kind: "work" },
      { value: "ada@lovelace.example", kind: "home" },
    ]);
    expect(contact.phones).toEqual([
      { value: "+44 20 7946 0000", kind: "work" },
      { value: "+44 7700 900000", kind: "mobile" },
    ]);
    expect(contact.addresses).toEqual([
      { value: "12 St James's Square, London, SW1Y 4RB, United Kingdom", kind: "work" },
    ]);
    expect(contact.uid).toBe("urn:uuid:3f4a5b6c-1111-4222-8333-944455556666");
    expect(contact.rev).toBe("2026-01-15T10:30:00Z");
    // The documented losses: N prefix/suffix, the ORG department, the
    // second URL, NOTE, the X- extension. VOICE/INTERNET are ignorable
    // transport types — never losses.
    expect(contact.losses).toEqual([
      'N additional name "Marie" not mapped',
      'N prefix "Dr." not mapped',
      'N suffix "PhD" not mapped',
      'ORG department "Research" not mapped',
      'URL "https://blog.ada.example" not mapped (Website is single-value)',
      "NOTE not supported — value not imported",
      "X-CUSTOM-FIELD not supported — value not imported",
    ]);
  });

  it("maps the 4.0 card: cell→mobile, custom kinds survive, BDAY reports", () => {
    const { cards } = parseVCard(fixture("v40-basic.vcf"));
    const contact = cardToContact(cards[0]!);
    expect(contact.kind).toBe("person");
    expect(contact.phones).toEqual([{ value: "+1 202 555 0100", kind: "mobile" }]);
    expect(contact.addresses).toEqual([
      { value: "3800 Fairfax Dr, Arlington, VA, 22203, USA", kind: "home" },
    ]);
    expect(contact.losses).toEqual([
      'N suffix "Rear Admiral" not mapped',
      "BDAY not supported — value not imported",
    ]);
  });

  it("maps KIND:org to the organization class with ORG as its own name", () => {
    const { cards } = parseVCard(fixture("multi.vcf"));
    const org = cardToContact(cards[1]!);
    expect(org.kind).toBe("organization");
    expect(org.title).toBe("Analytical Engines Ltd");
    expect(org.org).toBeNull();
    expect(org.emails).toEqual([{ value: "hello@engines.example", kind: null }]);
  });

  it("derives a missing FN from the N split and reports it", () => {
    const { cards } = parseVCard(
      "BEGIN:VCARD\nVERSION:4.0\nN:Turing;Alan;;;\nEMAIL:a@b.example\nEND:VCARD\n",
    );
    const contact = cardToContact(cards[0]!);
    expect(contact.title).toBe("Alan Turing");
    expect(contact.losses).toContain('FN missing — title derived ("Alan Turing")');
  });

  it("preserves an unrecognized TYPE verbatim as the qualifier", () => {
    const { cards } = parseVCard(
      "BEGIN:VCARD\nVERSION:4.0\nFN:X\nEMAIL;TYPE=work,x-company:x@y.example\nEND:VCARD\n",
    );
    const contact = cardToContact(cards[0]!);
    expect(contact.emails[0]).toEqual({ value: "x@y.example", kind: "work" });
    expect(contact.losses.some((loss) => loss.includes('custom TYPE "x-company" dropped'))).toBe(true);
  });
});
