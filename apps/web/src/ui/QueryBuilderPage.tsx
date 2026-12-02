/**
 * QueryBuilderPage — the routed visual query builder (the filters/queries
 * proposal's builder-view slice): the full-grammar block builder as a
 * first-class surface at /query-builder (law 9 — the surface owns its URL
 * AND its tab title, "Query builder - Notees" through the App's title
 * effect). Where the query node's section and the collection toolbars host
 * the builder as a panel over SOMEONE ELSE's query, this surface is the
 * standalone workbench: build a query, watch the canonical DSL serialize
 * live, run it against the workspace, and take the result away — copy the
 * DSL, copy the AST JSON, or download the AST as a file.
 *
 * Deep links seed the draft (read on mount, the SearchPage ?q= precedent):
 *  - `?q=<dsl>` — the compact text form, parsed through the DSL's own
 *    resolvers (class/property/node names);
 *  - `?ast=<json>` — a serialized QueryAST v2.
 *
 * The preservation law rides the deep link too: an AST that parses but
 * rides a scope, sort, or aggregation the builder's subset cannot carry
 * (analyzeBuilderSupport) opens in the READ-ONLY register — the explanation
 * names exactly why form editing is unavailable and the full AST renders
 * verbatim — never a lossy form. The query still runs (it is valid), and
 * the copy/download actions still carry it away untouched. An unparseable
 * seed (bad JSON, a DSL parse error, a non-v2 AST) fails loud in an alert
 * and the builder starts empty — the seed text is never silently dropped
 * into a half-state.
 *
 * The DSL line is the LIVE canonical serialization of the composed draft
 * (the same AST the run consumes — half-typed rows prune out of both). A
 * draft the DSL cannot spell (a date condition, an ANY-of class pick, …)
 * says so honestly instead of approximating (SerializeError's message).
 */

import { useMemo, useState } from "react";

import {
  parseQueryLanguage,
  safeParseQueryAst,
  serializeQuery,
  type Group,
  type QueryAst,
  type QueryLanguageResolvers,
  type QuerySerializeResolvers,
} from "@notees/query";

import type { AnyClient, ViewMode } from "../features/collection/index.js";
import { FilterBlockBuilder } from "../features/collection/FilterBlockBuilder.js";
import { analyzeBuilderSupport } from "../features/collection/builderSupport.js";
import { filterQueryToGroup } from "../features/collection/filterQuery.js";
import { ViewSwitcher } from "../features/collection/ViewSwitcher.js";
import { Badge } from "../components/ui/kit/Badge.js";
import { Button } from "../components/ui/kit/Button.js";
import { Input } from "../components/ui/kit/Input.js";
import { SurfaceTopBar } from "../components/ui/kit/SurfaceTopBar.js";
import { titleOfNode } from "./dateDisplay.js";
import { QueryResultsBody } from "./queryResults.js";
import { useQueryRun } from "./queryRun.js";
import { downloadTextFile } from "./queryExport.js";

import "./QueryBuilderPage.css";

/** The results' view modes: the two primary list lenses (the query-node
 *  register's outline/table pair — pivot/gantt/calendar stay on the hosted
 *  surfaces, which own the availability gating). */
const BUILDER_VIEW_MODES: readonly ViewMode[] = ["outline", "table"];

const EMPTY_GROUP: Group = { type: "group", logic: "and", children: [] };

/** How the surface opened: an editable draft, a preserved read-only AST, or a failed seed. */
type BuilderSeed =
  | { mode: "edit"; group: Group }
  | { mode: "readonly"; ast: QueryAst; reasons: string[] }
  | { mode: "error"; message: string };

/** Name → id resolvers for the DSL parse (the colorGroups register). */
function parseResolversFor(client: AnyClient): QueryLanguageResolvers {
  return {
    resolveClass: (name) =>
      client
        .listClasses()
        .find((cls) => (titleOfNode(cls) || "").toLowerCase() === name.toLowerCase())?.id,
    resolvePropertySchema: (name) =>
      client
        .listPropertySchemas()
        .find((schema) => schema.name.toLowerCase() === name.toLowerCase())?.id,
    resolveNode: (name) => client.resolveNodeByName(name) ?? undefined,
  };
}

