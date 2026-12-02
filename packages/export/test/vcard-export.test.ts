/**
 * vCard export tests (contacts-management slice 4): the 4.0 serializer
 * verified against the INDEPENDENT strict RFC 6350 parser
 * (test/vcard-rfc6350.ts — a second implementation, never the importer's
 * reader), the escaping/folding round-trips, the loss report, and the
 * export → import preservation of the supported mapping (including the
 * urn:uuid self-match that makes a native contact's round-trip an update,
 * never a duplicate).
 */

import { describe, expect, it } from "vitest";

import {
  serializeVCard,
  type VCardExportContact,
} from "../src/index.js";
import { parseStrictVCard, strictComponents } from "./vcard-rfc6350.js";
import { FakeWorkspace, planFile } from "./vcard-testkit.js";
import { parseVCard, planVCardImport } from "../src/index.js";
import { makeMint } from "./vcard-testkit.js";

const NOW = "2026-12-02T10:00:00Z";

function contact(overrides: Partial<VCardExportContact> = {}): VCardExportContact {
  return {
    nodeId: "0192a000-0000-7000-8000-00000000c001",
    title: "Ada Lovelace",
    kind: "person",
    givenName: "Ada",
    familyName: "Lovelace",
    jobTitle: "Chief Mathematician",
    orgs: ["Analytical Engines Ltd"],
    website: "https://ada.example",
    emails: [
      { value: "ada@engines.example", kind: "work" },
      { value: "ada@lovelace.example", kind: null },
    ],
    phones: [{ value: "+44 7700 900000", kind: "mobile" }],
    addresses: [{ value: "12 St James's Square, London", kind: "home" }],
    externalKey: null,
    ...overrides,
  };
}

describe("serializeVCard — strict independent parse", () => {
  it("emits a strict-valid 4.0 card with the full mapping", () => {
    const { text, losses } = serializeVCard([contact()], { now: NOW });
    expect(losses).toEqual([]);
    const cards = parseStrictVCard(text);
    expect(cards).toHaveLength(1);
    const props = cards[0]!.properties;
    const get = (name: string) => props.find((property) => property.name === name);
    expect(get("VERSION")?.value).toBe("4.0");
    expect(get("FN")?.value).toBe("Ada Lovelace");
    expect(strictComponents(get("N")!.value)).toEqual(["Lovelace", "Ada", "", "", ""]);
    expect(get("ORG")?.value).toBe("Analytical Engines Ltd");
    expect(get("TITLE")?.value).toBe("Chief Mathematician");
    expect(get("URL")?.value).toBe("https://ada.example");
    expect(get("REV")?.value).toBe(NOW);
    // The native contact keys on urn:uuid:<node id>.
    expect(get("UID")?.value).toBe("urn:uuid:0192a000-0000-7000-8000-00000000c001");
    const emails = props.filter((property) => property.name === "EMAIL");
    expect(emails.map((email) => [email.value, email.params["TYPE"]?.[0] ?? null])).toEqual([
      ["ada@engines.example", "work"],
      ["ada@lovelace.example", null],
    ]);
    // mobile rides the registered "cell" token.
    const tel = get("TEL");
    expect(tel?.params["TYPE"]).toEqual(["cell"]);
    // ADR rides the street component (the documented flatten).
    const adr = get("ADR");
    expect(adr?.params["TYPE"]).toEqual(["home"]);
    expect(strictComponents(adr!.value)[2]).toBe("12 St James's Square, London");
    // No KIND on a person (the individual default).
    expect(get("KIND")).toBeUndefined();
  });

  it("emits KIND:org on organizations and one ORG line per worksAt target", () => {
    const { text } = serializeVCard(
      [contact({ kind: "organization", orgs: ["Parent Org", "Sister Org"], givenName: null, familyName: null })],
      { now: NOW },
    );
    const props = parseStrictVCard(text)[0]!.properties;
    expect(props.find((property) => property.name === "KIND")?.value).toBe("org");
    expect(props.filter((property) => property.name === "ORG").map((property) => property.value)).toEqual([
      "Parent Org",
      "Sister Org",
    ]);
    expect(props.find((property) => property.name === "N")).toBeUndefined();
  });

  it("escapes and refolds special text losslessly", () => {
    const tricky = 'Comma, Semi; Back\\slash "quoted"\nNewline — and a very long tail that pushes the line past seventy-five octets for the folder';
    const { text } = serializeVCard([contact({ title: tricky })], { now: NOW });
    // The raw document is folded (no physical line over 75 octets)…
    const encoder = new TextEncoder();
    for (const physical of text.split("\r\n")) {
      expect(encoder.encode(physical).length).toBeLessThanOrEqual(75);
    }
    // …and the strict parser restores the exact value.
    const props = parseStrictVCard(text)[0]!.properties;
    expect(props.find((property) => property.name === "FN")?.value).toBe(tricky);
  });

  it("quotes parameter values that carry structural characters", () => {
    const { text } = serializeVCard(
      [contact({ emails: [{ value: "x@y.example", kind: "x-custom,with,commas" }] })],
      { now: NOW },
    );
    const email = parseStrictVCard(text)[0]!.properties.find((property) => property.name === "EMAIL");
    expect(email?.params["TYPE"]).toEqual(["x-custom,with,commas"]);
  });

  it("a fingerprint-keyed contact exports its externalKey as the UID", () => {
    const { text } = serializeVCard([contact({ externalKey: "fp:0123456789abcdef" })], { now: NOW });
    const uid = parseStrictVCard(text)[0]!.properties.find((property) => property.name === "UID");
    expect(uid?.value).toBe("fp:0123456789abcdef");
  });

  it("reports losses: titleless cards are skipped, empty values dropped", () => {
    const { text, losses } = serializeVCard(
      [
        contact({ title: "  " }),
        contact({ emails: [{ value: "  ", kind: null }] }),
      ],
      { now: NOW },
    );
    expect(losses).toHaveLength(2);
    expect(losses[0]).toContain("no display title");
    expect(losses[1]).toContain("empty EMAIL value");
    // The second contact still exported (its blank email dropped).
    expect(parseStrictVCard(text)).toHaveLength(1);
  });
});

