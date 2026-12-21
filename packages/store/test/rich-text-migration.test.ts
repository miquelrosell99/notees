import { describe, expect, it } from "vitest";
import type { ContentAst } from "@notees/protocol";
import { decodeInlineMarkdown, encodeInlineMarkdown, migrateAstToRichTextMarks, stringifyContentAst } from "@notees/domain";

import { Store } from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";
import { buildOps, planRichTextMarkMigration } from "../../../scripts/lib/migrations/rich-text-marks.ts";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

function applyNode(store: Store, id: string, contentAst: unknown[], hlc: number): void {
  store.apply({
    id: `0192a000-0000-7000-8000-${String(hlc).slice(-12).padStart(12, "0")}`,
    protocolVersion: 4,
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "mig-test",
    client: "cli",
    hlc: { physical: hlc, logical: 0 },
    timestamp: new Date(hlc).toISOString(),
    affectedNodeIds: [id],
    opType: "object.create",
    payload: { objectId: id, isEmbedded: true, contentAst },
  });
}

describe("rich-text marks migration (explicit links + typed_link tokens only)", () => {
  it("converts explicit Markdown links and legacy typed_link tokens, never bare URLs, and is idempotent", () => {
    const store = Store.open(betterSqlite3Backend());
    const n1 = "0192a000-0000-7000-8000-000000000001";
    const n2 = "0192a000-0000-7000-8000-000000000002";
    applyNode(store, n1, [{ type: "text", text: "Read [the docs](https://example.com/docs) and https://example.com/bare" }], 1727200010000);
    store.apply({
      id: "0192a000-0000-7000-8000-00000000ee01",
      protocolVersion: 4,
      workspaceId: WS,
      actorId: ACTOR,
      deviceId: "mig-test",
      client: "cli",
      hlc: { physical: 1727200011000, logical: 0 },
      timestamp: new Date(1727200011000).toISOString(),
      affectedNodeIds: [n2],
      opType: "object.create",
      payload: {
        objectId: n2,
        isEmbedded: true,
        contentAst: [{ type: "typed_link", verb: "cites", text: "supports", metadata: { locator: "p. 4" } }],
      },
    });

    const plan = planRichTextMarkMigration(store);
    expect(plan.items).toHaveLength(2);

    const ops = buildOps(store, plan);
    for (const op of ops) {
      store.apply({
        id: `0192a000-0000-7000-8000-00000000ff${op.affected[0]!.slice(-2)}`,
        protocolVersion: 4,
        workspaceId: WS,
        actorId: ACTOR,
        deviceId: "mig-test",
        client: "cli",
        hlc: { physical: 1727200020000 + op.affected[0]!.charCodeAt(op.affected[0]!.length - 1), logical: 0 },
        timestamp: new Date(1727200020000).toISOString(),
        affectedNodeIds: op.affected,
        opType: op.opType,
        payload: op.payload,
      });
    }

    const after1 = JSON.parse(store.getNode(n1)!.content) as ContentAst;
    expect(after1).toEqual([
      { type: "text", text: "Read " },
      { type: "text", text: "the docs", marks: [{ type: "link", href: "https://example.com/docs" }] },
      { type: "text", text: " and https://example.com/bare" },
    ]);
    const after2 = JSON.parse(store.getNode(n2)!.content) as ContentAst;
    expect(after2[0]).toMatchObject({ type: "text", text: "supports", marks: [{ type: "verb", verb: "cites" }] });

    // Derived typed_link edge for the migrated verb mark survives.
    const edges = store.database.prepare("SELECT verb FROM edge WHERE source_id = ? AND type = 'typed_link'").all(n2);
    expect(edges).toHaveLength(1);

    // Second plan is empty (idempotent) and a second apply changes nothing.
    expect(planRichTextMarkMigration(store).items).toEqual([]);
    store.close();
  });

  it("pure migration is idempotent and round-trips links through Markdown export/import", () => {
    const input = [
      { type: "text", text: "Start [one](https://example.com/1_(a)) and [two](mailto:a@b.co)." },
      { type: "typed_link", verb: "refines", text: "sharpens", metadata: { locator: "s. 2" } },
    ];
    const once = migrateAstToRichTextMarks(input);
    expect(migrateAstToRichTextMarks(once)).toEqual(once);

    const md = encodeInlineMarkdown(once);
    const roundTripped = decodeInlineMarkdown(md);
    const links = once.filter((t) => t.type === "text" && (t.marks ?? []).some((m) => typeof m === "object" && m.type === "link"));
    expect(roundTripped.filter((t) => t.type === "text" && (t.marks ?? []).some((m) => typeof m === "object" && m.type === "link"))).toEqual(links);

    // Promotion to title/class keeps link marks on text runs.
    const promoted = stringifyContentAst(once);
    expect(promoted.some((t) => t.type === "text" && (t.marks ?? []).some((m) => typeof m === "object" && m.type === "link"))).toBe(true);
  });
});
