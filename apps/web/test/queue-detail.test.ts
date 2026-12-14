/**
 * queue-detail: the sync queue row's per-op detail line. Each pin names the
 * regression it catches: without the payload-derived detail every row in an
 * op storm reads identically (node title + coarse verb only), so the detail
 * MUST name the property/class/destination, MUST resolve refs and option ids
 * to display names, and MUST degrade to null (the verb-only row) rather than
 * leak ids or raw JSON when a resolver misses.
 */

import { describe, expect, it } from "vitest";
import { newEnvelope, type Envelope } from "@notees/protocol";

import {
  queueDetailFor,
  queuePropertyChangeFor,
  queueRowTitleFor,
} from "../src/core/queue-detail.js";
import type { UndoCaptureSource } from "../src/core/undo-journal.js";

const SCHEMAS: Record<string, { name: string; type: string; options?: unknown }> = {
  "00000000-0000-0000-0000-0000000000a1": {
    name: "Status",
    type: "select",
    options: [
      { id: "opt-pending", label: "Pending" },
      { id: "opt-done", label: "Done" },
    ],
  },
  "00000000-0000-0000-0000-0000000000a2": { name: "Authors", type: "object" },
  "00000000-0000-0000-0000-0000000000a3": { name: "Location", type: "text" },
  "00000000-0000-0000-0000-0000000000a4": { name: "URL", type: "text" },
  "00000000-0000-0000-0000-0000000000a5": { name: "When", type: "datetime" },
  "00000000-0000-0000-0000-0000000000a6": {
    name: "Tags",
    type: "multi_select",
    options: [{ id: "t1", label: "Urgent" }, { id: "t2", label: "Later" }],
  },
  "00000000-0000-0000-0000-0000000000a7": { name: "Note", type: "text" },
};
const SCHEMA = {
  status: "00000000-0000-0000-0000-0000000000a1",
  authors: "00000000-0000-0000-0000-0000000000a2",
  location: "00000000-0000-0000-0000-0000000000a3",
  url: "00000000-0000-0000-0000-0000000000a4",
  when: "00000000-0000-0000-0000-0000000000a5",
  tags: "00000000-0000-0000-0000-0000000000a6",
  note: "00000000-0000-0000-0000-0000000000a7",
  gone: "00000000-0000-0000-0000-0000000000a9",
};
const CLASSES: Record<string, string> = {
  "00000000-0000-0000-0000-0000000000b1": "Meeting",
  "00000000-0000-0000-0000-0000000000b2": "Source",
  "00000000-0000-0000-0000-0000000000b3": "Person",
};
const CLASS = {
  meeting: "00000000-0000-0000-0000-0000000000b1",
  source: "00000000-0000-0000-0000-0000000000b2",
  person: "00000000-0000-0000-0000-0000000000b3",
  gone: "00000000-0000-0000-0000-0000000000b9",
};
const TITLES: Record<string, string> = {
  "00000000-0000-0000-0000-0000000000c1": "Inbox",
  "00000000-0000-0000-0000-0000000000c2": "Jane Doe",
  "00000000-0000-0000-0000-0000000000c3": "2026-12-10",
  "00000000-0000-0000-0000-0000000000c4": "Reading list",
};
const NODE = {
  object1: "00000000-0000-0000-0000-000000000001",
  inbox: "00000000-0000-0000-0000-0000000000c1",
  jane: "00000000-0000-0000-0000-0000000000c2",
  day: "00000000-0000-0000-0000-0000000000c3",
  coll: "00000000-0000-0000-0000-0000000000c4",
  gone: "00000000-0000-0000-0000-0000000000c9",
};