describe("export → import round-trip", () => {
  it("the supported mapping survives export → import (through the tolerant reader)", () => {
    const original = contact();
    const { text } = serializeVCard([original], { now: NOW });
    const ws = new FakeWorkspace();
    const { cards, errors } = parseVCard(text);
    expect(errors).toEqual([]);
    const plan = planVCardImport(cards, errors, ws, { mintId: makeMint() });
    // Ada + the worksAt organization the import find-or-creates.
    expect(plan.creates.map((create) => create.title)).toEqual(["Ada Lovelace", "Analytical Engines Ltd"]);
    ws.apply(plan.ops);
    const node = [...ws.nodes.values()].find((entry) => entry.title === "Ada Lovelace")!;
    expect(node.givenName).toBe("Ada");
    expect(node.familyName).toBe("Lovelace");
    expect(node.jobTitle).toBe("Chief Mathematician");
    expect(node.website).toBe("https://ada.example");
    expect(node.emails.map((channel) => [channel.value, channel.kind])).toEqual([
      ["ada@engines.example", "work"],
      ["ada@lovelace.example", null],
    ]);
    // cell → mobile on the way back in.
    expect(node.phones.map((channel) => [channel.value, channel.kind])).toEqual([
      ["+44 7700 900000", "mobile"],
    ]);
    expect(node.addresses.map((channel) => [channel.value, channel.kind])).toEqual([
      ["12 St James's Square, London", "home"],
    ]);
    // worksAt resolves to the org node the import created.
    expect(node.worksAt).toHaveLength(1);
    expect(ws.nodes.get(node.worksAt[0]!)?.title).toBe("Analytical Engines Ltd");
  });

  it("a native contact's export re-imports as an UPDATE (urn:uuid self-match), never a duplicate", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "multi.vcf").ops);
    const before = ws.nodes.size;
    // Export Ada from the fake workspace (the adapter's build, in miniature).
    const ada = [...ws.nodes.values()].find((node) => node.title === "Ada Lovelace")!;
    const ref = [...ws.refs.entries()].find(([, nodeId]) => nodeId === ada.id)![0];
    const { text } = serializeVCard(
      [
        {
          nodeId: ada.id,
          title: ada.title,
          kind: ada.kind,
          givenName: ada.givenName,
          familyName: ada.familyName,
          jobTitle: ada.jobTitle,
          orgs: ada.worksAt.map((id) => ws.nodes.get(id)?.title ?? id),
          website: ada.website,
          emails: ada.emails.map(({ value, kind }) => ({ value, kind })),
          phones: ada.phones.map(({ value, kind }) => ({ value, kind })),
          addresses: ada.addresses.map(({ value, kind }) => ({ value, kind })),
          externalKey: ref.replace("vcard:contact:", ""),
        },
      ],
      { now: NOW },
    );
    // The exported UID is the ORIGINAL externalKey (a UID card here).
    expect(text).toContain(`UID:${ref.replace("vcard:contact:", "")}`);
    const { cards, errors } = parseVCard(text);
    const plan = planVCardImport(cards, errors, ws, { mintId: makeMint() });
    // No creates — the ref reconciles; the file carries nothing new.
    expect(plan.creates).toEqual([]);
    expect(plan.ops.filter((op) => op.kind === "create")).toEqual([]);
    expect(ws.nodes.size).toBe(before);
  });

  it("a urn:uuid UID naming an existing node reconciles even without a prior ref", () => {
    // A contact that was never imported (no external ref) exports with
    // UID urn:uuid:<node id>; importing it back reconciles onto the node.
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "uidless.vcf").ops);
    const alan = [...ws.nodes.values()].find((node) => node.title === "Alan Turing")!;
    const { text } = serializeVCard(
      [
        {
          nodeId: alan.id,
          title: "Alan Turing",
          kind: "person",
          givenName: null,
          familyName: null,
          jobTitle: "Codebreaker",
          orgs: [],
          website: null,
          emails: [],
          phones: [],
          addresses: [],
          externalKey: null,
        },
      ],
      { now: NOW },
    );
    const { cards, errors } = parseVCard(text);
    const plan = planVCardImport(cards, errors, ws, { mintId: makeMint() });
    expect(plan.creates).toEqual([]);
    // The fill lands on the EXISTING node + the ref maps.
    ws.apply(plan.ops);
    expect(ws.nodes.get(alan.id)?.jobTitle).toBe("Codebreaker");
    expect(ws.resolveRef(`vcard:contact:urn:uuid:${alan.id}`)).toBe(alan.id);
  });

  it("a custom qualifier round-trips verbatim through TYPE", () => {
    const { text } = serializeVCard(
      [contact({ emails: [{ value: "x@y.example", kind: "x-company" }] })],
      { now: NOW },
    );
    const ws = new FakeWorkspace();
    const { cards, errors } = parseVCard(text);
    const plan = planVCardImport(cards, errors, ws, { mintId: makeMint() });
    ws.apply(plan.ops);
    const node = [...ws.nodes.values()].find((entry) => entry.title === "Ada Lovelace")!;
    expect(node.emails[0]).toMatchObject({ value: "x@y.example", kind: "x-company" });
  });
});
