import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  Clock,
  compareHlc,
  contentAstSchema,
  envelopeSchema,
  extractTypedLinkMarks,
  isEncryptedPayload,
  KNOWN_OP_TYPES,
  newEnvelope,
  objectUpdatePayload,
  payloadSchemaFor,
  PROTOCOL_VERSION,
  trashEmptyPayload,
  wireEnvelopeSchema,
} from "../src/index.js";
import { b64uDecode, decryptEnvelope, importWorkspaceKey } from "../src/crypto.js";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");

interface FixtureFile {
  name: string;
  envelopes: Record<string, unknown>[];
  crypto?: { workspaceKey: string };
}

function loadFixtures(): FixtureFile[] {
  return readdirSync(fixturesDir, { encoding: "utf8" })
    .filter((f) => f.endsWith(".json"))
    .map((name) => {
      const raw = JSON.parse(readFileSync(join(fixturesDir, name), "utf8")) as Record<
        string,
        unknown
      >;
      const envelopes = Array.isArray(raw.envelopes)
        ? (raw.envelopes as Record<string, unknown>[])
        : [raw];
      return {
        name,
        envelopes,
        ...(raw.crypto !== undefined
          ? { crypto: raw.crypto as { workspaceKey: string } }
          : {}),
      };
    });
}