function capture(): UndoCaptureSource {
  return {
    schemaSnapshot: (id: string) => {
      const schema = SCHEMAS[id];
      if (schema === undefined) return null;
      return {
        name: schema.name,
        type: schema.type,
        multi: false,
        icon: null,
        scopeClassIds: null,
        validationRules: null,
        options: schema.options ?? null,
        targetClassFilter: null,
        datePrecision: null,
        dateQualified: null,
        display: null,
        hideWhenEmpty: null,
        defaultValue: null,
      };
    },
    classDescription: (id: string) => CLASSES[id] ?? null,
    assetSnapshot: () => ({
      assetId: "00000000-0000-0000-0000-0000000000d1",
      hash: "h".repeat(64),
      mimeType: "application/pdf",
      size: 10,
      originalName: "paper.pdf",
    }),
  } as unknown as UndoCaptureSource;
}

function envelope(opType: string, payload: Record<string, unknown>): Envelope {
  return newEnvelope({
    workspaceId: "00000000-0000-0000-0000-0000000000aa",
    actorId: "00000000-0000-0000-0000-0000000000ab",
    deviceId: "dev",
    client: "test",
    hlc: { physical: 1, logical: 0 },
    affectedNodeIds: typeof payload.objectId === "string" ? [payload.objectId] : [],
    opType,
    payload,
  });
}

const detail = (envelope: Envelope): string | null =>
  queueDetailFor(envelope, capture(), (id) => TITLES[id] ?? null);

describe("queueDetailFor — property ops", () => {
  it("property.set names the schema and flattens a scalar value", () => {
    // Regression: 19 identical 'set class property' rows in the sync modal —
    // the row must say WHICH property and WHAT value.
    expect(
      detail(envelope("property.set", { objectId: NODE.object1, propertySchemaId: SCHEMA.status, value: "opt-done" })),
    ).toBe('Status → “Done”');
  });

  it("property.set resolves a node reference to its display title", () => {
    expect(
      detail(envelope("property.set", { objectId: NODE.object1, propertySchemaId: SCHEMA.authors, value: { nodeId: NODE.jane } })),
    ).toBe('Authors → “Jane Doe”');
  });

  it("property.set resolves a datetime point and keeps its time", () => {
    expect(
      detail(envelope("property.set", { objectId: NODE.object1, propertySchemaId: SCHEMA.when, value: { nodeId: NODE.day, time: "09:30" } })),
    ).toBe('When → “2026-12-10 09:30”');
  });

  it("property.set flattens a multi-select to option labels", () => {
    expect(
      detail(envelope("property.set", { objectId: NODE.object1, propertySchemaId: SCHEMA.tags, value: ["t1", "t2"] })),
    ).toBe('Tags → “Urgent, Later”');
  });

  it("property.set falls back to the schema name alone when the value cannot flatten", () => {
    expect(
      detail(envelope("property.set", { objectId: NODE.object1, propertySchemaId: SCHEMA.note, value: { weird: true } })),
    ).toBe("Note");
  });

  it("property.set degrades to null on an unknown schema — never a raw id", () => {
    expect(
      detail(envelope("property.set", { objectId: NODE.object1, propertySchemaId: SCHEMA.gone, value: "x" })),
    ).toBeNull();
  });

  it("property.unset distinguishes an element remove from a slot clear", () => {
    expect(
      detail(envelope("property.unset", { objectId: NODE.object1, propertySchemaId: SCHEMA.authors, elementId: "00000000-0000-0000-0000-0000000000e1" })),
    ).toBe("removed from Authors");
    expect(
      detail(envelope("property.unset", { objectId: NODE.object1, propertySchemaId: SCHEMA.authors })),
    ).toBe("cleared Authors");
  });

  it("property.empty / assign / unassign name the schema", () => {
    expect(detail(envelope("property.empty", { objectId: NODE.object1, propertySchemaId: SCHEMA.note }))).toBe("emptied Note");
    expect(detail(envelope("property.assign", { objectId: NODE.object1, propertySchemaId: SCHEMA.note }))).toBe("assigned Note");
    expect(detail(envelope("property.unassign", { objectId: NODE.object1, propertySchemaId: SCHEMA.note }))).toBe("unassigned Note");
  });
});

