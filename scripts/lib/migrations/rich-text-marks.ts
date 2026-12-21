/**
 * Rich-text mark migration planner — converts explicit `[label](href)` spans
 * and legacy `typed_link` tokens to semantic `link` and `verb` marks.
 *
 * Pure and node-free over a `Store` (the client-side executor pattern):
 * keyed clients pass their local derived store and submit the returned
 * `object.update` ops through the normal write path. Bare URLs on existing
 * nodes are never linkified. Idempotent: once migrated, re-planning yields
 * an empty plan.
 */

import { migrateAstToRichTextMarks } from "../../../packages/domain/src/index.ts";
import type { Store } from "../../../packages/store/src/index.ts";

export interface RichTextMarkMigrationItem {
  objectId: string;
  before: unknown[];
  after: unknown[];
}

export interface RichTextMarkMigrationPlan {
  items: RichTextMarkMigrationItem[];
}

export interface RichTextMarkMigrationOp {
  opType: "object.update";
  payload: { objectId: string; contentAst: unknown[]; textSplice?: unknown };
  affected: string[];
}

export function planRichTextMarkMigration(store: Store): RichTextMarkMigrationPlan {
  const rows = store.database.prepare("SELECT id, content FROM node ORDER BY id").all() as Array<{
    id: string;
    content: string;
  }>;
  const items: RichTextMarkMigrationItem[] = [];
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.content);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const next = migrateAstToRichTextMarks(parsed);
    if (JSON.stringify(next) === JSON.stringify(parsed)) continue;
    items.push({ objectId: row.id, before: parsed, after: next });
  }
  return { items };
}

export function buildOps(store: Store, plan: RichTextMarkMigrationPlan): RichTextMarkMigrationOp[] {
  return plan.items.map((item) => {
    const textSplice = store.getTextSplice(item.objectId, item.after as never);
    return {
      opType: "object.update",
      payload: {
        objectId: item.objectId,
        contentAst: item.after,
        ...(textSplice !== null ? { textSplice } : {}),
      },
      affected: [item.objectId],
    };
  });
}
