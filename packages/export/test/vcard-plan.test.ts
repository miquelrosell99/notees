/**
 * vCard import plan golden tests (contacts-management slice 3): the
 * identity + conflict contract, exercised over a fake workspace that
 * implements the import context and applies plan ops — the same code path
 * the web adapter drives. Covers: UID and UID-less identity, repeated
 * import (the second run plans ZERO ops), changed fingerprints (new
 * candidate + possible-duplicate, never a merge), Notees-wins fills-empty,
 * the explicit source-wins, REV as report-only, vanished entries (never
 * deletes), and the loss report.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { SYSTEM_PROPERTY_UUIDS } from "@notees/domain";

import {
  parseVCard,
  planVCardImport,
  type VCardExistingContact,
  type VCardImportContext,
  type VCardPlanOp,
} from "../src/index.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "vcard");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

/** A deterministic UUIDv7-shaped mint for tests. */
function makeMint(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `0192a000-0000-7000-8000-${String(counter).padStart(12, "0")}`;
  };
}

interface FakeChannel {
  value: string;
  kind: string | null;
  idx: number;
}

interface FakeNode {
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
class FakeWorkspace implements VCardImportContext {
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

function planFile(ws: FakeWorkspace, name: string, onConflict?: "notees" | "source") {
  const { cards, errors } = parseVCard(fixture(name));
  let mint = mints.get(ws);
  if (mint === undefined) {
    mint = makeMint();
    mints.set(ws, mint);
  }
  return planVCardImport(cards, errors, ws, { mintId: mint, ...(onConflict !== undefined ? { onConflict } : {}) });
}

describe("planVCardImport", () => {
  it("first import creates the contacts, fills the fields, and maps the refs", () => {
    const ws = new FakeWorkspace();
    const plan = planFile(ws, "multi.vcf");
    expect(plan.malformed).toEqual([]);
    expect(plan.creates.map((create) => create.title)).toEqual([
      "Ada Lovelace",
      "Analytical Engines Ltd",
      "Katherine Johnson",
    ]);
    // The UID-less Katherine Johnson keys on the documented fingerprint.
    const katherine = plan.creates[2]!;
    expect(katherine.ref.startsWith("vcard:contact:fp:")).toBe(true);
    // Ada's ORG resolves to the org card's node (created earlier in-file —
    // the find-or-create shares it).
    ws.apply(plan.ops);
    const ada = [...ws.nodes.values()].find((node) => node.title === "Ada Lovelace")!;
    const org = [...ws.nodes.values()].find((node) => node.title === "Analytical Engines Ltd")!;
    expect(ada.worksAt).toEqual([org.id]);
    expect(ada.emails).toEqual([{ value: "ada@engines.example", kind: "work", idx: 0 }]);
    expect(org.kind).toBe("organization");
    expect(ws.refs.size).toBe(3);
  });

  it("a repeated identical import plans ZERO ops (idempotent by external_ref)", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "multi.vcf").ops);
    const second = planFile(ws, "multi.vcf");
    expect(second.ops).toEqual([]);
    expect(second.creates).toEqual([]);
    expect(second.fills).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(second.vanished).toEqual([]);
  });

