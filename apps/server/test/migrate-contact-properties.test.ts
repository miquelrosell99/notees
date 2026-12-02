/**
 * The contacts family property seed migration
 * (scripts/migrate-contact-properties.mts) — contacts-management slice 1.
 *
 * End-to-end harness in the migrate-pmid-property shape: the test builds a
 * scratch relay whose workspace predates the contacts roster (the
 * agent/person/organization classes + the person name split, NO contacts
 * schemas), then:
 *
 *  1. spawns the script WITHOUT --apply — the dry run prints the plan and
 *     writes nothing;
 *  2. exercises the exported plan functions in-process against the sync
 *     server's hydration shape (scratch store = snapshot + tail): the plan
 *     is exactly six propertySchema.create + six class.property.set
 *     envelopes with the seed's flags;
 *  3. spawns the script WITH --apply — the appended envelopes replay clean
 *     through a fresh hydration and the schemas + flagged binding rows land;
 *  4. re-runs --apply — idempotent: the second run plans nothing;
 *  5. converges a flag-drifted binding row (email unpinned/unpreviewed) via
 *     the patch arm.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { newEnvelope, type Envelope } from "@notees/protocol";
import {
  SYSTEM_CLASS_DISPLAY_NAMES,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_DISPLAY_NAMES,
  SYSTEM_PROPERTY_UUIDS,
} from "@notees/domain";
import { Store } from "../../../packages/store/src/index.ts";
import { betterSqlite3Backend } from "../../../packages/store/src/adapters/better-sqlite3.ts";

import { RelayStorage } from "../src/relay-storage.js";

import { buildEnvelopes, planContacts } from "../../../scripts/migrate-contact-properties.mts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TSX = join(REPO_ROOT, "apps", "server", "node_modules", ".bin", "tsx");
const MIGRATION_SCRIPT = "../../scripts/migrate-contact-properties.mts";

const WORKSPACE = "4b7d1a00-2222-4000-8000-0000000000c1";
const ACTOR = "51000000-0000-4000-8000-000000000099";
const DEVICE = "contacts-migration-test-device";

const AGENT_ID = SYSTEM_CLASS_UUIDS.agent;
const PERSON_ID = SYSTEM_CLASS_UUIDS.person;
const EMAIL_ID = SYSTEM_PROPERTY_UUIDS.email;
const WORKS_AT_ID = SYSTEM_PROPERTY_UUIDS.worksAt;

/** The pre-contacts fixture: the agent family + the person name split. */
function fixtureEnvelopes(): Envelope[] {
  const envelopes: Envelope[] = [];
  let t = 1727200000000;
  const step = () => (t += 1000);
  const text = (s: string) => [{ type: "text", text: s }];
  const push = (opType: string, payload: Record<string, unknown>) =>
    envelopes.push(
      newEnvelope({
        workspaceId: WORKSPACE,
        actorId: ACTOR,
        deviceId: DEVICE,
        hlc: { physical: step(), logical: 0 },
        opType,
        payload,
      }),
    );

  for (const name of ["agent", "person", "organization"] as const) {
    push("class.create", {
      classId: SYSTEM_CLASS_UUIDS[name],
      contentAst: text(SYSTEM_CLASS_DISPLAY_NAMES[name]),
    });
  }
  push("class.setExtends", { classId: PERSON_ID, parentClassIds: [AGENT_ID] });
  push("class.setExtends", {
    classId: SYSTEM_CLASS_UUIDS.organization,
    parentClassIds: [AGENT_ID],
  });
  push("propertySchema.create", {
    propertySchemaId: SYSTEM_PROPERTY_UUIDS.givenName,
    name: SYSTEM_PROPERTY_DISPLAY_NAMES.givenName,
    type: "text",
    scopeClassIds: [PERSON_ID],
  });
  push("class.property.set", {
    classId: PERSON_ID,
    propertySchemaId: SYSTEM_PROPERTY_UUIDS.givenName,
  });
  return envelopes;
}

interface CliResult {
  stdout: string;
  status: number;
}