/** Id → name resolvers for the canonical DSL serialization. */
function serializeResolversFor(client: AnyClient): QuerySerializeResolvers {
  return {
    resolveClassName: (id) => {
      const node = client.getNode(id);
      return node !== undefined ? titleOfNode(node) || undefined : undefined;
    },
    resolvePropertySchemaName: (id) =>
      client.listPropertySchemas().find((schema) => schema.id === id)?.name,
    resolveNodeName: (id) => {
      const node = client.getNode(id);
      return node !== undefined ? titleOfNode(node) || undefined : undefined;
    },
  };
}

/** The deep-link seed: ?ast= wins over ?q= (the fuller form); both absent = the empty draft. */
function seedFromParams(client: AnyClient, dsl: string | undefined, ast: string | undefined): BuilderSeed {
  if (ast !== undefined && ast.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(ast);
    } catch (error) {
      return {
        mode: "error",
        message: `The linked query AST is not valid JSON — ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const valid = safeParseQueryAst(parsed);
    if (!valid.success) {
      return {
        mode: "error",
        message: "The linked query AST is not a valid QueryAST v2 — the builder started empty instead of guessing.",
      };
    }
    const support = analyzeBuilderSupport(parsed);
    if (!support.editable) {
      // The preservation law on the deep link: an out-of-subset AST opens
      // read-only — never a form that would silently drop what it cannot
      // carry.
      return { mode: "readonly", ast: valid.data, reasons: support.reasons };
    }
    return { mode: "edit", group: valid.data.root };
  }
  if (dsl !== undefined && dsl.trim() !== "") {
    try {
      const parsed = parseQueryLanguage(dsl, { resolvers: parseResolversFor(client) });
      return { mode: "edit", group: parsed.root };
    } catch (error) {
      return {
        mode: "error",
        message: `The linked query text did not parse — ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return { mode: "edit", group: EMPTY_GROUP };
}

export interface QueryBuilderPageProps {
  client: AnyClient;
  /** The App-level open funnel (result-row navigation). */
  onOpenNode: (nodeId: string) => void;
  /** Deep-link seed: the compact text form (?q=), read on mount. */
  initialDsl?: string | undefined;
  /** Deep-link seed: a serialized QueryAST v2 (?ast=), read on mount. */
  initialAst?: string | undefined;
}

export function QueryBuilderPage({ client, onOpenNode, initialDsl, initialAst }: QueryBuilderPageProps) {
  // The seed parses ONCE on mount (the SearchPage initialQuery precedent);
  // later edits never re-read the URL.
  const [seed] = useState<BuilderSeed>(() => seedFromParams(client, initialDsl, initialAst));
  /**
   * The read-only register's state (an out-of-subset deep-linked AST): held
   * as state so "Start a new query" can leave it — the seed itself is
   * immutable mount history.
   */
  const [stored, setStored] = useState<Extract<BuilderSeed, { mode: "readonly" }> | null>(() =>
    seed.mode === "readonly" ? seed : null,
  );
  const readonly = stored !== null;
  const [group, setGroup] = useState<Group>(() => (seed.mode === "edit" ? seed.group : EMPTY_GROUP));
  const [viewMode, setViewMode] = useState<ViewMode>("outline");
  /** The copy/download feedback line (role="status" — announced politely). */
  const [notice, setNotice] = useState<string | null>(null);

  // The one AST the surface answers for: the composed draft in edit mode
  // (half-typed rows prune, exactly like the hosted builders), the stored
  // AST verbatim in the read-only register.
  const composed = filterQueryToGroup({ group });
  const ast: QueryAst | null = stored !== null
    ? stored.ast
    : composed === null
      ? null
      : { version: 2, scope: { type: "entire_workspace" }, root: composed };
  const astKey = JSON.stringify(ast ?? null);

  // The live canonical DSL of THAT ast — a draft the text form cannot spell
  // names why instead of approximating.
  const [dsl, dslError] = useMemo((): [string | null, string | null] => {
    if (ast === null) return [null, null];
    try {
      return [serializeQuery(ast, { resolvers: serializeResolversFor(client) }), null];
    } catch (error) {
      return [null, error instanceof Error ? error.message : String(error)];
    }
    // astKey is the identity; ast itself is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, astKey]);

  const run = useQueryRun(client, ast, { enabled: ast !== null });
  const resultCount =
    run.result === null
      ? null
      : run.result.kind === "query"
        ? run.result.ids.length
        : run.result.rows.length;

  const copyText = (text: string, label: string): void => {
    const clipboard = navigator.clipboard;
    if (clipboard === undefined) {
      setNotice(`${label} could not be copied — the clipboard is unavailable here.`);
      return;
    }
    clipboard.writeText(text).then(
      () => setNotice(`${label} copied to clipboard.`),
      () => setNotice(`${label} could not be copied — the clipboard refused.`),
    );
  };

  const copyAst = (): void => {
    if (ast === null) return;
    copyText(JSON.stringify(ast, null, 2), "Query AST");
  };

  const downloadAst = (): void => {
    if (ast === null) return;
    downloadTextFile("notees-query.json", JSON.stringify(ast, null, 2));
    setNotice("Query AST downloaded as notees-query.json.");
  };

  /** The read-only register's exit: a fresh empty draft (the URL seed is spent). */
  const startNew = (): void => {
    setStored(null);
    setGroup(EMPTY_GROUP);
    setNotice(null);
  };

  return (
    <div className="nt-qb">
      <SurfaceTopBar
        title="Query builder"
        titleExtra={
          resultCount !== null ? <Badge size="sm">{resultCount}</Badge> : undefined
        }
      />
      <div className="nt-qb__body">
        <div className="nt-qb__content">
          {seed.mode === "error" && (
            <p className="nt-qb__seed-error" role="alert">
              {seed.message}
            </p>
          )}
          {readonly && stored !== null ? (
            <section className="nt-qb__readonly" aria-label="Stored query (read-only)">
              <p className="nt-qb__readonly-note" role="status">
                The visual builder can’t edit this query without losing conditions:{" "}
                {stored.reasons.join("; ")}. The stored query is untouched — it runs below and
                copies/downloads verbatim.
              </p>
              <pre className="nt-qb__raw" aria-label="Query AST (read-only)" tabIndex={0}>
                {JSON.stringify(stored.ast, null, 2)}
              </pre>
              {dslError !== null && (
                <p className="nt-qb__dsl-note">No canonical DSL for this query — {dslError}.</p>
              )}
              <div className="nt-qb__actions">
                <Button type="button" variant="outline" size="sm" onClick={copyAst}>
                  Copy AST
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={downloadAst}>
                  Download AST
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={startNew}>
                  Start a new query
                </Button>
              </div>
            </section>
          ) : (
            <>
              {/* The host-less register: no selfNodeId — the Self target
                  mode is not offered (there is no hosting page to resolve
                  against; the compiler would fail loud). */}
              <FilterBlockBuilder client={client} group={group} onChange={setGroup} />
              <div className="nt-qb__dsl">
                <label className="nt-qb__dsl-label" htmlFor="nt-qb-dsl">
                  Canonical DSL
                </label>
                <div className="nt-qb__dsl-row">
                  <Input
                    id="nt-qb-dsl"
                    size="sm"
                    readOnly
                    value={dsl ?? ""}
                    placeholder={
                      ast === null ? "Compose a condition to see the DSL" : "This query has no DSL spelling"
                    }
                    aria-label="Canonical query DSL"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={dsl === null}
                    onClick={() => dsl !== null && copyText(dsl, "Query DSL")}
                  >
                    Copy DSL
                  </Button>
                </div>
                {dslError !== null && <p className="nt-qb__dsl-note">{dslError}.</p>}
              </div>
              <div className="nt-qb__actions">
                <Button type="button" variant="outline" size="sm" disabled={ast === null} onClick={copyAst}>
                  Copy AST
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={ast === null} onClick={downloadAst}>
                  Download AST
                </Button>
              </div>
            </>
          )}
          {notice !== null && (
            <p className="nt-qb__notice" role="status">
              {notice}
            </p>
          )}
          <section className="nt-qb__results" aria-label="Query results">
            <div className="nt-qb__results-head">
              <h2 className="nt-qb__results-title">Results</h2>
              <ViewSwitcher
                modes={[...BUILDER_VIEW_MODES]}
                value={viewMode}
                onChange={(mode) => setViewMode(mode as ViewMode)}
              />
            </div>
            <QueryResultsBody
              client={client}
              ast={ast}
              run={run}
              unspecified={ast === null}
              viewMode={viewMode}
              onOpenNode={onOpenNode}
            />
          </section>
        </div>
      </div>
    </div>
  );
}