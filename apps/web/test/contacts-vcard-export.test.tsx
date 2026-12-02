/**
 * vCard export e2e (contacts-management slice 4): the hub's export builds
 * the workspace's contacts into one strict-valid vCard 4.0 document —
 * verified with the independent RFC 6350 parser — and a full
 * export → import round-trip through the real client preserves the
 * supported mapping (and writes no duplicates).
 */

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";

import { MemoryRelay, MemoryTransport } from "@notees/sync";
import { SYSTEM_CLASS_UUIDS, SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { listContactRows } from "../src/features/contacts/contactsModel.js";
import { ensureContactFamily } from "../src/features/contacts/contactFamily.js";
import { applyVCardImport, planVCardImportForClient } from "../src/features/contacts/vcardImport.js";
import { buildExportContacts, exportContactsVCard } from "../src/features/contacts/vcardExport.js";
import { parseStrictVCard } from "../../../packages/export/test/vcard-rfc6350.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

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

describe("vCard export e2e", () => {
  it("exports the workspace's contacts as a strict-valid 4.0 document", async () => {
    const client = await seedClient();
    const adaId = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Ada Lovelace",
    });
    const orgId = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.organization],
      name: "Analytical Engines Ltd",
    });
    await client.setProperty(adaId, SYSTEM_PROPERTY_UUIDS.email, "ada@engines.example", 0, {
      kind: "work",
    });
    await client.setProperty(adaId, SYSTEM_PROPERTY_UUIDS.jobTitle, "Chief Mathematician", 0);
    await client.setProperty(adaId, SYSTEM_PROPERTY_UUIDS.worksAt, { nodeId: orgId }, 0);
    await client.setProperty(orgId, SYSTEM_PROPERTY_UUIDS.website, "https://engines.example", 0);

    const { text, losses } = exportContactsVCard(client);
    expect(losses).toEqual([]);
    const cards = parseStrictVCard(text); // the INDEPENDENT parser
    expect(cards).toHaveLength(2);
    const ada = cards.find((card) =>
      card.properties.some((property) => property.name === "FN" && property.value === "Ada Lovelace"),
    )!;
    const get = (name: string) => ada.properties.find((property) => property.name === name);
    expect(get("EMAIL")?.value).toBe("ada@engines.example");
    expect(get("EMAIL")?.params["TYPE"]).toEqual(["work"]);
    expect(get("TITLE")?.value).toBe("Chief Mathematician");
    expect(get("ORG")?.value).toBe("Analytical Engines Ltd");
    // The native contact's UID is its node id.
    expect(get("UID")?.value).toBe(`urn:uuid:${adaId}`);
    const org = cards.find((card) =>
      card.properties.some(
        (property) => property.name === "FN" && property.value === "Analytical Engines Ltd",
      ),
    )!;
    expect(org.properties.find((property) => property.name === "KIND")?.value).toBe("org");
  });

  it("a full export → import round-trip preserves the mapping and duplicates nothing", async () => {
    const client = await seedClient();
    const adaId = await client.createObject({
      isEmbedded: false,
      classIds: [SYSTEM_CLASS_UUIDS.person],
      name: "Ada Lovelace",
    });
    await client.setProperty(adaId, SYSTEM_PROPERTY_UUIDS.email, "ada@engines.example", 0, {
      kind: "work",
    });
    await client.setProperty(adaId, SYSTEM_PROPERTY_UUIDS.givenName, "Ada", 0);
    await client.setProperty(adaId, SYSTEM_PROPERTY_UUIDS.familyName, "Lovelace", 0);

    const { text } = exportContactsVCard(client);

    // Round-trip into a FRESH workspace: the same contact data lands.
    const fresh = await seedClient();
    const plan = await planVCardImportForClient(fresh, text);
    expect(plan.creates.map((create) => create.title)).toEqual(["Ada Lovelace"]);
    await applyVCardImport(fresh, plan);
    const ada = listContactRows(fresh).find((row) => row.title === "Ada Lovelace")!;
    expect(ada.emails).toMatchObject([{ text: "ada@engines.example", kind: "work" }]);
    const props = fresh.getEffectiveProperties(ada.id);
    expect(props.find((row) => row.propertySchemaId === SYSTEM_PROPERTY_UUIDS.givenName)?.value).toBe("Ada");

    // Re-importing the export into the ORIGINATING workspace reconciles by
    // the urn:uuid UID — zero creates, zero duplicate contacts.
    const back = await planVCardImportForClient(client, text);
    expect(back.creates).toEqual([]);
    await applyVCardImport(client, back);
    expect(listContactRows(client).filter((row) => row.title === "Ada Lovelace")).toHaveLength(1);
  });

  it("an imported contact re-exports with its original UID (externalKey continuity)", async () => {
    const client = await seedClient();
    const file = `BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:external-uid-1\r\nFN:Grace Hopper\r\nEMAIL;TYPE=work:grace@navy.example\r\nEND:VCARD\r\n`;
    await applyVCardImport(client, await planVCardImportForClient(client, file));
    const grace = buildExportContacts(client).find((entry) => entry.title === "Grace Hopper")!;
    expect(grace.externalKey).toBe("urn:uuid:external-uid-1");
    const { text } = exportContactsVCard(client);
    expect(text).toContain("UID:urn:uuid:external-uid-1");
    // And the re-import of THAT export reconciles by the same ref.
    const back = await planVCardImportForClient(client, text);
    expect(back.creates).toEqual([]);
  });
});
