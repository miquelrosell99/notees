/**
 * Shared test kit for the vCard suites: a deterministic UUIDv7-shaped mint
 * and the fake workspace (nodes + external refs + an op interpreter)
 * implementing the import context — the same code path the web adapter
 * drives, in miniature.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import {
  parseVCard,
  planVCardImport,
  type VCardExistingContact,
  type VCardImportContext,
  type VCardPlanOp,
} from "../src/index.js";

/** A deterministic UUIDv7-shaped mint for tests. */
export function makeMint(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `0192a000-0000-7000-8000-${String(counter).padStart(12, "0")}`;
  };
}

export interface FakeChannel {
  value: string;
  kind: string | null;
  idx: number;
}

export interface FakeNode {
  id: string;
  title: string;
  kind: "person" | "organization" | "agent";
  givenName: string | null;
  familyName: string | null;
  jobTitle: string | null;
  website: string | null;
  emails: FakeChannel[];
  phones: FakeChannel[];
  addresses: FakeChannel[];
  worksAt: string[];
}

/** The fake workspace: nodes + external refs + an op interpreter. */
export class FakeWorkspace implements VCardImportContext {
  nodes = new Map<string, FakeNode>();
  refs = new Map<string, string>();

  resolveRef(ref: string): string | null {
    return this.refs.get(ref) ?? null;
  }

  getContact(nodeId: string): VCardExistingContact | null {
    const node = this.nodes.get(nodeId);
    if (node === undefined) return null;
    return {
      nodeId,
      title: node.title,
      kind: node.kind,
      givenName: node.givenName,
      familyName: node.familyName,
      jobTitle: node.jobTitle,
      website: node.website,
      emails: node.emails.map((channel) => ({ ...channel })),
      phones: node.phones.map((channel) => ({ ...channel })),
      addresses: node.addresses.map((channel) => ({ ...channel })),
      worksAt: node.worksAt.map((id) => ({ id, title: this.nodes.get(id)?.title ?? id })),
    };
  }

  listImportedRefs(): Array<{ ref: string; nodeId: string }> {
    return [...this.refs.entries()]
      .filter(([ref]) => ref.startsWith("vcard:contact:"))
      .map(([ref, nodeId]) => ({ ref, nodeId }))
      .sort((a, b) => a.ref.localeCompare(b.ref));
  }

  findOrganizationByName(name: string): string | null {
    const needle = name.trim().toLowerCase();
    for (const node of this.nodes.values()) {
      if (node.kind === "organization" && node.title.trim().toLowerCase() === needle) return node.id;
    }
    return null;
  }

  /** Apply plan ops (the web adapter's translation, in miniature). */
  apply(ops: VCardPlanOp[]): void {
    const channelList = (node: FakeNode, schemaId: string): FakeChannel[] =>
      schemaId === SYSTEM_PROPERTY_UUIDS.email
        ? node.emails
        : schemaId === SYSTEM_PROPERTY_UUIDS.phone
          ? node.phones
          : node.addresses;
    for (const op of ops) {
      switch (op.kind) {
        case "create":
          this.nodes.set(op.id, {
            id: op.id,
            title: op.title,
            kind: op.classKind,
            givenName: null,
            familyName: null,
            jobTitle: null,
            website: null,
            emails: [],
            phones: [],
            addresses: [],
            worksAt: [],
          });
          break;
        case "updateTitle":
          this.nodes.get(op.nodeId)!.title = op.title;
          break;
        case "setProperty": {
          const node = this.nodes.get(op.nodeId)!;
          const kind =
            typeof op.metadata === "object" && op.metadata !== null
              ? ((op.metadata as { kind?: string }).kind ?? null)
              : null;
          if (
            op.propertySchemaId === SYSTEM_PROPERTY_UUIDS.email ||
            op.propertySchemaId === SYSTEM_PROPERTY_UUIDS.phone ||
            op.propertySchemaId === SYSTEM_PROPERTY_UUIDS.address
          ) {
            channelList(node, op.propertySchemaId).push({
              value: String(op.value),
              kind,
              idx: op.idx,
            });
          } else if (op.propertySchemaId === SYSTEM_PROPERTY_UUIDS.worksAt) {
            node.worksAt.push((op.value as { nodeId: string }).nodeId);
          } else if (op.propertySchemaId === SYSTEM_PROPERTY_UUIDS.givenName) {
            node.givenName = String(op.value);
          } else if (op.propertySchemaId === SYSTEM_PROPERTY_UUIDS.familyName) {
            node.familyName = String(op.value);
          } else if (op.propertySchemaId === SYSTEM_PROPERTY_UUIDS.jobTitle) {
            node.jobTitle = String(op.value);
          } else if (op.propertySchemaId === SYSTEM_PROPERTY_UUIDS.website) {
            node.website = String(op.value);
          }
          break;
        }
        case "unsetProperty": {
          const node = this.nodes.get(op.nodeId)!;
          const list = channelList(node, op.propertySchemaId);
          const index = list.findIndex((channel) => channel.idx === op.idx);
          if (index >= 0) list.splice(index, 1);
          break;
        }
        case "setExternalRef":
          this.refs.set(op.ref, op.nodeId);
          break;
      }
    }
  }
}


/** One mint per workspace — ids never collide across an import sequence
 *  (the real adapter passes uuidv7). */
const mints = new WeakMap<FakeWorkspace, () => string>();

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "vcard");

export function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

/** Parse a fixture file and plan its import against the workspace. */
export function planFile(ws: FakeWorkspace, name: string, onConflict?: "notees" | "source") {
  const { cards, errors } = parseVCard(fixture(name));
  let mint = mints.get(ws);
  if (mint === undefined) {
    mint = makeMint();
    mints.set(ws, mint);
  }
  return planVCardImport(cards, errors, ws, { mintId: mint, ...(onConflict !== undefined ? { onConflict } : {}) });
}