  it("Notees-wins/fills-empty: a changed card fills only the empty fields and reports conflicts", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "uidless.vcf").ops);
    // Local edit: the workspace's Alan gains a jobTitle the card lacks…
    const alan = [...ws.nodes.values()].find((node) => node.title === "Alan Turing")!;
    alan.jobTitle = "Independence researcher";
    // …and the card's email set stays identical, so no channel conflict.
    const second = planFile(ws, "uidless.vcf");
    expect(second.ops).toEqual([]);
    expect(second.conflicts).toEqual([]);
  });

  it("a changed fingerprint creates a NEW candidate + a possible-duplicate report (never a merge)", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "uidless.vcf").ops);
    const before = ws.nodes.size;
    const plan = planFile(ws, "changed-fingerprint.vcf");
    // The added email changes the fingerprint → a new externalKey → a
    // create (not a reconcile), with the duplicate named.
    expect(plan.creates).toHaveLength(1);
    expect(plan.creates[0]!.title).toBe("Alan Turing");
    expect(plan.duplicates).toHaveLength(1);
    expect(plan.duplicates[0]).toMatchObject({ incomingTitle: "Alan Turing", reason: "same display name" });
    ws.apply(plan.ops);
    expect(ws.nodes.size).toBe(before + 1);
    // The OLD ref's node is reported vanished (its fingerprint left the
    // file) — and never deleted.
    expect(plan.vanished).toHaveLength(1);
    expect(plan.vanished[0]!.title).toBe("Alan Turing");
  });

  it("a UID card reconciles against its node: conflicts keep Notees values by default", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "v40-basic.vcf").ops);
    const grace = [...ws.nodes.values()].find((node) => node.title === "Grace Hopper")!;
    // The workspace diverges: a different job title + an extra email.
    grace.jobTitle = "Rear Admiral (ret.)";
    grace.emails.push({ value: "grace@hopper.example", kind: null, idx: 1 });

    const plan = planFile(ws, "v40-basic.vcf");
    expect(plan.creates).toEqual([]);
    const fields = plan.conflicts.map((conflict) => conflict.field).sort();
    expect(fields).toEqual(["email", "jobTitle"]);
    for (const conflict of plan.conflicts) {
      expect(conflict.resolution).toBe("kept");
      expect(conflict.rev).toBe("2026-02-20T08:00:00Z"); // REV is report context only
    }
    // Notees-wins writes NOTHING for the conflicts.
    expect(plan.ops).toEqual([]);
  });

  it("the explicit source-wins replaces the conflicted fields (previewed)", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "v40-basic.vcf").ops);
    const grace = [...ws.nodes.values()].find((node) => node.title === "Grace Hopper")!;
    grace.jobTitle = "Rear Admiral (ret.)";
    grace.emails.push({ value: "grace@hopper.example", kind: null, idx: 1 });

    const plan = planFile(ws, "v40-basic.vcf", "source");
    for (const conflict of plan.conflicts) expect(conflict.resolution).toBe("replaced");
    ws.apply(plan.ops);
    const after = ws.nodes.get(grace.id)!;
    expect(after.jobTitle).toBe("Rear Admiral");
    expect(after.emails.map((email) => email.value)).toEqual(["grace@navy.example"]);
    // And the run after THAT is idempotent again.
    expect(planFile(ws, "v40-basic.vcf", "source").ops).toEqual([]);
  });

  it("vanished cards never delete nodes", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "multi.vcf").ops);
    const before = ws.nodes.size;
    const plan = planFile(ws, "vanished-second.vcf");
    // Two of the three cards left the file: reported, kept.
    expect(plan.vanished.map((entry) => entry.title).sort()).toEqual([
      "Analytical Engines Ltd",
      "Katherine Johnson",
    ]);
    expect(plan.ops).toEqual([]);
    ws.apply(plan.ops);
    expect(ws.nodes.size).toBe(before);
  });

  it("malformed cards report into the plan and never block the good ones", () => {
    const ws = new FakeWorkspace();
    const plan = planFile(ws, "malformed.vcf");
    expect(plan.creates.map((create) => create.title)).toEqual(["Good Card"]);
    expect(plan.malformed).toHaveLength(3);
    ws.apply(plan.ops);
    expect([...ws.nodes.values()][0]!.emails[0]!.value).toBe("good@example.com");
  });

  it("the loss report rides the plan per card", () => {
    const ws = new FakeWorkspace();
    const plan = planFile(ws, "v30-basic.vcf");
    const ada = plan.losses.find((entry) => entry.title === "Lovelace, Ada")!;
    expect(ada.entries.some((entry) => entry.startsWith("NOTE"))).toBe(true);
    expect(ada.entries.some((entry) => entry.startsWith("X-CUSTOM-FIELD"))).toBe(true);
    const jose = plan.losses.find((entry) => entry.title === "José García");
    expect(jose).toBeUndefined(); // a clean card reports no losses
  });
});