describe("queueDetailFor — class & binding ops", () => {
  it("class.property.set names the flag, the schema, and the class", () => {
    // The screenshot's exact case: a storm of 'set class property' ops that
    // all said nothing. The detail names what each one did.
    expect(
      detail(envelope("class.property.set", { classId: CLASS.meeting, propertySchemaId: SCHEMA.location, pinned: true })),
    ).toBe('pinned “Location” on «Meeting»');
  });

  it("class.property.set reports soft-unbind and unpins", () => {
    expect(
      detail(envelope("class.property.set", { classId: CLASS.source, propertySchemaId: SCHEMA.url, active: false })),
    ).toBe('unbound “URL” from «Source»');
    expect(
      detail(envelope("class.property.set", { classId: CLASS.meeting, propertySchemaId: SCHEMA.location, pinned: false })),
    ).toBe('unpinned “Location” on «Meeting»');
  });

  it("class.property.unset reads as an unbind", () => {
    expect(
      detail(envelope("class.property.unset", { classId: CLASS.source, propertySchemaId: SCHEMA.url })),
    ).toBe('unbound “URL” from «Source»');
  });

  it("class ops degrade to null when the class description misses", () => {
    expect(
      detail(envelope("class.property.set", { classId: CLASS.gone, propertySchemaId: SCHEMA.url, pinned: true })),
    ).toBeNull();
    expect(detail(envelope("class.unassign", { objectId: NODE.object1, classId: CLASS.gone }))).toBeNull();
  });

  it("class.unassign and class.setExtends name the class / parents", () => {
    expect(detail(envelope("class.unassign", { objectId: NODE.object1, classId: CLASS.person }))).toBe("removed class Person");
    expect(
      detail(envelope("class.setExtends", { classId: CLASS.meeting, parentClassIds: [CLASS.person, CLASS.source] })),
    ).toBe("extends «Person», «Source»");
  });
});

describe("queueDetailFor — placement & collection ops", () => {
  it("object.move names the destination parent", () => {
    expect(
      detail(envelope("object.move", { objectId: NODE.object1, parentId: NODE.inbox })),
    ).toBe("to «Inbox»");
  });

  it("object.move to the root says so; an unresolvable parent degrades to null", () => {
    expect(detail(envelope("object.move", { objectId: NODE.object1, parentId: null }))).toBe("to the workspace root");
    expect(detail(envelope("object.move", { objectId: NODE.object1, parentId: NODE.gone }))).toBeNull();
  });

  it("object.create names the parent and the assigned classes", () => {
    expect(
      detail(envelope("object.create", { objectId: NODE.object1, parentId: NODE.inbox, classIds: [CLASS.person] })),
    ).toBe("under «Inbox» as «Person»");
    expect(detail(envelope("object.create", { objectId: NODE.object1, parentId: null }))).toBe("at the workspace root");
  });

  it("object.delete distinguishes the permanent purge", () => {
    expect(detail(envelope("object.delete", { objectId: NODE.object1, permanent: true }))).toBe("permanently");
    expect(detail(envelope("object.delete", { objectId: NODE.object1, permanent: false }))).toBeNull();
  });

  it("collection membership names the collection", () => {
    expect(detail(envelope("collection.member.add", { objectId: NODE.object1, collectionId: NODE.coll }))).toBe("added to «Reading list»");
    expect(detail(envelope("collection.member.remove", { objectId: NODE.object1, collectionId: NODE.coll }))).toBe("removed from «Reading list»");
  });

  it("asset.attach names the file", () => {
    expect(detail(envelope("asset.attach", { objectId: NODE.object1, assetId: "00000000-0000-0000-0000-0000000000d1", hash: "h".repeat(64) }))).toBe("attached “paper.pdf”");
  });
});

