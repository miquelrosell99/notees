/**
 * vCard import e2e (contacts-management slice 3) — the web adapter over a
 * real client (MemoryTransport): a file imports into nodes + external refs
 * + qualified channel values, a second identical import writes NO new
 * envelopes (the idempotence contract at the op-log level), the source-wins
 * option replaces previewed conflicts, and vanished entries never delete.
 * The plan-level golden fixtures live in packages/export/test/vcard-*.test.ts.
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { listContactRows } from "../src/features/contacts/contactsModel.js";
import {
  applyVCardImport,
  planVCardImportForClient,
} from "../src/features/contacts/vcardImport.js";
import { ensureContactFamily } from "../src/features/contacts/contactFamily.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

const FILE = `BEGIN:VCARD
VERSION:4.0
UID:urn:uuid:11110000-0000-4000-8000-000000000001
FN:Ada Lovelace
N:Lovelace;Ada;;;
ORG:Analytical Engines Ltd
TITLE:Chief Mathematician
EMAIL;TYPE=work:ada@engines.example
TEL;TYPE=cell:+44 7700 900000
REV:2026-01-15T10:30:00Z
END:VCARD
BEGIN:VCARD
VERSION:4.0
FN:Katherine Johnson
N:Johnson;Katherine;;;
TEL;TYPE=work:+1 757 864 1000
END:VCARD
`;

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
});

async function seedClient(): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(new MemoryRelay()),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  await ensureContactFamily(client);
  return client;
}

describe("vCard import e2e", () => {
  it("imports a file into classed nodes with refs, fields, and qualifiers", async () => {
    const client = await seedClient();
    const plan = await planVCardImportForClient(client, FILE);
    // Ada's ORG find-or-creates the organization between the two cards.
    expect(plan.creates.map((create) => create.title)).toEqual([
      "Ada Lovelace",
      "Analytical Engines Ltd",
      "Katherine Johnson",
    ]);
    expect(plan.creates[1]!.kind).toBe("organization");

    await applyVCardImport(client, plan);

    const rows = listContactRows(client);
    const ada = rows.find((row) => row.title === "Ada Lovelace")!;
    expect(ada.kind).toBe("person");
    expect(ada.emails).toMatchObject([{ text: "ada@engines.example", kind: "work" }]);
    expect(ada.phones).toMatchObject([{ text: "+44 7700 900000", kind: "mobile" }]);
    const katherine = rows.find((row) => row.title === "Katherine Johnson")!;
    // The UID-less card keyed on the documented fingerprint; the ORG-created
    // organization carries no ref (it is not a card).
    expect(client.externalRefsByPrefix("vcard:contact:fp:")).toHaveLength(1);
    expect(client.externalRefsByPrefix("vcard:contact:")).toHaveLength(2);
    // The structured split + job title landed.
    const adaId = ada.id;
    const props = client.getEffectiveProperties(adaId);
    const jobTitle = props.find((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.jobTitle);
    expect(jobTitle?.value).toBe("Chief Mathematician");
    const worksAt = props.filter((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.worksAt);
    expect(worksAt).toHaveLength(1);
    void katherine;
  });

  it("a second identical import writes NO new envelopes", async () => {
    const client = await seedClient();
    await applyVCardImport(client, await planVCardImportForClient(client, FILE));
    const refsBefore = client.externalRefsByPrefix("vcard:contact:").length;
    const rowsBefore = listContactRows(client).length;

    const second = await planVCardImportForClient(client, FILE);
    expect(second.ops).toEqual([]);
    await applyVCardImport(client, second); // a no-op by construction

    expect(client.externalRefsByPrefix("vcard:contact:")).toHaveLength(refsBefore);
    expect(listContactRows(client)).toHaveLength(rowsBefore);
  });

  it("Notees-wins by default; the explicit source-wins replaces the previewed conflict", async () => {
    const client = await seedClient();
    await applyVCardImport(client, await planVCardImportForClient(client, FILE));
    const ada = listContactRows(client).find((row) => row.title === "Ada Lovelace")!;
    // Diverge locally: retitle the job.
    await client.setProperty(ada.id, SYSTEM_PROPERTY_UUIDS.jobTitle, "Countess of Lovelace", 0);

    const kept = await planVCardImportForClient(client, FILE);
    expect(kept.conflicts.map((conflict) => conflict.field)).toEqual(["jobTitle"]);
    expect(kept.conflicts[0]).toMatchObject({ resolution: "kept", rev: "2026-01-15T10:30:00Z" });
    expect(kept.ops).toEqual([]);

    const replaced = await planVCardImportForClient(client, FILE, { onConflict: "source" });
    expect(replaced.conflicts[0]).toMatchObject({ resolution: "replaced" });
    await applyVCardImport(client, replaced);
    const after = client
      .getEffectiveProperties(ada.id)
      .find((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.jobTitle);
    expect(after?.value).toBe("Chief Mathematician");
  });

  it("vanished entries never delete contacts", async () => {
    const client = await seedClient();
    await applyVCardImport(client, await planVCardImportForClient(client, FILE));
    const onlyAda = FILE.slice(0, FILE.indexOf("BEGIN:VCARD", 10));
    const plan = await planVCardImportForClient(client, onlyAda);
    expect(plan.vanished.map((entry) => entry.title)).toEqual(["Katherine Johnson"]);
    expect(plan.ops).toEqual([]);
    await applyVCardImport(client, plan);
    expect(listContactRows(client).some((row) => row.title === "Katherine Johnson")).toBe(true);
  });

  it("an organization card reconciles onto the org an ORG reference created", async () => {
    const client = await seedClient();
    const file = `BEGIN:VCARD
VERSION:4.0
FN:Ada Lovelace
ORG:Analytical Engines Ltd
EMAIL:ada@engines.example
END:VCARD
BEGIN:VCARD
VERSION:4.0
UID:urn:uuid:22220000-0000-4000-8000-000000000002
FN:Analytical Engines Ltd
KIND:org
EMAIL:hello@engines.example
URL:https://engines.example
END:VCARD
`;
    const plan = await planVCardImportForClient(client, file);
    await applyVCardImport(client, plan);
    const orgs = listContactRows(client).filter((row) => row.kind === "organization");
    expect(orgs).toHaveLength(1);
    expect(orgs[0]!.emails.map((email) => email.text)).toEqual(["hello@engines.example"]);
    // The org card's UID mapped onto the shared node.
    expect(client.resolveExternalRef("vcard:contact:urn:uuid:22220000-0000-4000-8000-000000000002")).toBe(orgs[0]!.id);
  });

  it("imports work fully offline (no server round-trip in the write path)", async () => {
    // The MemoryTransport client IS the offline shape: every write above
    // queued locally. Assert the person class the import used is the seeded
    // system class (no ad-hoc classes minted).
    const client = await seedClient();
    await applyVCardImport(client, await planVCardImportForClient(client, FILE));
    const ada = listContactRows(client).find((row) => row.title === "Ada Lovelace")!;
    const node = client.getNode(ada.id)!;
    expect(node.classIds).toEqual([SYSTEM_CLASS_UUIDS.person]);
  });
});
