/**
 * builderSupport — the visual builder's explicitly versioned AST subset
 * (the filters/queries proposal's preservation law). The block builder edits
 * a bare condition GROUP: every v2 condition type is row-editable, but the
 * draft carries no scope, sort, or aggregation. An AST that rides any of
 * those is VALID — it must never be discarded or silently weakened:
 *
 *  - `analyzeBuilderSupport` names exactly why form editing is unavailable;
 *  - the query-node surface withholds the Apply-to-tab commit for an
 *    unsupported stored AST (no write path — every condition is preserved)
 *    and shows the reasons next to the builder;
 *  - the Raw AST register stays the lossless editing path for the full AST
 *    (it rejects non-group JSON without touching the draft).
 */

import { safeParseQueryAst, type QueryAst } from "@notees/query";

export type BuilderSupport =
  | { editable: true }
  | { editable: false; reasons: string[] };

/** The human names of the scopes the builder cannot edit. */
const SCOPE_LABELS: Record<string, string> = {
  pages: "the pages scope",
  subtree: "a subtree scope",
  linkedTo: "a linked-to scope",
};

export function analyzeBuilderSupport(raw: unknown): BuilderSupport {
  const parsed = safeParseQueryAst(raw);
  if (!parsed.success) {
    return {
      editable: false,
      reasons: ["not a valid QueryAST v2 — the raw register names the schema error"],
    };
  }
  const ast: QueryAst = parsed.data;
  const reasons: string[] = [];
  if (ast.scope.type !== "entire_workspace") {
    reasons.push(
      `${SCOPE_LABELS[ast.scope.type] ?? `the ${ast.scope.type} scope`} is outside the builder's subset (it edits workspace-wide queries)`,
    );
  }
  if (ast.sort !== undefined) {
    reasons.push("a sort order is outside the builder's subset");
  }
  if (ast.aggregation !== undefined) {
    reasons.push("an aggregation is outside the builder's subset");
  }
  return reasons.length === 0 ? { editable: true } : { editable: false, reasons };
}