describe("queueDetailFor — fallback discipline", () => {
  it("unhandled op types return null (the verb-only row)", () => {
    expect(detail(envelope("object.update", { objectId: NODE.object1, contentAst: [] }))).toBeNull();
    expect(detail(envelope("workspace.feature.set", { feature: "whiteboard", enabled: false }))).toBeNull();
  });

  it("long values clip instead of blowing up the row", () => {
    const long = "a".repeat(80);
    expect(
      detail(envelope("property.set", { objectId: NODE.object1, propertySchemaId: SCHEMA.note, value: long })),
    ).toBe(`Note → “${"a".repeat(48)}…”`);
  });
});

describe("queuePropertyChangeFor", () => {
  const titles: Record<string, string> = { [NODE.inbox]: "Inbox" };
  const nodeTitle = (id: string) => titles[id] ?? null;

  it("flattens the prior row and the new value with select option labels", () => {
    const env = envelope("property.set", {
      objectId: NODE.object1,
      propertySchemaId: SCHEMA.status,
      value: "opt-done",
      idx: 0,
    });
    const prior = { elementId: "e1", idx: 0, value: "opt-pending", metadata: null };
    expect(queuePropertyChangeFor(env, prior, capture(), nodeTitle)).toEqual({
      label: "Status",
      before: "Pending",
      after: "Done",
      unchanged: false,
    });
  });

  it("flags an identical rewrite as unchanged and a fresh set as before=null", () => {
    const env = envelope("property.set", {
      objectId: NODE.object1,
      propertySchemaId: SCHEMA.note,
      value: "same",
      idx: 0,
    });
    const prior = { elementId: "e1", idx: 0, value: "same", metadata: null };
    expect(queuePropertyChangeFor(env, prior, capture(), nodeTitle)?.unchanged).toBe(true);
    expect(queuePropertyChangeFor(env, null, capture(), nodeTitle)).toEqual({
      label: "Note",
      before: null,
      after: "same",
      unchanged: false,
    });
  });
});

describe("queueRowTitleFor", () => {
  const titles: Record<string, string> = { ...CLASSES, [NODE.object1]: "Buy milk" };
  const nodeTitle = (id: string) => titles[id] ?? null;
  const isClassNode = (id: string) => id in CLASSES;

  it("headlines the action on the class instead of the bare class name", () => {
    expect(
      queueRowTitleFor({ opType: "class.property.set", nodeId: CLASS.meeting }, nodeTitle, isClassNode),
    ).toEqual({ text: "Update «Meeting» class properties", statesAction: true });
    expect(
      queueRowTitleFor({ opType: "class.property.unset", nodeId: CLASS.meeting }, nodeTitle, isClassNode),
    ).toEqual({ text: "Update «Meeting» class properties", statesAction: true });
    expect(
      queueRowTitleFor({ opType: "class.create", nodeId: CLASS.meeting }, nodeTitle, isClassNode),
    ).toEqual({ text: "Create class «Meeting»", statesAction: true });
    expect(
      queueRowTitleFor({ opType: "class.setExtends", nodeId: CLASS.meeting }, nodeTitle, isClassNode),
    ).toEqual({ text: "Update «Meeting» class hierarchy", statesAction: true });
  });

  it("marks other class-targeted edits as a class and leaves content blocks untouched", () => {
    expect(
      queueRowTitleFor({ opType: "object.update", nodeId: CLASS.meeting }, nodeTitle, isClassNode),
    ).toEqual({ text: "Class «Meeting»", statesAction: false });
    expect(
      queueRowTitleFor({ opType: "property.set", nodeId: NODE.object1 }, nodeTitle, isClassNode),
    ).toEqual({ text: "Buy milk", statesAction: false });
    expect(
      queueRowTitleFor({ opType: "workspace.feature.set", nodeId: null }, nodeTitle, isClassNode),
    ).toEqual({ text: null, statesAction: false });
  });
});