/** Spawn the migration script exactly as the runbook documents. */
function runScript(args: string[]): CliResult {
  try {
    const stdout = execFileSync(TSX, [MIGRATION_SCRIPT, ...args], {
      cwd: join(REPO_ROOT, "apps", "server"),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return {
      stdout: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
      status: failed.status ?? 1,
    };
  }
}

/** The sync server's hydration shape: snapshot (none here) + full tail. */
function hydrate(relay: RelayStorage, store: Store): void {
  let cursor = 0;
  for (;;) {
    const page = relay.catchUp(WORKSPACE, cursor, 10_000);
    for (const envelope of page.envelopes) store.apply(envelope);
    if (!page.hasMore || page.nextAfterSeq === null) break;
    cursor = page.nextAfterSeq;
  }
}

describe("migrate-contact-properties.mts", () => {
  let dataDir: string;
  let relay: RelayStorage;
  let store: Store;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "notees-contacts-migration-test-"));
    relay = new RelayStorage(join(dataDir, "relay.db"), join(dataDir, "snapshots"));
    relay.ingest(fixtureEnvelopes());
    store = Store.open(betterSqlite3Backend(":memory:"));
    hydrate(relay, store);
  });

  afterEach(() => {
    store.close();
    relay.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("dry run prints the plan and writes nothing", () => {
    const seqBefore = relay.latestSeq(WORKSPACE);
    const result = runScript(["--data-dir", dataDir, "--workspace", WORKSPACE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("planned contacts family property seed:");
    expect(result.stdout).toContain("propertySchema.create");
    expect(result.stdout).toContain("pinned: true");
    expect(result.stdout).toContain("showInNodeRows: true");
    expect(result.stdout).toContain("dry run");
    expect(relay.latestSeq(WORKSPACE)).toBe(seqBefore);
  });

  it("plans exactly six schema creates + six flagged bindings against the converged store", () => {
    const plan = planContacts(store);
    expect(plan.classesMissing).toBe(false);
    for (const property of plan.properties) {
      expect(property.schemaMissing, property.name).toBe(true);
      expect(property.scopeConverge, property.name).toBe(false);
      expect(property.binding.planSet, property.name).toBe(true);
      expect(property.attributeDrift, property.name).toEqual([]);
    }

    const envelopes = buildEnvelopes(WORKSPACE, plan, 1729000000000);
    expect(envelopes).toHaveLength(12);
    const email = envelopes.find(
      (envelope) =>
        envelope.opType === "propertySchema.create" &&
        (envelope.payload as { propertySchemaId: string }).propertySchemaId === EMAIL_ID,
    );
    expect(email!.payload).toEqual({
      propertySchemaId: EMAIL_ID,
      name: "Email",
      type: "text",
      multi: true,
      scopeClassIds: [AGENT_ID],
    });
    const emailBinding = envelopes.find(
      (envelope) =>
        envelope.opType === "class.property.set" &&
        (envelope.payload as { propertySchemaId: string }).propertySchemaId === EMAIL_ID,
    );
    expect(emailBinding!.payload).toEqual({
      classId: AGENT_ID,
      propertySchemaId: EMAIL_ID,
      pinned: true,
      showInNodeRows: true,
    });
    const worksAt = envelopes.find(
      (envelope) =>
        envelope.opType === "propertySchema.create" &&
        (envelope.payload as { propertySchemaId: string }).propertySchemaId === WORKS_AT_ID,
    );
    expect(worksAt!.payload).toEqual({
      propertySchemaId: WORKS_AT_ID,
      name: "Works at",
      type: "object",
      multi: true,
      scopeClassIds: [PERSON_ID],
      targetClassFilter: [SYSTEM_CLASS_UUIDS.organization],
    });
    const worksAtBinding = envelopes.find(
      (envelope) =>
        envelope.opType === "class.property.set" &&
        (envelope.payload as { propertySchemaId: string }).propertySchemaId === WORKS_AT_ID,
    );
    // The unpinned/unpreviewed roster binds with NO flag keys (patch
    // semantics — absent keeps whatever the row carries).
    expect(worksAtBinding!.payload).toEqual({
      classId: PERSON_ID,
      propertySchemaId: WORKS_AT_ID,
    });
  });

  it("--apply appends the rows, replays clean, and a second run plans nothing", () => {
    const apply = runScript(["--data-dir", dataDir, "--workspace", WORKSPACE, "--apply"]);
    expect(apply.status).toBe(0);
    expect(apply.stdout).toContain("ingested 12 envelope(s)");

    // Fresh hydration (the shape every replica replays): clean + the rows.
    const fresh = Store.open(betterSqlite3Backend(":memory:"));
    try {
      hydrate(relay, fresh);
      const schema = fresh.database
        .prepare("SELECT name, type, multi, scope_class_ids FROM property_schema WHERE id = ?")
        .get(EMAIL_ID) as { name: string; type: string; multi: number; scope_class_ids: string | null };
      expect(schema.name).toBe("Email");
      expect(schema.type).toBe("text");
      expect(schema.multi).toBe(1);
      expect(JSON.parse(schema.scope_class_ids!)).toEqual([AGENT_ID]);
      const binding = fresh.database
        .prepare(
          "SELECT pinned, show_in_node_rows FROM class_property WHERE class_id = ? AND property_schema_id = ?",
        )
        .get(AGENT_ID, EMAIL_ID) as { pinned: number; show_in_node_rows: number };
      expect(binding.pinned).toBe(1);
      expect(binding.show_in_node_rows).toBe(1);
      const worksAtBinding = fresh.database
        .prepare(
          "SELECT pinned, show_in_node_rows FROM class_property WHERE class_id = ? AND property_schema_id = ?",
        )
        .get(PERSON_ID, WORKS_AT_ID) as { pinned: number; show_in_node_rows: number };
      expect(worksAtBinding.pinned).toBe(0);
      expect(worksAtBinding.show_in_node_rows).toBe(0);
    } finally {
      fresh.close();
    }

    // Idempotent: the second run plans nothing.
    const second = runScript(["--data-dir", dataDir, "--workspace", WORKSPACE, "--apply"]);
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("already converged");
  });

  it("patches a flag-drifted binding row toward the seed's flags (never clearing user flags)", () => {
    // Author the email schema + an UNPINNED, UNPREVIEWED agent binding —
    // the drifted shape the patch arm converges.
    const drift: Envelope[] = [];
    let t = 1727300000000;
    const push = (opType: string, payload: Record<string, unknown>) =>
      drift.push(
        newEnvelope({
          workspaceId: WORKSPACE,
          actorId: ACTOR,
          deviceId: DEVICE,
          hlc: { physical: (t += 1000), logical: 0 },
          opType,
          payload,
        }),
      );
    push("propertySchema.create", {
      propertySchemaId: EMAIL_ID,
      name: "Email",
      type: "text",
      multi: true,
      scopeClassIds: [AGENT_ID],
    });
    push("class.property.set", { classId: AGENT_ID, propertySchemaId: EMAIL_ID });
    relay.ingest(drift);

    // Re-hydrate: the beforeEach store predates the drift ingest.
    const drifted = Store.open(betterSqlite3Backend(":memory:"));
    let plan;
    try {
      hydrate(relay, drifted);
      plan = planContacts(drifted);
    } finally {
      drifted.close();
    }
    const email = plan.properties.find((property) => property.name === "email")!;
    expect(email.schemaMissing).toBe(false);
    expect(email.binding.bound).toBe(true);
    expect(email.binding.planSet).toBe(true);
    const envelopes = buildEnvelopes(WORKSPACE, plan, 1729400000000);
    // Only the email flag patch remains (the other five properties are
    // still fully missing in this drifted workspace — filter to email).
    const emailOps = envelopes.filter(
      (envelope) => (envelope.payload as { propertySchemaId?: string }).propertySchemaId === EMAIL_ID,
    );
    expect(emailOps).toHaveLength(1);
    expect(emailOps[0]!.opType).toBe("class.property.set");
    expect(emailOps[0]!.payload).toEqual({
      classId: AGENT_ID,
      propertySchemaId: EMAIL_ID,
      pinned: true,
      showInNodeRows: true,
    });
  });
});