describe("canonical fixtures (SCHEMA.md gate)", () => {
  const fixtures = loadFixtures();

  it("has exactly the sixty-two required fixtures", () => {
    const names = fixtures.map((f) => f.name).sort();
    expect(names).toEqual([
      "card-review.json",
      "class-convert.json",
      "class-display-template.json",
      "class-extends-cycle.json",
      "class-extends-m2m.json",
      "class-extends-system-lock.json",
      "class-link-assertion.json",
      "class-link.json",
      "class-parentless-role.json",
      "class-property-active.json",
      "class-property-defaults.json",
      "class-property-node-rows.json",
      "class-property-pinned.json",
      "class-unassign.json",
      "code-block.json",
      "embed-ref-view.json",
      "envelope-encrypted-mixed-epochs.json",
      "envelope-encrypted.json",
      "envelope-minimal.json",
      "external-ref.json",
      "heading-content.json",
      "hr.json",
      "is-embedded-date-chain.json",
      "is-embedded-parent-page.json",
      "link-embedded.json",
      "mention-custom-label.json",
      "object-color.json",
      "object-create.json",
      "object-delete-class-routing.json",
      "object-delete-date-chain.json",
      "object-delete-inbox-lock.json",
      "object-is-embedded.json",
      "object-list-style.json",
      "object-move-before.json",
      "object-move.json",
      "object-restore.json",
      "object-text-mark-merge.json",
      "object-text-merge.json",
      "object-update-active.json",
      "object-update-inbox-archive-lock.json",
      "object-wire-fields.json",
      "property-asset-type.json",
      "property-assign.json",
      "property-date-qualifier.json",
      "property-datetime.json",
      "property-schema-delete.json",
      "property-schema-display-pill.json",
      "property-schema-scope.json",
      "property-schema-update-fields.json",
      "property-set-lww.json",
      "property-validation-rules.json",
      "property-value-elements.json",
      "query-ast-v2.json",
      "recurrence-property.json",
      "rich-text-marks.json",
      "tag-membership.json",
      "trash-empty.json",
      "typed-link-mark-deleted.json",
      "typed-link-mark.json",
      "uncapped-user-text.json",
      "workspace-capability-set.json",
      "workspace-feature-readitlater.json",
      "workspace-feature-set.json",
      "workspace-key-rotate.json",
    ]);
  });

  for (const fixture of fixtures) {
    describe(fixture.name, () => {
      for (const [i, raw] of fixture.envelopes.entries()) {
        it(`envelope ${i} matches the v4 ${isEncryptedPayload(raw.payload) ? "wire" : "envelope"} schema`, () => {
          const parsed = isEncryptedPayload(raw.payload)
            ? wireEnvelopeSchema.safeParse(raw)
            : envelopeSchema.safeParse(raw);
          expect(parsed.success, JSON.stringify(parsed.error?.issues, null, 2)).toBe(true);
        });

        it(`envelope ${i} has a known opType and a valid payload`, async () => {
          if (isEncryptedPayload(raw.payload)) {
            // v4 wire stubs seal opType + metadata + payload inside $e: open with
            // the fixture's public test key, then validate the flat envelope and
            // its op payload (the lockstep contract for Flutter replay).
            const cryptoBlock = (fixture as { crypto?: { workspaceKey?: string; workspaceKeys?: Record<string, string> } }).crypto;
            expect(cryptoBlock, `${fixture.name} carries its workspace key`).toBeDefined();
            const wire = wireEnvelopeSchema.parse(raw);
            const encodedKey = cryptoBlock!.workspaceKeys?.[String(wire.keyEpoch)] ?? cryptoBlock!.workspaceKey;
            expect(encodedKey, `${fixture.name} carries a key for epoch ${wire.keyEpoch}`).toBeDefined();
            const key = await importWorkspaceKey(b64uDecode(encodedKey!));
            const opened = await decryptEnvelope(key, wire);
            expect(envelopeSchema.safeParse(opened).success).toBe(true);
            expect(KNOWN_OP_TYPES).toContain(opened.opType);
            const schema = payloadSchemaFor(opened.opType);
            expect(schema).toBeDefined();
            expect(schema!.safeParse(opened.payload).success, JSON.stringify(schema!.safeParse(opened.payload).error?.issues, null, 2)).toBe(true);
          } else {
            const opType = raw.opType as string;
            expect(KNOWN_OP_TYPES).toContain(opType);
            const schema = payloadSchemaFor(opType);
            expect(schema).toBeDefined();
            const parsed = schema!.safeParse(raw.payload);
            expect(parsed.success, JSON.stringify(parsed.error?.issues, null, 2)).toBe(true);
          }
        });
      }
    });
  }

  it("typed-link-mark carries a verb mark with locator and record-don't-resolve spans", () => {
    const fixture = fixtures.find((f) => f.name === "typed-link-mark.json")!;
    const payload = fixture.envelopes[0]!.payload as {
      contentAst: unknown;
    };
    const ast = contentAstSchema.parse(payload.contentAst);
    const marks = extractTypedLinkMarks(ast);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({
      verb: "cites",
      text: "cites",
      metadata: { locator: "p. 42", candidateSpans: ["tok_3", "tok_7"] },
    });
  });

  it("typed-link-mark-deleted removes the mark with its word (honest lifecycle)", () => {
    const fixture = fixtures.find((f) => f.name === "typed-link-mark-deleted.json")!;
    const payload = fixture.envelopes[0]!.payload as { contentAst: unknown };
    const ast = contentAstSchema.parse(payload.contentAst);
    expect(extractTypedLinkMarks(ast)).toHaveLength(0);
  });

  it("property-assign fixture pins the assignment lifecycle: concurrent assigns converge on one row, unassign keeps the authored value, a newer assign revives", () => {
    const fixture = fixtures.find((f) => f.name === "property-assign.json")!;
    const assigns = fixture.envelopes.filter((env) => env.opType === "property.assign");
    const unassigns = fixture.envelopes.filter((env) => env.opType === "property.unassign");
    const sets = fixture.envelopes.filter((env) => env.opType === "property.set");
    // Two devices assign the same (node, schema) pair concurrently…
    expect(assigns.map((env) => (env.payload as { objectId: string }).objectId)).toEqual([
      "0192a000-0000-7000-8000-000000000902",
      "0192a000-0000-7000-8000-000000000902",
      "0192a000-0000-7000-8000-000000000902",
    ]);
    const hlcA = assigns[0]!.hlc as { physical: number; logical: number };
    const hlcB = assigns[1]!.hlc as { physical: number; logical: number };
    expect(compareHlc(hlcA, hlcB)).toBeLessThan(0);
    // …the value arrives AFTER the assignment, through an ordinary set…
    expect(sets).toHaveLength(1);
    expect(sets[0]!.payload).toMatchObject({ value: "https://example.org", idx: 0 });
    expect(compareHlc(hlcB, sets[0]!.hlc as { physical: number; logical: number })).toBeLessThan(0);
    // …the unassign addresses the pair, the re-assign precedes the tail…
    expect(unassigns).toHaveLength(1);
    expect(unassigns[0]!.payload).toEqual({
      objectId: "0192a000-0000-7000-8000-000000000902",
      propertySchemaId: "0192a000-0000-7000-8000-000000000901",
    });
    expect(compareHlc(unassigns[0]!.hlc as { physical: number; logical: number }, assigns[2]!.hlc as { physical: number; logical: number })).toBeLessThan(0);
    // …and the property.empty tail is the newest op: the value clears, the
    // assignment survives (the fixture comment's end state).
    const empties = fixture.envelopes.filter((env) => env.opType === "property.empty");
    expect(empties).toHaveLength(1);
    expect(empties[0]!.payload).toEqual({
      objectId: "0192a000-0000-7000-8000-000000000902",
      propertySchemaId: "0192a000-0000-7000-8000-000000000901",
    });
    expect(
      compareHlc(
        assigns[2]!.hlc as { physical: number; logical: number },
        empties[0]!.hlc as { physical: number; logical: number },
      ),
    ).toBeLessThan(0);
    // The assignment/empty payloads are bare pairs — no value/order keys.
    for (const env of [...assigns, ...unassigns, ...empties]) {
      expect(Object.keys(env.payload as Record<string, unknown>).sort()).toEqual([
        "objectId",
        "propertySchemaId",
      ]);
    }
    expect(
      payloadSchemaFor("property.assign")!.safeParse({
        objectId: "0192a000-0000-7000-8000-000000000902",
        propertySchemaId: "0192a000-0000-7000-8000-000000000901",
        value: "x",
      }).success,
    ).toBe(false);
    expect(
      payloadSchemaFor("property.empty")!.safeParse({
        objectId: "0192a000-0000-7000-8000-000000000902",
        propertySchemaId: "0192a000-0000-7000-8000-000000000901",
        idx: 0,
      }).success,
    ).toBe(false);
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("card-review fixture pins the SRS review record: grade/algorithm/session per review, unseen ease null -> initialized", () => {
    const fixture = fixtures.find((f) => f.name === "card-review.json")!;
    const reviews = fixture.envelopes.filter((env) => env.opType === "card.review");
    expect(reviews).toHaveLength(2);
    expect(reviews[0]!.payload).toMatchObject({ grade: "again", algorithm: "sm2" });
    expect(reviews[1]!.payload).toMatchObject({ grade: "good", algorithm: "sm2" });
    const before0 = reviews[0]!.payload as { stateBefore: { ease: number | null } };
    const after0 = reviews[0]!.payload as { stateAfter: { ease: number | null } };
    expect(before0.stateBefore.ease).toBeNull();
    expect(after0.stateAfter.ease).not.toBeNull();
    // Two different sessions graded the card…
    const sessions = reviews.map((env) => (env.payload as { sessionId: string }).sessionId);
    expect(new Set(sessions).size).toBe(2);
    // …and the HLCs strictly ascend across the whole fixture.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
    // The schema is strict, and each violation is rejected INDEPENDENTLY:
    // an unknown grade with everything else valid fails…
    expect(
      payloadSchemaFor("card.review")!.safeParse({
        cardId: "00000000-0000-0000-0001-000000000011",
        grade: "great",
        algorithm: "sm2",
        stateBefore: { due: null, reps: 0, interval: 0, ease: null, difficulty: null, stability: null },
        stateAfter: { due: "2026-10-29", reps: 1, interval: 1, ease: 2.5, difficulty: null, stability: null },
        reviewedAt: "2026-10-28T10:00:00.000Z",
        sessionId: "0192a000-0000-7000-8000-000000000944",
      }).success,
    ).toBe(false);
    // …and a non-uuid session with everything else valid fails.
    expect(
      payloadSchemaFor("card.review")!.safeParse({
        cardId: "00000000-0000-0000-0001-000000000011",
        grade: "good",
        algorithm: "sm2",
        stateBefore: { due: null, reps: 0, interval: 0, ease: null, difficulty: null, stability: null },
        stateAfter: { due: "2026-10-29", reps: 1, interval: 1, ease: 2.5, difficulty: null, stability: null },
        reviewedAt: "2026-10-28T10:00:00.000Z",
        sessionId: "not-a-uuid",
      }).success,
    ).toBe(false);
  });

  it("property-set-lww races the same slot; higher HLC is the LWW winner", () => {
    const fixture = fixtures.find((f) => f.name === "property-set-lww.json")!;
    const [a, b] = fixture.envelopes;
    const pa = a!.payload as { propertySchemaId: string; idx: number; value: { nodeId: string } };
    const pb = b!.payload as { propertySchemaId: string; idx: number; value: { nodeId: string } };
    expect(pa.propertySchemaId).toBe(pb.propertySchemaId);
    expect(pa.idx).toBe(pb.idx);
    expect(pa.value.nodeId).not.toBe(pb.value.nodeId);
    const hlcA = (a!.hlc as { physical: number; logical: number }) ?? { physical: 0, logical: 0 };
    const hlcB = (b!.hlc as { physical: number; logical: number }) ?? { physical: 0, logical: 0 };
    expect(compareHlc(hlcA, hlcB)).toBeLessThan(0);
  });

  it("object-color fixture exercises the full color grammar: token, hex, clear, class clear", () => {
    const fixture = fixtures.find((f) => f.name === "object-color.json")!;
    const updates = fixture.envelopes.filter((env) => env.opType === "object.update");
    expect(updates.map((env) => (env.payload as { color: unknown }).color)).toEqual([
      "sky",
      "#123abc",
      null,
    ]);
    const classOps = fixture.envelopes.filter(
      (env) => env.opType === "class.create" || env.opType === "class.update",
    );
    expect(classOps.map((env) => (env.payload as { color: unknown }).color)).toEqual(["pink", null]);
    // Retired CSS-variable encoding is rejected outright by the strict schema.
    const legacy = objectUpdatePayload.safeParse({
      objectId: "0192a000-0000-7000-8000-0000000000f2",
      color: "var(--color-preset-red)",
    });
    expect(legacy.success).toBe(false);
    // Long garbage strings no longer slip through as "colors" either.
    const garbage = objectUpdatePayload.safeParse({
      objectId: "0192a000-0000-7000-8000-0000000000f2",
      color: "not-a-color",
    });
    expect(garbage.success).toBe(false);
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("trash-empty fixture pins the apply-time bulk semantics: empty payload, no author-time affected set, restore-before-empty precedes the empty", () => {
    const fixture = fixtures.find((f) => f.name === "trash-empty.json")!;
    const last = fixture.envelopes[fixture.envelopes.length - 1]!;
    expect(last.opType).toBe("trash.empty");
    expect(last.payload).toEqual({});
    expect(last.affectedNodeIds).toEqual([]);
    // Strict schema: any field at all is rejected.
    expect(trashEmptyPayload.safeParse({ objectId: "0192a000-0000-7000-8000-0000000000f3" }).success).toBe(false);
    // The fixture carries two soft-deleted roots (one with an
    // independently-trashed descendant), a restore that lands BEFORE the
    // empty, and HLCs that strictly ascend.
    const opTypes = fixture.envelopes.map((env) => env.opType);
    expect(opTypes.filter((t) => t === "object.delete")).toHaveLength(4);
    const restoreIdx = fixture.envelopes.findIndex((env) => env.opType === "object.restore");
    expect(restoreIdx).toBeGreaterThan(-1);
    expect(restoreIdx).toBeLessThan(fixture.envelopes.length - 1);
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("object-wire-fields fixture exercises the node wire fields through set + clear", () => {
    const fixture = fixtures.find((f) => f.name === "object-wire-fields.json")!;
    const page = "0192a000-0000-7000-8000-00000000052a";
    const asset = "0192a000-0000-7000-8000-00000000052b";
    const main = "0192a000-0000-7000-8000-00000000052c";
    const updates = fixture.envelopes.filter((env) => env.opType === "object.update");
    expect(updates.map((env) => env.payload as Record<string, unknown>)).toEqual([
      { objectId: page, coverAssetId: asset },
      { objectId: page, bannerAssetId: asset, aliasedNodeId: main },
      { objectId: page, aliasedNodeId: null },
      { objectId: page, coverAssetId: null },
      { objectId: page, bannerAssetId: null },
      { objectId: page, description: "Subtitle text" },
      { objectId: page, description: null },
    ]);
    // Strict schema: a non-uuid reference is rejected outright, and so is
    // every field on object.create (the fields are object.update-only).
    for (const key of ["coverAssetId", "bannerAssetId", "aliasedNodeId"]) {
      expect(
        objectUpdatePayload.safeParse({ objectId: page, [key]: "not-a-uuid" }).success,
      ).toBe(false);
      expect(
        payloadSchemaFor("object.create")!.safeParse({ objectId: page, [key]: asset }).success,
      ).toBe(false);
    }
    // The description is the page-subtitle wire field: object.update-only,
    // uncapped plain text (bounded only by the relay's 1 MB op payload cap).
    expect(
      payloadSchemaFor("object.create")!.safeParse({ objectId: page, description: "x" }).success,
    ).toBe(false);
    expect(
      objectUpdatePayload.safeParse({ objectId: page, description: "x".repeat(2000) }).success,
    ).toBe(true);
    expect(
      objectUpdatePayload.safeParse({ objectId: page, description: null }).success,
    ).toBe(true);
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("object-list-style fixture exercises create-with-style, set, and null-clear", () => {
    const fixture = fixtures.find((f) => f.name === "object-list-style.json")!;
    const block = "0192a000-0000-7000-8000-00000000056b";
    const page = "0192a000-0000-7000-8000-00000000056a";
    const create = fixture.envelopes[1]!;
    expect(create.payload).toMatchObject({ objectId: block, parentId: page, listStyle: "numbered" });
    const updates = fixture.envelopes.filter((env) => env.opType === "object.update");
    expect(updates.map((env) => (env.payload as { listStyle: unknown }).listStyle)).toEqual([
      "alpha",
      null,
      "roman",
    ]);
    // Strict schema: an unknown style value is rejected outright, on both ops.
    expect(
      payloadSchemaFor("object.create")!.safeParse({ objectId: block, listStyle: "bullets" }).success,
    ).toBe(false);
    expect(
      objectUpdatePayload.safeParse({ objectId: block, listStyle: "upper-alpha" }).success,
    ).toBe(false);
    // The number is never stored: the payload carries the STYLE only — no
    // index/ordinal key exists on either op.
    for (const env of [create, ...updates]) {
      expect(Object.keys(env.payload as Record<string, unknown>)).not.toContain("listIndex");
    }
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("class-convert fixture exercises the declaration capability on existing nodes", () => {
    const fixture = fixtures.find((f) => f.name === "class-convert.json")!;
    const page = "0192a000-0000-7000-8000-00000000053a";
    const shelf = "0192a000-0000-7000-8000-00000000053c";
    const fresh = "0192a000-0000-7000-8000-00000000053d";
    const creates = fixture.envelopes.filter((env) => env.opType === "class.create");
    expect(creates.map((env) => (env.payload as { classId: string }).classId)).toEqual([
      page,
      shelf,
      page,
      fresh,
    ]);
    // Conversion carries NO content — the node's existing title is the
    // class's title (title-is-content; the payload schema already accepts a
    // bare id, so the capability is applier semantics, not a new key).
    expect(creates[0]!.payload).toEqual({ classId: page });
    expect(creates[3]!.payload).toMatchObject({ classId: fresh, contentAst: [{ type: "text", text: "Fresh genre" }] });
    // Strict schema: an unknown declaration key is rejected outright.
    expect(
      payloadSchemaFor("class.create")!.safeParse({ classId: page, isClass: true }).success,
    ).toBe(false);
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("property-asset-type fixture exercises the asset property type through create + update", () => {
    const fixture = fixtures.find((f) => f.name === "property-asset-type.json")!;
    const creates = fixture.envelopes.filter((env) => env.opType === "propertySchema.create");
    expect(creates.map((env) => (env.payload as { type: string }).type)).toEqual([
      "asset",
      "asset",
    ]);
    expect(creates[0]!.payload).toMatchObject({
      multi: true,
      scopeClassIds: ["00000000-0000-0000-0001-000000000023"],
    });
    expect(creates[1]!.payload).toMatchObject({ multi: false });
    expect((creates[1]!.payload as Record<string, unknown>).scopeClassIds).toBeUndefined();
    // The update coexists with an asset-typed schema (type rides create only).
    const update = fixture.envelopes.find((env) => env.opType === "propertySchema.update")!;
    expect(update.payload).toEqual({
      propertySchemaId: "0192a000-0000-7000-8000-000000000542",
      name: "Cover file (renamed)",
    });
    // Strict schema: an unknown property type is rejected outright (the
    // "asset" enum value is the only addition).
    expect(
      payloadSchemaFor("propertySchema.create")!.safeParse({
        propertySchemaId: "0192a000-0000-7000-8000-000000000541",
        name: "x",
        type: "file",
      }).success,
    ).toBe(false);
    // Strict schema: an unknown display position is rejected outright (the
    // "pill" value is the only addition — fixture property-schema-display-pill).
    expect(
      payloadSchemaFor("propertySchema.create")!.safeParse({
        propertySchemaId: "0192a000-0000-7000-8000-000000000541",
        name: "x",
        type: "text",
        display: "nonsense",
      }).success,
    ).toBe(false);
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("property-schema-display-pill fixture accepts, persists, and clears the pill position", () => {
    const fixture = fixtures.find((f) => f.name === "property-schema-display-pill.json")!;
    const createPill = fixture.envelopes.find(
      (env) => env.opType === "propertySchema.create" && (env.payload as { name: string }).name === "Follow-up",
    )!;
    expect((createPill.payload as { display: string }).display).toBe("pill");
    const setPill = fixture.envelopes.find((env) => env.opType === "propertySchema.update" && (env.payload as { display?: string }).display === "pill")!;
    expect(setPill).toBeDefined();
    const clear = fixture.envelopes.find(
      (env) => env.opType === "propertySchema.update" && (env.payload as { display?: string | null }).display === null,
    )!;
    expect(clear).toBeDefined();
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("object-move fixture reparents C under A and reorders B after A within P", () => {
    const fixture = fixtures.find((f) => f.name === "object-move.json")!;
    const p = "0192a000-0000-7000-8000-000000000020";
    const a = "0192a000-0000-7000-8000-000000000021";
    const b = "0192a000-0000-7000-8000-000000000022";
    const c = "0192a000-0000-7000-8000-000000000023";
    const moves = fixture.envelopes.filter((env) => env.opType === "object.move");
    expect(moves).toHaveLength(2);
    expect(moves[0]!.payload).toMatchObject({ objectId: c, parentId: a });
    expect(moves[1]!.payload).toMatchObject({ objectId: b, parentId: p, afterId: a });
    // Applicable in sequence: move HLCs strictly follow every create HLC.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("class-property-defaults: the schema carries the global default; bindings are sequence-only; Task unsets then Project unsets", () => {
    const fixture = fixtures.find((f) => f.name === "class-property-defaults.json")!;
    const [schema, task, project, node, taskBinding, projectBinding, assignProject, unsetTask, unsetProject] =
      fixture.envelopes;
    const priority = "0192a000-0000-7000-8000-000000000301";
    const nodePayload = node!.payload as { objectId: string };
    const taskPayload = task!.payload as { classId: string };
    expect(schema!.opType).toBe("propertySchema.create");
    // The default is SCHEMA-level.
    expect(schema!.payload).toMatchObject({ propertySchemaId: priority, defaultValue: "medium" });
    expect(task!.payload).toMatchObject({ contentAst: [{ type: "text", text: "Task" }] });
    expect(project!.payload).toMatchObject({ contentAst: [{ type: "text", text: "Project" }] });
    // The node is created with Task, then Project is assigned via the OR-Set
    // add carrier (a re-issued object.create on the same id).
    expect(node!.opType).toBe("object.create");
    expect(assignProject!.opType).toBe("object.create");
    expect(assignProject!.payload).toMatchObject({ objectId: nodePayload.objectId });
    // Both bindings are active-only rows (no sequence/default/required —
    // retired or moved); Task's unset lands first, Project's second (no
    // binding → the schema default derives nothing).
    expect(taskBinding!.payload).toMatchObject({ propertySchemaId: priority });
    expect(taskBinding!.payload).not.toHaveProperty("sequence");
    expect(projectBinding!.payload).toMatchObject({ propertySchemaId: priority });
    expect(projectBinding!.payload).not.toHaveProperty("sequence");
    expect(unsetTask!.opType).toBe("class.property.unset");
    expect(unsetTask!.payload).toMatchObject({
      classId: taskPayload.classId,
      propertySchemaId: priority,
    });
    expect(unsetProject!.opType).toBe("class.property.unset");
    // Applicable in sequence: every HLC strictly follows the previous one.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("class-unassign fixture: the schemas carry the defaults, one value is authored, unassigns, then re-assigns", () => {
    const fixture = fixtures.find((f) => f.name === "class-unassign.json")!;
    const [effort, impact, task, node, effortBinding, impactBinding, authored, unassign, reassign] =
      fixture.envelopes;
    const effortSchema = "0192a000-0000-7000-8000-000000000410";
    const impactSchema = "0192a000-0000-7000-8000-000000000411";
    const taskId = "0192a000-0000-7000-8000-000000000412";
    const nodeId = "0192a000-0000-7000-8000-000000000413";
    expect(effort!.opType).toBe("propertySchema.create");
    expect(impact!.opType).toBe("propertySchema.create");
    // The defaults are SCHEMA-level.
    expect(effort!.payload).toMatchObject({ propertySchemaId: effortSchema, defaultValue: "xs" });
    expect(impact!.payload).toMatchObject({ propertySchemaId: impactSchema, defaultValue: "xl" });
    // The node is created classed with Task; Task binds 'effort' and 'impact'
    // (active-only rows); impact is then AUTHORED at idx 0 (shadowing the
    // default) so the unassign can pin both read outcomes on one node.
    expect(node!.opType).toBe("object.create");
    expect(node!.payload).toMatchObject({ objectId: nodeId, classIds: [taskId] });
    expect(effortBinding!.payload).toMatchObject({
      classId: taskId,
      propertySchemaId: effortSchema,
    });
    expect(effortBinding!.payload).not.toHaveProperty("sequence");
    expect(impactBinding!.payload).toMatchObject({
      classId: taskId,
      propertySchemaId: impactSchema,
    });
    expect(impactBinding!.payload).not.toHaveProperty("sequence");
    expect(authored!.opType).toBe("property.set");
    expect(authored!.payload).toMatchObject({
      objectId: nodeId,
      propertySchemaId: impactSchema,
      value: "authored",
    });
    // The OR-Set remove is the class.unassign envelope…
    expect(unassign!.opType).toBe("class.unassign");
    expect(unassign!.payload).toMatchObject({ objectId: nodeId, classId: taskId });
    // …and the final re-issued object.create re-assigns Task (add-wins with a
    // newer HLC), so a replay restores the derived default end to end.
    expect(reassign!.opType).toBe("object.create");
    expect(reassign!.payload).toMatchObject({ objectId: nodeId, classIds: [taskId] });
    // Applicable in sequence: every HLC strictly follows the previous one.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("tag-membership fixture: the seed, the re-issued create assign carrier, the unassign tombstone, the add-wins resurrection", () => {
    const fixture = fixtures.find((f) => f.name === "tag-membership.json")!;
    const tagA = "0192a000-0000-7000-8000-000000000701";
    const tagB = "0192a000-0000-7000-8000-000000000702";
    const nodeId = "0192a000-0000-7000-8000-000000000703";
    const creates = fixture.envelopes.filter((env) => env.opType === "object.create");
    // Two parentless tag pages first, then the content node seeded with tagIds [A].
    expect(creates.map((env) => (env.payload as { objectId: string }).objectId)).toEqual([
      tagA,
      tagB,
      nodeId,
      nodeId,
      nodeId,
    ]);
    expect(creates[2]!.payload).toMatchObject({ objectId: nodeId, tagIds: [tagA] });
    // The assign carrier is a RE-ISSUED object.create on the existing id (no new
    // op type): no content, no tree keys — just the id + the tagIds OR-Set seed.
    expect(creates[3]!.payload).toEqual({ objectId: nodeId, tagIds: [tagB] });
    // The remove is the tag.unassign envelope, exactly {objectId, tagId}…
    const unassign = fixture.envelopes.find((env) => env.opType === "tag.unassign")!;
    expect(unassign.payload).toEqual({ objectId: nodeId, tagId: tagA });
    // …and the final re-issued create re-adds A with a NEWER hlc than the
    // tombstone (the add-wins resurrection — the tag add's '>' actor tiebreak,
    // the deliberate asymmetry vs classIds' '>=').
    expect(creates[4]!.payload).toEqual({ objectId: nodeId, tagIds: [tagA] });
    expect(
      compareHlc(
        unassign.hlc as { physical: number; logical: number },
        creates[4]!.hlc as { physical: number; logical: number },
      ),
    ).toBeLessThan(0);
    // Strict schema: the unassign payload is the bare pair — an extra key is rejected.
    expect(
      payloadSchemaFor("tag.unassign")!.safeParse({ objectId: nodeId, tagId: tagA, idx: 0 }).success,
    ).toBe(false);
    // Applicable in sequence: every HLC strictly follows the previous one.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("no fixture payload carries a relation op or seeded relation vocabulary", () => {
    for (const fixture of fixtures) {
      for (const env of fixture.envelopes) {
        expect(String(env.opType)).not.toMatch(/^relation\./);
      }
    }
  });

  it("workspace-feature-set fixture races the (workspace, feature) slot; the higher-HLC disable wins", () => {
    const fixture = fixtures.find((f) => f.name === "workspace-feature-set.json")!;
    const tasks = fixture.envelopes.filter(
      (env) => (env.payload as { feature: string }).feature === "tasks",
    );
    expect(tasks.map((env) => (env.payload as { enabled: boolean }).enabled)).toEqual([
      true,
      false,
    ]);
    const hlcA = tasks[0]!.hlc as { physical: number; logical: number };
    const hlcB = tasks[1]!.hlc as { physical: number; logical: number };
    expect(compareHlc(hlcA, hlcB)).toBeLessThan(0);
    // The core families (owner reshape): a single events disable…
    const events = fixture.envelopes.filter(
      (env) => (env.payload as { feature: string }).feature === "events",
    );
    expect(events.map((env) => (env.payload as { enabled: boolean }).enabled)).toEqual([false]);
    // …and a sources sequence: the off→on pair, then the settings tail —
    // enable+settings, a plain old-shape re-enable (no settings key), and a
    // final enable+settings (the winner carries settings).
    const sources = fixture.envelopes.filter(
      (env) => (env.payload as { feature: string }).feature === "sources",
    );
    expect(sources.map((env) => (env.payload as { enabled: boolean }).enabled)).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
    expect(
      sources.map((env) => (env.payload as { settings?: unknown }).settings !== undefined),
    ).toEqual([false, false, true, false, true]);
    // Applicable in sequence: every HLC strictly follows the previous one.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
    // Strict schema: a retired pre-reshape feature id is rejected outright.
    expect(
      payloadSchemaFor("workspace.feature.set")!.safeParse({ feature: "journals", enabled: false })
        .success,
    ).toBe(false);
    expect(
      payloadSchemaFor("workspace.feature.set")!.safeParse({ feature: "spreadsheets", enabled: true })
        .success,
    ).toBe(false);
  });

  it("workspace-feature-set fixture also exercises the journal toggle: surfaces-only, off then on", () => {
    const fixture = fixtures.find((f) => f.name === "workspace-feature-set.json")!;
    const journal = fixture.envelopes.filter(
      (env) => (env.payload as { feature: string }).feature === "journal",
    );
    // The journal toggle rides the same LWW row as the families: an
    // off→on pair — the re-enable wins (the date classes stay always-on;
    // the toggle gates surfaces, not classes).
    expect(journal.map((env) => (env.payload as { enabled: boolean }).enabled)).toEqual([
      false,
      true,
    ]);
    const hlcA = journal[0]!.hlc as { physical: number; logical: number };
    const hlcB = journal[1]!.hlc as { physical: number; logical: number };
    expect(compareHlc(hlcA, hlcB)).toBeLessThan(0);
    // Strict schema: the plural spelling stays rejected outright.
    expect(
      payloadSchemaFor("workspace.feature.set")!.safeParse({ feature: "journals", enabled: false })
        .success,
    ).toBe(false);
  });

  it("workspace-feature-readitlater.json toggles the readItLater surface feature", () => {
    const fixture = fixtures.find((f) => f.name === "workspace-feature-readitlater.json")!;
    expect(fixture.envelopes.length).toBeGreaterThan(0);
    for (const env of fixture.envelopes) {
      expect(env.opType).toBe("workspace.feature.set");
      expect((env.payload as { feature: string }).feature).toBe("readItLater");
    }
    const hlcOf = (env: Record<string, unknown>) =>
      (env.hlc as { physical: number; logical: number }) ?? { physical: 0, logical: 0 };
    const [first, second] = fixture.envelopes;
    expect(compareHlc(hlcOf(first!), hlcOf(second!))).toBeLessThan(0);
    expect((second!.payload as { enabled: boolean }).enabled).toBe(false);
  });

  it("external-ref fixture pins the plugin-mapping lifecycle: set, many-refs-per-node, re-set moves, delete, the LWW races, and the hard-delete purge", () => {
    const fixture = fixtures.find((f) => f.name === "external-ref.json")!;
    const A = "0192a000-0000-7000-8000-000000000b10";
    const B = "0192a000-0000-7000-8000-000000000b11";
    const sets = fixture.envelopes.filter((env) => env.opType === "external_ref.set");
    const deletes = fixture.envelopes.filter((env) => env.opType === "external_ref.delete");
    // The bare payload shapes — the set carries exactly {ref, nodeId}, the
    // delete exactly {ref}; there is no reverse payload (the reverse read
    // scans the derived table).
    for (const env of sets) {
      expect(Object.keys(env.payload as Record<string, unknown>).sort()).toEqual(["nodeId", "ref"]);
    }
    for (const env of deletes) {
      expect(Object.keys(env.payload as Record<string, unknown>)).toEqual(["ref"]);
    }
    // gcal:abc is set on A then re-set on B — the move is a plain newer set…
    const gcal = sets.filter((env) => (env.payload as { ref: string }).ref === "gcal:event:abc123@google.com");
    expect(gcal.map((env) => (env.payload as { nodeId: string }).nodeId)).toEqual([A, B]);
    // …and readwise:highlight:12345 is deleted after its set.
    const readwiseSet = sets.find((env) => (env.payload as { ref: string }).ref === "readwise:highlight:12345")!;
    const readwiseDelete = deletes.find((env) => (env.payload as { ref: string }).ref === "readwise:highlight:12345")!;
    expect(compareHlc(readwiseSet.hlc as { physical: number; logical: number }, readwiseDelete.hlc as { physical: number; logical: number })).toBeLessThan(0);
    // The readitlater ref races two devices: the phone's later set (on B) wins.
    const race = sets.filter((env) => (env.payload as { ref: string }).ref === "readitlater:entry:7788");
    expect(race.map((env) => (env.payload as { nodeId: string }).nodeId)).toEqual([A, B]);
    expect(compareHlc(race[0]!.hlc as { physical: number; logical: number }, race[1]!.hlc as { physical: number; logical: number })).toBeLessThan(0);
    // def456's delete lands AFTER its set and wins; ghi789 survives until
    // the fixture's final permanent delete of A purges it.
    const last = fixture.envelopes[fixture.envelopes.length - 1]!;
    expect(last.opType).toBe("object.delete");
    expect(last.payload).toEqual({ objectId: A, permanent: true });
    // Strict schema: an empty ref, an oversize ref, a missing/foreign-keyed
    // nodeId, and any extra key are rejected outright.
    expect(payloadSchemaFor("external_ref.set")!.safeParse({ ref: "", nodeId: A }).success).toBe(false);
    expect(
      payloadSchemaFor("external_ref.set")!.safeParse({ ref: "x".repeat(513), nodeId: A }).success,
    ).toBe(false);
    expect(payloadSchemaFor("external_ref.set")!.safeParse({ ref: "gcal:event:x" }).success).toBe(false);
    expect(
      payloadSchemaFor("external_ref.set")!.safeParse({ ref: "gcal:event:x", nodeId: "not-a-uuid" }).success,
    ).toBe(false);
    expect(
      payloadSchemaFor("external_ref.set")!.safeParse({ ref: "gcal:event:x", nodeId: A, provider: "gcal" }).success,
    ).toBe(false);
    expect(payloadSchemaFor("external_ref.delete")!.safeParse({ ref: "" }).success).toBe(false);
    expect(
      payloadSchemaFor("external_ref.delete")!.safeParse({ ref: "gcal:event:x", nodeId: A }).success,
    ).toBe(false);
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("object-update-active fixture archives then unarchives via the active bit", () => {
    const fixture = fixtures.find((f) => f.name === "object-update-active.json")!;
    const page = "0192a000-0000-7000-8000-000000000a20";
    const other = "0192a000-0000-7000-8000-000000000a21";
    const updates = fixture.envelopes.filter((env) => env.opType === "object.update");
    // Archive page, archive the other page, unarchive page — one archived
    // node remains at the end (the default read hides it; the unarchived
    // one is back).
    expect(updates.map((env) => env.payload as Record<string, unknown>)).toEqual([
      { objectId: page, active: false },
      { objectId: other, active: false },
      { objectId: page, active: true },
    ]);
    // Strict schema: a non-boolean active is rejected outright.
    expect(
      objectUpdatePayload.safeParse({ objectId: page, active: "yes" }).success,
    ).toBe(false);
    // The bit is object.update-only — object.create carries no
    // appearance/fundamental fields (the wire-fields precedent).
    expect(
      payloadSchemaFor("object.create")!.safeParse({ objectId: page, active: false }).success,
    ).toBe(false);
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("object-delete-class-routing fixture addresses all four class-node delete arms", () => {
    const fixture = fixtures.find((f) => f.name === "object-delete-class-routing.json")!;
    const TASK = "00000000-0000-0000-0001-000000000012";
    const YEAR = "00000000-0000-0000-0001-000000000003";
    const QUOTE = "00000000-0000-0000-0001-000000000006";
    const GENRE = "0192a000-0000-7000-8000-000000000a23";
    const SHELF = "0192a000-0000-7000-8000-000000000a25";
    const MOOD = "0192a000-0000-7000-8000-000000000a27";
    const deletes = fixture.envelopes.filter((env) => env.opType === "object.delete");
    // Family base (task) → routed to the tasks toggle; locked system class
    // (year) → fails loud at the applier; other system class (quote) →
    // archival, not trash; user class (Genre) → plain trash row. The
    // payload is unchanged in every arm — routing is applier semantics.
    // The user-class arm then runs the full lifecycle: a trashed-then-
    // restored Shelf (registry projection off and back on) and a permanently
    // purged Mood (registry row dies with the node).
    expect(deletes.map((env) => env.payload as Record<string, unknown>)).toEqual([
      { objectId: TASK, permanent: false },
      { objectId: YEAR, permanent: false },
      { objectId: QUOTE, permanent: false },
      { objectId: GENRE, permanent: false },
      { objectId: SHELF, permanent: false },
      { objectId: MOOD, permanent: true },
    ]);
    // Membership carriers ride along: the task member and the Genre member
    // exist, and the class.delete op is retired — rejected outright like
    // any unknown op type (the strict registry carries no schema for it).
    expect(KNOWN_OP_TYPES).not.toContain("class.delete");
    expect(payloadSchemaFor("class.delete")).toBeUndefined();
    const creates = fixture.envelopes.filter((env) => env.opType === "object.create");
    expect(
      creates.map((env) => (env.payload as { classIds: string[] }).classIds),
    ).toEqual([[TASK], [GENRE]]);
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("code-block fixture: the token survives promotion stringification (survivor set)", () => {
    const fixture = fixtures.find((f) => f.name === "code-block.json")!;
    const blockCreate = fixture.envelopes[1]!;
    const ast = contentAstSchema.parse((blockCreate.payload as { contentAst: unknown }).contentAst);
    expect(ast[1]).toEqual({
      type: "code_block",
      language: "python",
      text: "print('hi')\nprint('bye')",
    });
    // The promotion is the third envelope: isEmbedded false on the block.
    expect(fixture.envelopes[2]!.payload).toMatchObject({ isEmbedded: false });
    // A language-less code_block is legal (plain text default).
    const plain = fixture.envelopes[3]!;
    expect((plain.payload as { contentAst: unknown[] }).contentAst).toEqual([
      { type: "code_block", text: "plain snippet" },
    ]);
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("heading-content fixture: the heading token carries the inline union; rich children and plain-block conversion exercise the full write surface", () => {
    const fixture = fixtures.find((f) => f.name === "heading-content.json")!;
    const headingBlock = "0192a000-0000-7000-8000-000000000721";
    const create = fixture.envelopes[1]!;
    const ast = contentAstSchema.parse((create.payload as { contentAst: unknown }).contentAst);
    expect(ast).toEqual([
      {
        type: "heading",
        children: [{ type: "text", text: "The opening argument" }],
      },
    ]);
    // The update rewrites the heading with rich children (hard_break inside).
    const update = fixture.envelopes[2]!;
    expect(update.payload).toMatchObject({ objectId: headingBlock });
    const updated = contentAstSchema.parse((update.payload as { contentAst: unknown }).contentAst);
    expect(updated[0]).toMatchObject({ type: "heading" });
    expect((updated[0] as { children: unknown[] }).children.map((t) => (t as { type: string }).type)).toEqual([
      "text",
      "hard_break",
      "text",
    ]);
    // A plain block converts TO a heading by content rewrite (envelope 4) —
    // the gesture is an ordinary object.update, no new op.
    const convert = fixture.envelopes[4]!;
    expect(convert.payload).toMatchObject({
      objectId: "0192a000-0000-7000-8000-000000000723",
    });
    expect((convert.payload as { contentAst: unknown[] }).contentAst).toEqual([
      { type: "heading", children: [{ type: "text", text: "A promoted plain block" }] },
    ]);
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("hr fixture: the token rides inline blocks and flattens away on promotion", () => {
    const fixture = fixtures.find((f) => f.name === "hr.json")!;
    const blockCreate = fixture.envelopes[1]!;
    const ast = contentAstSchema.parse((blockCreate.payload as { contentAst: unknown }).contentAst);
    expect(ast.map((token) => token.type)).toEqual(["text", "hr", "text"]);
    expect(fixture.envelopes[2]!.payload).toMatchObject({ isEmbedded: false });
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("embed-ref-view fixture: absent view = default embed; card views ride the token", () => {
    const fixture = fixtures.find((f) => f.name === "embed-ref-view.json")!;
    const update = fixture.envelopes[3]!;
    const ast = contentAstSchema.parse((update.payload as { contentAst: unknown }).contentAst);
    expect(ast[0]).toEqual({
      type: "embed_ref",
      nodeId: "0192a000-0000-7000-8000-000000000640",
    });
    expect(ast[1]).toEqual({
      type: "embed_ref",
      nodeId: "0192a000-0000-7000-8000-000000000640",
      view: "wide_card",
    });
    // Strict schema: a foreign view value is rejected outright.
    expect(
      contentAstSchema.safeParse([
        { type: "embed_ref", nodeId: "0192a000-0000-7000-8000-000000000640", view: "huge" },
      ]).success,
    ).toBe(false);
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("code_block and hr strict schemas reject unknown keys and bad shapes", () => {
    expect(
      contentAstSchema.safeParse([{ type: "code_block", text: "x", theme: "dark" }]).success,
    ).toBe(false);
    expect(contentAstSchema.safeParse([{ type: "code_block" }]).success).toBe(false);
    expect(
      contentAstSchema.safeParse([{ type: "code_block", language: "PyThOn", text: "x" }]).success,
    ).toBe(false);
    expect(contentAstSchema.safeParse([{ type: "hr", color: "red" }]).success).toBe(false);
  });

  it("mention stores id + customLabel only — the retired text/displayText keys are rejected", () => {
    const target = "0192a000-0000-7000-8000-000000000011";
    // The new shapes validate: bare and customLabel-carrying mentions.
    expect(contentAstSchema.safeParse([{ type: "mention", targetNodeId: target }]).success).toBe(true);
    expect(
      contentAstSchema.safeParse([{ type: "mention", targetNodeId: target, customLabel: "the Republic" }]).success,
    ).toBe(true);
    // The retired keys fail loud (strict — no backward compatibility).
    expect(
      contentAstSchema.safeParse([{ type: "mention", targetNodeId: target, text: "captured" }]).success,
    ).toBe(false);
    expect(
      contentAstSchema.safeParse([{ type: "mention", targetNodeId: target, displayText: "the Republic" }]).success,
    ).toBe(false);
  });

  it("uncapped-user-text fixture: mention customLabel, class_link displayText, and description accept >512 chars", () => {
    const fixture = fixtures.find((f) => f.name === "uncapped-user-text.json")!;
    const update = fixture.envelopes.find((env) => env.opType === "object.update")!;
    expect(objectUpdatePayload.safeParse(update.payload).success).toBe(true);
    const block = fixture.envelopes[3]!;
    const ast = contentAstSchema.parse((block.payload as { contentAst: unknown }).contentAst);
    expect((ast[0] as { customLabel: string }).customLabel).toHaveLength(1220);
    expect((ast[2] as { displayText: string }).displayText).toHaveLength(1220);
    expect(contentAstSchema.safeParse([ast[0], ast[2]]).success).toBe(true);
  });

  it("property-value-elements fixture: same-idx element adds coexist; remove + re-add ride the OR-Set", () => {
    const fixture = fixtures.find((f) => f.name === "property-value-elements.json")!;
    const sets = fixture.envelopes.filter((env) => env.opType === "property.set");
    const unsets = fixture.envelopes.filter((env) => env.opType === "property.unset");
    const withId = sets.filter((env) => "elementId" in (env.payload as object));
    const positional = sets.filter((env) => !("elementId" in (env.payload as object)));
    // Three element adds with DISTINCT ids…
    expect(withId.map((env) => (env.payload as { elementId: string }).elementId)).toEqual([
      "0192a000-0000-7000-8000-000000000721",
      "0192a000-0000-7000-8000-000000000722",
      "0192a000-0000-7000-8000-000000000723",
      // …the last two sharing idx 1 (concurrent adds — both must survive)…
      "0192a000-0000-7000-8000-000000000722",
    ]);
    // …and one legacy positional add (no elementId — the pre-PG5 carrier).
    expect(positional.map((env) => (env.payload as { idx: number }).idx)).toEqual([4]);
    expect(
      withId
        .slice(1, 3)
        .map((env) => (env.payload as { idx: number }).idx),
    ).toEqual([1, 1]);
    // The unset addresses the element, not a position.
    expect(unsets).toHaveLength(1);
    expect(unsets[0]!.payload).toMatchObject({
      elementId: "0192a000-0000-7000-8000-000000000722",
    });
    // Strict schema: a malformed element id is rejected outright.
    expect(
      payloadSchemaFor("property.set")!.safeParse({
        objectId: "0192a000-0000-7000-8000-000000000712",
        propertySchemaId: "0192a000-0000-7000-8000-000000000711",
        value: "x",
        elementId: "not-a-uuid",
      }).success,
    ).toBe(false);
    expect(
      payloadSchemaFor("property.unset")!.safeParse({
        objectId: "0192a000-0000-7000-8000-000000000712",
        propertySchemaId: "0192a000-0000-7000-8000-000000000711",
        elementId: "not-a-uuid",
      }).success,
    ).toBe(false);
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("class-property-active fixture: the disable wins the row LWW race; authored value survives inert", () => {
    const fixture = fixtures.find((f) => f.name === "class-property-active.json")!;
    const flips = fixture.envelopes.filter((env) => env.opType === "class.property.set");
    // Binding → enable (lower HLC, race loser) → disable (newer, winner) →
    // authored value → re-enable. The active flag rides the row LWW.
    expect(flips.map((env) => (env.payload as { active?: boolean }).active)).toEqual([
      undefined,
      true,
      false,
      true,
    ]);
    const hlcA = flips[1]!.hlc as { physical: number; logical: number };
    const hlcB = flips[2]!.hlc as { physical: number; logical: number };
    expect(compareHlc(hlcA, hlcB)).toBeLessThan(0);
    // Strict schema: a non-boolean active is rejected outright.
    expect(
      payloadSchemaFor("class.property.set")!.safeParse({
        classId: "0192a000-0000-7000-8000-000000000742",
        propertySchemaId: "0192a000-0000-7000-8000-000000000741",
        active: "yes",
      }).success,
    ).toBe(false);
    // Strict schema: the retired sequence key is rejected outright (class panels render alphabetically; live logs
    // rewrite via scripts/migrate-drop-binding-sequence.mts).
    expect(
      payloadSchemaFor("class.property.set")!.safeParse({
        classId: "0192a000-0000-7000-8000-000000000742",
        propertySchemaId: "0192a000-0000-7000-8000-000000000741",
        sequence: 1,
      }).success,
    ).toBe(false);
    // Display moved OFF the binding — it is a retired key there,
    // rejected by the strict schema like nodeType.
    expect(
      payloadSchemaFor("class.property.set")!.safeParse({
        classId: "0192a000-0000-7000-8000-000000000742",
        propertySchemaId: "0192a000-0000-7000-8000-000000000741",
        display: "bullet",
      }).success,
    ).toBe(false);
    expect(
      payloadSchemaFor("class.property.set")!.safeParse({
        classId: "0192a000-0000-7000-8000-000000000742",
        propertySchemaId: "0192a000-0000-7000-8000-000000000741",
        hideWhenEmpty: true,
      }).success,
    ).toBe(false);
    // The fixture's display write rides propertySchema.update instead.
    const displayUpdate = fixture.envelopes.find((env) => env.opType === "propertySchema.update")!;
    expect(displayUpdate).toBeDefined();
    expect(displayUpdate.payload).toEqual({
      propertySchemaId: "0192a000-0000-7000-8000-000000000741",
      display: "bullet",
    });
    // The schema op accepts the three values, rejects the unknown one, and
    // treats null as clear (the keep/clear contract).
    for (const value of ["panel", "bullet", "inline", null]) {
      expect(
        payloadSchemaFor("propertySchema.update")!.safeParse({
          propertySchemaId: "0192a000-0000-7000-8000-000000000741",
          display: value,
        }).success,
      ).toBe(true);
    }
    expect(
      payloadSchemaFor("propertySchema.update")!.safeParse({
        propertySchemaId: "0192a000-0000-7000-8000-000000000741",
        display: "hover",
      }).success,
    ).toBe(false);
    // The fixture's options carry the icon in the color grammar.
    const create = fixture.envelopes.find((env) => env.opType === "propertySchema.create")!;
    expect((create.payload as { options: Array<Record<string, unknown>> }).options[0]).toEqual({
      id: "opt-a",
      label: "A",
      icon: "mdiCircle",
      color: "yellow",
    });
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("class-property-pinned fixture: the interleaved phone pin loses the row LWW race; the unset deletes regardless", () => {
    const fixture = fixtures.find((f) => f.name === "class-property-pinned.json")!;
    const sets = fixture.envelopes.filter((env) => env.opType === "class.property.set");
    // Bind → pin → interleaved pin (lower HLC, race loser) → unpin (newer,
    // winner) → active-only patch (pinned kept) → pin back.
    expect(sets.map((env) => (env.payload as { pinned?: boolean }).pinned)).toEqual([
      true,
      true,
      false,
      undefined,
      true,
    ]);
    const phonePin = sets[1]!.hlc as { physical: number; logical: number };
    const unpin = sets[2]!.hlc as { physical: number; logical: number };
    expect(compareHlc(phonePin, unpin)).toBeLessThan(0);
    // The active-only patch (pinned omitted) keeps the stored flag — the
    // patch semantics identical to `active`.
    expect((sets[3]!.payload as { active?: boolean }).active).toBe(true);
    // Strict schema: a non-boolean pinned is rejected outright.
    expect(
      payloadSchemaFor("class.property.set")!.safeParse({
        classId: "0192a000-0000-7000-8000-000000000f0c",
        propertySchemaId: "0192a000-0000-7000-8000-000000000f0b",
        pinned: "yes",
      }).success,
    ).toBe(false);
    // The unset ignores pinning state: exactly {classId, propertySchemaId}.
    const unset = fixture.envelopes.find((env) => env.opType === "class.property.unset")!;
    expect(unset.payload).toEqual({
      classId: "0192a000-0000-7000-8000-000000000f0c",
      propertySchemaId: "0192a000-0000-7000-8000-000000000f0b",
    });
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("class-property-node-rows fixture: the interleaved phone flag loses the row LWW race; the unset deletes regardless", () => {
    const fixture = fixtures.find((f) => f.name === "class-property-node-rows.json")!;
    const sets = fixture.envelopes.filter((env) => env.opType === "class.property.set");
    // Bind → flag → interleaved flag (lower HLC, race loser) → unflag (newer,
    // winner) → active-only patch (flag kept) → flag back.
    expect(sets.map((env) => (env.payload as { showInNodeRows?: boolean }).showInNodeRows)).toEqual([
      true,
      true,
      false,
      undefined,
      true,
    ]);
    const phoneFlag = sets[1]!.hlc as { physical: number; logical: number };
    const unflag = sets[2]!.hlc as { physical: number; logical: number };
    expect(compareHlc(phoneFlag, unflag)).toBeLessThan(0);
    // The active-only patch (showInNodeRows omitted) keeps the stored flag —
    // the patch semantics identical to `pinned`/`active`.
    expect((sets[3]!.payload as { active?: boolean }).active).toBe(true);
    // Strict schema: a non-boolean showInNodeRows is rejected outright.
    expect(
      payloadSchemaFor("class.property.set")!.safeParse({
        classId: "0192a000-0000-7000-8000-000000000f2c",
        propertySchemaId: "0192a000-0000-7000-8000-000000000f2b",
        showInNodeRows: "yes",
      }).success,
    ).toBe(false);
    // The unset ignores preview state: exactly {classId, propertySchemaId}.
    const unset = fixture.envelopes.find((env) => env.opType === "class.property.unset")!;
    expect(unset.payload).toEqual({
      classId: "0192a000-0000-7000-8000-000000000f2c",
      propertySchemaId: "0192a000-0000-7000-8000-000000000f2b",
    });
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("property-date-qualifier fixture: refs ride the chain; the legacy string normalizes on write", () => {
    const fixture = fixtures.find((f) => f.name === "property-date-qualifier.json")!;
    const sets = fixture.envelopes.filter((env) => env.opType === "property.set");
    expect(sets).toHaveLength(2);
    // idx 0: canonical date-node refs through the year/month/day chain.
    expect((sets[0]!.payload as { metadata: unknown }).metadata).toEqual({
      startDate: { nodeId: "00000000-0000-0000-00dd-202003040000" },
      endDate: { nodeId: "00000000-0000-0000-00dd-202205060000" },
    });
    // idx 1: the legacy ISO string (the applier normalizes it to the
    // deterministic day-node ref — pinned by the store suite).
    expect((sets[1]!.payload as { metadata: unknown }).metadata).toEqual({
      startDate: "2019-01-15",
    });
    // The chain nodes exist (year/month/day for both qualifier dates).
    const created = new Set(
      fixture.envelopes
        .filter((env) => env.opType === "object.create")
        .map((env) => (env.payload as { objectId: string }).objectId),
    );
    for (const id of [
      "00000000-0000-0000-00bb-202000000000",
      "00000000-0000-0000-00aa-202003000000",
      "00000000-0000-0000-00dd-202003040000",
      "00000000-0000-0000-00bb-202200000000",
      "00000000-0000-0000-00aa-202205000000",
      "00000000-0000-0000-00dd-202205060000",
      "00000000-0000-0000-00bb-201900000000",
      "00000000-0000-0000-00aa-201901000000",
      "00000000-0000-0000-00dd-201901150000",
    ]) {
      expect(created.has(id), id).toBe(true);
    }
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });

  it("property-datetime fixture exercises the unified datetime value union end to end", () => {
    const fixture = fixtures.find((f) => f.name === "property-datetime.json")!;
    const creates = fixture.envelopes.filter((env) => env.opType === "propertySchema.create");
    // Day-precision default schema + a year-precision schema.
    expect(creates.map((env) => (env.payload as { type: string }).type)).toEqual([
      "datetime",
      "datetime",
    ]);
    expect(creates[0]!.payload).toMatchObject({
      propertySchemaId: "0192a000-0000-7000-8000-000000000810",
      name: "When",
    });
    expect(creates[1]!.payload).toMatchObject({
      propertySchemaId: "0192a000-0000-7000-8000-000000000811",
      name: "Year",
      datePrecision: "year",
    });
    // Strict schema: the retired date/date_range types are rejected outright.
    for (const retired of ["date", "date_range"]) {
      expect(
        payloadSchemaFor("propertySchema.create")!.safeParse({
          propertySchemaId: "0192a000-0000-7000-8000-000000000810",
          name: "x",
          type: retired,
        }).success,
      ).toBe(false);
    }
    // The value writes: full-day point, timed point, open range, timed range
    // end, year-precision point — every referenced chain node created first.
    const sets = fixture.envelopes.filter((env) => env.opType === "property.set");
    expect(sets.map((env) => (env.payload as { value: unknown }).value)).toEqual([
      { nodeId: "00000000-0000-0000-00dd-202407260000" },
      { nodeId: "00000000-0000-0000-00dd-202407260000", time: "14:30" },
      { start: { nodeId: "00000000-0000-0000-00dd-202407260000" }, end: null },
      {
        start: { nodeId: "00000000-0000-0000-00dd-202407260000" },
        end: { nodeId: "00000000-0000-0000-00dd-202408020000", time: "09:15" },
      },
      { nodeId: "00000000-0000-0000-00bb-202400000000" },
    ]);
    expect((sets[4]!.payload as { propertySchemaId: string }).propertySchemaId).toBe(
      "0192a000-0000-7000-8000-000000000811",
    );
    const created = new Set(
      fixture.envelopes
        .filter((env) => env.opType === "object.create")
        .map((env) => (env.payload as { objectId: string }).objectId),
    );
    for (const id of [
      "00000000-0000-0000-00bb-202400000000",
      "00000000-0000-0000-00aa-202407000000",
      "00000000-0000-0000-00dd-202407260000",
      "00000000-0000-0000-00aa-202408000000",
      "00000000-0000-0000-00dd-202408020000",
    ]) {
      expect(created.has(id), id).toBe(true);
    }
    // Applicable in sequence: HLCs strictly ascend.
    const hlcs = fixture.envelopes.map((env) => (env.hlc as { physical: number }).physical);
    expect([...hlcs].sort((x, y) => x - y)).toEqual(hlcs);
  });
});

describe("envelope v4", () => {
  it("rejects a missing protocolVersion", () => {
    const raw = {
      id: "0192a000-0000-7000-8000-0000000000ff",
      workspaceId: "0192a000-0000-7000-8000-000000000001",
      actorId: "0192a000-0000-7000-8000-000000000002",
      deviceId: "dev",
      hlc: { physical: 1, logical: 0 },
      affectedNodeIds: [],
      opType: "object.create",
      timestamp: "2026-09-24T12:00:00.000Z",
      payload: {},
    };
    expect(envelopeSchema.safeParse(raw).success).toBe(false);
  });

  it("rejects the retired protocolVersion 3 on local and wire schemas", () => {
    const raw = {
      id: "0192a000-0000-7000-8000-0000000000ff",
      protocolVersion: 3,
      workspaceId: "0192a000-0000-7000-8000-000000000001",
      actorId: "0192a000-0000-7000-8000-000000000002",
      deviceId: "dev",
      hlc: { physical: 1, logical: 0 },
      affectedNodeIds: [],
      opType: "object.create",
      timestamp: "2026-09-24T12:00:00.000Z",
      payload: {},
    };
    expect(envelopeSchema.safeParse(raw).success).toBe(false);
    expect(
      wireEnvelopeSchema.safeParse({
        id: raw.id,
        protocolVersion: 3,
        workspaceId: raw.workspaceId,
        payload: { $e: { iv: "aa", ct: "bb" } },
      }).success,
    ).toBe(false);
  });

  it("rejects the retired nodeType key on object.create and object.update (no wire compat)", () => {
    // Revision 11 retires nodeType outright; old stored logs are rewritten
    // by the one-time migration script — payloads carrying it must fail.
    const createParsed = payloadSchemaFor("object.create")!.safeParse({
      objectId: "0192a000-0000-7000-8000-000000000010",
      nodeType: "page",
      parentId: null,
    });
    expect(createParsed.success).toBe(false);
    const updateParsed = payloadSchemaFor("object.update")!.safeParse({
      objectId: "0192a000-0000-7000-8000-000000000010",
      nodeType: "page",
    });
    expect(updateParsed.success).toBe(false);
  });

  it("wireEnvelopeSchema accepts the $e slot; local envelopeSchema rejects it", () => {
    const wire = {
      id: "0192a000-0000-7000-8000-0000000000ff",
      protocolVersion: PROTOCOL_VERSION,
      workspaceId: "0192a000-0000-7000-8000-000000000001",
      keyEpoch: 0,
      payload: { $e: { iv: "aa", ct: "bb" } },
    };
    expect(wireEnvelopeSchema.safeParse(wire).success).toBe(true);
    expect(
      envelopeSchema.safeParse({
        ...wire,
        actorId: "0192a000-0000-7000-8000-000000000002",
        deviceId: "dev",
        hlc: { physical: 1, logical: 0 },
        opType: "object.create",
        timestamp: "2026-09-24T12:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  it("stamps uuidv7 ids and provenance claims", () => {
    const env = newEnvelope({
      workspaceId: "0192a000-0000-7000-8000-000000000001",
      actorId: "0192a000-0000-7000-8000-000000000002",
      deviceId: "laptop",
      client: "agent:scout",
      hlc: { physical: 1, logical: 0 },
      opType: "property.set",
      payload: {},
    });
    expect(env.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(env.client).toBe("agent:scout");
    expect(env.deviceId).toBe("laptop");
  });

  it("object.update rejects two simultaneous content carriers", () => {
    const schema = payloadSchemaFor("object.update")!;
    const parsed = schema.safeParse({
      objectId: "0192a000-0000-7000-8000-000000000010",
      contentAst: [],
      contentDeltaB64: "AA==",
    });
    expect(parsed.success).toBe(false);
  });
});

describe("property schema dates (SCHEMA.md \"Datetime\")", () => {
  const create = payloadSchemaFor("propertySchema.create")!;
  const update = payloadSchemaFor("propertySchema.update")!;

  it("propertySchema.create accepts optional datePrecision/dateQualified", () => {
    const base = {
      propertySchemaId: "0192a000-0000-7000-8000-0000000000d1",
      name: "founded",
      type: "datetime",
    };
    expect(create.safeParse(base).success).toBe(true);
    const full = create.safeParse({ ...base, datePrecision: "year", dateQualified: true });
    expect(full.success).toBe(true);
    if (full.success) {
      expect(full.data.datePrecision).toBe("year");
      expect(full.data.dateQualified).toBe(true);
    }
    // Absent stays absent (the read model applies the day/not-qualified defaults).
    const bare = create.safeParse(base);
    expect(bare.success && bare.data.datePrecision).toBeUndefined();
    // Invalid precision values fail loud.
    expect(create.safeParse({ ...base, datePrecision: "decade" }).success).toBe(false);
  });

  it("propertySchema.update patches datePrecision/dateQualified", () => {
    const parsed = update.safeParse({
      propertySchemaId: "0192a000-0000-7000-8000-0000000000d1",
      datePrecision: "month",
      dateQualified: false,
    });
    expect(parsed.success).toBe(true);
    expect(update.safeParse({ propertySchemaId: "0192a000-0000-7000-8000-0000000000d1" }).success).toBe(
      true,
    );
  });
});

describe("property schema scope + update fields", () => {
  const create = payloadSchemaFor("propertySchema.create")!;
  const update = payloadSchemaFor("propertySchema.update")!;
  const id = "0192a000-0000-7000-8000-0000000000d1";
  const classId = "00000000-0000-0000-0001-000000000023";

  it("create accepts icon + scopeClassIds; absent scopeClassIds = global", () => {
    const base = { propertySchemaId: id, name: "Genre", type: "text" };
    expect(create.safeParse(base).success).toBe(true);
    const full = create.safeParse({ ...base, icon: "mdiTagOutline", scopeClassIds: [classId] });
    expect(full.success).toBe(true);
    expect(create.safeParse({ ...base, icon: null, scopeClassIds: null }).success).toBe(true);
  });

  it("the retired scope key is rejected outright on create and update (no wire compat)", () => {
    for (const scope of ["global", "class", "object"]) {
      expect(
        create.safeParse({ propertySchemaId: id, name: "x", type: "text", scope }).success,
      ).toBe(false);
      expect(update.safeParse({ propertySchemaId: id, scope }).success).toBe(false);
    }
  });

  it("an empty scopeClassIds is rejected at create and update (one spelling of global)", () => {
    expect(create.safeParse({ propertySchemaId: id, name: "x", type: "text", scopeClassIds: [] }).success).toBe(false);
    expect(create.safeParse({ propertySchemaId: id, name: "x", type: "text", scopeClassIds: null }).success).toBe(true);
    expect(update.safeParse({ propertySchemaId: id, scopeClassIds: [] }).success).toBe(false);
    expect(update.safeParse({ propertySchemaId: id, scopeClassIds: null }).success).toBe(true);
  });

  it("update accepts the new fields nullable (keep/clear); unknown keys fail loud", () => {
    const full = update.safeParse({
      propertySchemaId: id,
      icon: "mdiStar",
      scopeClassIds: [classId],
      targetClassFilter: [classId],
      multi: true,
      validationRules: { min: 0, max: 10 },
    });
    expect(full.success).toBe(true);
    expect(
      update.safeParse({
        propertySchemaId: id,
        icon: null,
        scopeClassIds: null,
        targetClassFilter: null,
        multi: null,
        validationRules: null,
      }).success,
    ).toBe(true);
    expect(update.safeParse({ propertySchemaId: id, retiredKey: true }).success).toBe(false);
  });

  it("validationRules shape: min/max are numbers, pattern a string, min <= max", () => {
    expect(update.safeParse({ propertySchemaId: id, validationRules: {} }).success).toBe(true);
    expect(
      update.safeParse({ propertySchemaId: id, validationRules: { min: 5, max: 1 } }).success,
    ).toBe(false);
    expect(
      update.safeParse({ propertySchemaId: id, validationRules: { min: "0" } }).success,
    ).toBe(false);
    expect(
      update.safeParse({ propertySchemaId: id, validationRules: { pattern: 7 } }).success,
    ).toBe(false);
    expect(
      update.safeParse({ propertySchemaId: id, validationRules: { min: 1, max: 2, extra: 3 } }).success,
    ).toBe(false);
    // Type applicability (min on number only, pattern on text/url/email only)
    // is an APPLY-time rule against the stored schema type — the store suite
    // pins it; the payload schema deliberately carries no type.
  });
});

describe("HLC clock", () => {
  it("is monotonic within a device", () => {
    const clock = new Clock("dev");
    const a = clock.now(1000);
    const b = clock.now(1000);
    const c = clock.now(999);
    expect(compareHlc(a, b)).toBeLessThan(0);
    expect(compareHlc(b, c)).toBeLessThan(0);
  });

  it("merges received clocks without going backwards", () => {
    const clock = new Clock("dev");
    clock.now(1000);
    const merged = clock.update({ physical: 2000, logical: 5 }, 1500);
    expect(merged.physical).toBe(2000);
    expect(merged.logical).toBeGreaterThanOrEqual(6);
    const next = clock.now(2000);
    expect(compareHlc(next, merged)).toBeGreaterThan(0);
  });
});

describe("semantic link and verb marks + RGA mark edit (Phase 1 wire grammar)", () => {
  const mergeSchema = payloadSchemaFor("object.text.merge")!;
  const targetId = [1, "0192a000-0000-7000-8000-000000000101", 0];

  it("parses text runs carrying link and verb marks alongside boolean marks", () => {
    const ast = contentAstSchema.parse([
      {
        type: "text",
        text: "API docs",
        marks: ["bold", { type: "link", href: "https://example.com/docs" }],
      },
      {
        type: "text",
        text: "contradicts",
        marks: [
          {
            type: "verb",
            verb: "cites",
            metadata: { locator: "p. 42", candidateSpans: ["0192a000-0000-7000-8000-000000000011"] },
          },
        ],
      },
    ]);
    expect(ast).toHaveLength(2);
  });

  it("rejects malformed link/verb marks and unknown mark objects", () => {
    for (const marks of [
      [{ type: "link", href: "" }],
      [{ type: "link", href: "https://example.com", linkId: "0192a000-0000-7000-8000-000000000099" }],
      [{ type: "verb", verb: "" }],
      [{ type: "underline" }],
      [{ type: "comment", text: "x" }],
    ]) {
      expect(contentAstSchema.safeParse([{ type: "text", text: "x", marks }]).success).toBe(false);
    }
  });

  it("accepts RGA mark edits for boolean, link, and verb slots, including null clears", () => {
    const parsed = mergeSchema.parse({
      objectId: "0192a000-0000-7000-8000-000000000020",
      lamport: 4,
      edits: [
        {
          type: "mark",
          targets: [targetId],
          ops: [
            { key: "bold", value: true },
            { key: "link", value: { href: "https://example.com/docs" } },
            { key: "link", value: null },
            { key: "verb", value: { verb: { propertySchemaId: "0192a000-0000-7000-8000-000000000099" } } },
            { key: "verb", value: null },
          ],
        },
      ],
    });
    expect(parsed.edits[0]).toMatchObject({ type: "mark", targets: [targetId] });
  });

  it("validates link and verb marks inside insert atoms", () => {
    const ok = mergeSchema.safeParse({
      objectId: "0192a000-0000-7000-8000-000000000020",
      lamport: 5,
      edits: [
        {
          type: "insert",
          after: null,
          atoms: [{ kind: "text", char: "a", marks: [{ type: "link", href: "https://example.com" }] }],
        },
      ],
    });
    expect(ok.success).toBe(true);
  });

  it("rejects malformed mark edits (empty targets/ops, unknown keys, extra fields, >16 ops)", () => {
    const base = { objectId: "0192a000-0000-7000-8000-000000000020", lamport: 6 };
    for (const edit of [
      { type: "mark", targets: [], ops: [{ key: "bold", value: true }] },
      { type: "mark", targets: [targetId], ops: [] },
      { type: "mark", targets: [targetId], ops: [{ key: "linkId", value: "x" }] },
      { type: "mark", targets: [targetId], ops: [{ key: "link", value: { href: "https://example.com", extra: 1 } }] },
      { type: "mark", targets: [targetId], ops: [{ key: "bold", value: "yes" }] },
      { type: "mark", targets: [targetId], ops: [{ key: "bold", value: true }], unexpected: 1 },
      { type: "mark", targets: [targetId], ops: Array.from({ length: 17 }, () => ({ key: "bold", value: true })) },
    ]) {
      expect(mergeSchema.safeParse({ ...base, edits: [edit] }).success, JSON.stringify(edit)).toBe(false);
    }
  });
});
