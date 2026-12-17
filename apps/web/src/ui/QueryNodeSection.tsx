/**
 * QueryNodeSection — the query node's chrome BELOW the block's content row
 *: the block stays a normal, typeable row, MARKED
 * by the query system class (the whiteboard precedent — class = identity
 * and membership, so every query in the workspace lists through the class
 * machinery). The block's first `query` content token carries the DEFAULT
 * tab's AST as payload and renders nothing in the stream; a classed block
 * without a token is an unspecified query (the "Set a query to see results"
 * state) and the first Apply creates the token. After the content row the block renders the nodecollection chrome,
 * exactly like a system section:
 *
 *  - NodeCollectionTabs — the DEFAULT tab (the token's queryAst, refined by
 *    the op log) + custom tabs (node-scoped views on the empty section key,
 *    the node's "main query" surface) + "+", which creates the tab
 *    immediately from the bar's draft;
 *  - NodeCollectionToolbar (the trailing cluster, LAST so its structured panel
 *    wraps a full-width line beneath the tab row) — the full-grammar
 *    builder as an EDITOR OF THE SELECTED TAB'S QUERY (the Notion register):
 *    opening the panel seeds the draft from the tab's stored AST, every edit
 *    re-runs the results as a live preview, and the labeled "Apply to <tab>"
 *    commit (with the "Revert" escape) writes the SELECTED tab's query — the
 *    default tab → the token's queryAst through the normal content update
 *    path; a custom tab → the view row via updateSectionViewAst. Closing the
 *    panel discards unapplied edits; switching tabs re-seeds. A stored AST
 *    the builder's subset cannot carry (a non-workspace scope, a sort, an
 *    aggregation) opens the read-only register instead — the preservation
 *    law, the reasons render beside the toolbar;
 *  - the shared QueryResults body (list/table + aggregate grid, the
 *    QUERY_RESULT_CAP window) plus the registry-backed view switcher and the
 *    ids-based Markdown export.
 *
 * The view switcher's mode is TRANSIENT component state (the registry backs
 * the switch — pivot is a registry mode now — but the selection itself is
 * never persisted). The token's `view` record (title/
 * isDefault) belongs to the Queries hub's saved views and is not read here.
 */

import { useEffect, useMemo, useState } from "react";

import { parseQueryAst, type Group, type QueryAst } from "@notees/query";

import { NodeCollectionTabs, NodeCollectionTopBar, SECTION_DEFAULT_TAB, useAvailableViewModes, ViewSwitcher } from "../features/collection/index.js";
import { NodeCollectionToolbar } from "../features/collection/NodeCollectionToolbar.js";
import { analyzeBuilderSupport } from "../features/collection/builderSupport.js";
import { containingPageIdOf } from "../features/collection/sectionViewResolve.js";
import {
  updateSectionViewAst,
  useSectionViews,
} from "../features/collection/sectionViews.js";
import {
  EMPTY_FILTER_QUERY,
  FACTORY_QUERY_AST,
  filterQueryToGroup,
  type FilterQuery,
} from "../features/collection/filterQuery.js";
import type { AnyClient, ViewMode } from "../features/collection/index.js";
import { MoreActions } from "../components/ui/kit/index.js";
import { QueryResultsBody, isUnspecifiedQueryAst } from "./queryResults.js";
import { queryResultItems, useQueryRun } from "./queryRun.js";
import { appendQueryToken, updateQueryTokenAst } from "./queryTokens.js";
import { buildQueryExportMarkdown, downloadTextFile, queryExportFileName } from "./queryExport.js";

import "./QueryNodeSection.css";

// --- slash-created query nodes: builder auto-open --------------------------------
//
// The `/query` slash flow (BlockTextEditor, edit mode) marks the block and
// wants the structured builder open when the section renders. The request is
// a module-level queue consumed on mount (a listener pattern would race: the
// request fires before this mounts).

/** The query results' view modes (the registry switcher): outline/table
 *  primary, pivot + gantt on the "…" overflow — gantt availability-gated on
 *  the results carrying a valued date property. */
const QUERY_VIEW_MODES: readonly ViewMode[] = ["outline", "table", "pivot", "gantt", "calendar"];

const pendingBuilderOpens = new Set<string>();

/** Ask the live section at `ownerId` to open its structured builder. */
export function requestQueryBuilderOpen(ownerId: string): void {
  pendingBuilderOpens.add(ownerId);
}

/** Loose-token parse: a malformed default AST surfaces as the invalid-query line. */
function safeParseAst(raw: unknown): QueryAst | null {
  try {
    return parseQueryAst(raw);
  } catch {
    return null;
  }
}

export interface QueryNodeSectionProps {
  client: AnyClient;
  /** The query-classed block node (the write target). */
  nodeId: string;
  /** Render-cascade navigation (App routes the id). */
  onOpenNode?: ((nodeId: string) => void) | undefined;
}

export function QueryNodeSection({ client, nodeId, onOpenNode }: QueryNodeSectionProps) {
  // The token read is reactive: a sibling section holds its own subscription
  // (the row above may not re-render on another surface's edit).
  const [, setVersion] = useState(0);
  useEffect(() => client.subscribe(() => setVersion((v) => v + 1)), [client]);

  // Consume a `/query` slash request targeted at this block (see the module
  // queue above). Runs on every fresh mount — the normal case finds no entry.
  const [builderAutoOpen, setBuilderAutoOpen] = useState(false);
  useEffect(() => {
    if (!pendingBuilderOpens.has(nodeId)) return;
    pendingBuilderOpens.delete(nodeId);
    setBuilderAutoOpen(true);
    // Open the panel for real — the section owns the open state now (the
    // toolbar is controlled), so the auto-open request must land in state,
    // not just in the toolbar's remount key.
    setPanelOpen(true);
  }, [nodeId]);

  const [tab, setTab] = useState<string>(SECTION_DEFAULT_TAB);
  const [draft, setDraft] = useState<FilterQuery>(EMPTY_FILTER_QUERY);
  /**
   * The builder panel's open state — OWNED HERE (the toolbar is controlled):
   * opening starts an edit session on the selected tab's stored query,
   * closing discards any unapplied edits.
   */
  const [panelOpen, setPanelOpen] = useState(false);
  /**
   * Has the draft been seeded from the selected tab's stored query? Dirty
   * tracking is only meaningful once seeded — an unseeded EMPTY draft must
   * not read as "cleared the stored query".
   */
  const [seeded, setSeeded] = useState(false);
  /** View modes are transient surface state —
      the pivot's dimensions and measure are transient too (PivotGrid). */
  const [viewMode, setViewMode] = useState<ViewMode>("outline");

  // The node's main query surface: the empty section key.
  const { views } = useSectionViews(client, nodeId, "");
  const selectedView = views.find((view) => view.id === tab) ?? null;

  // The payload: the FIRST query token in the content stream, when present.
  const contentAst = client.getNode(nodeId)?.contentAst ?? [];
  let tokenIndex = -1;
  for (let i = 0; i < contentAst.length; i += 1) {
    const entry = contentAst[i] as { type?: unknown };
    if (typeof entry === "object" && entry !== null && entry.type === "query") {
      tokenIndex = i;
      break;
    }
  }
  const token = tokenIndex >= 0 ? contentAst[tokenIndex] : undefined;
  const tokenAst =
    typeof token === "object" && token !== null
      ? (token as { queryAst?: unknown }).queryAst
      : undefined;

  // The selected tab's query: the default tab rides the token's AST (the op
  // log); a custom tab rides its stored view row.
  const effectiveAst = selectedView !== null ? selectedView.queryAst : tokenAst;
  // The empty match-all never runs — the user has not said what they are
  // looking for.
  const unspecified = isUnspecifiedQueryAst(effectiveAst);
  // The builder's versioned subset: a stored AST riding a scope/sort/
  // aggregation the draft cannot carry is never overwritten from the block
  // builder — Apply withholds and the reasons render beside the toolbar.
  const builderSupport = analyzeBuilderSupport(
    effectiveAst ?? { version: 2, scope: { type: "entire_workspace" }, root: { type: "group", logic: "and", children: [] } },
  );

  // The parsed stored query the builder mirrors (the preservation law:
  // analyzeBuilderSupport already strict-parsed it — editable implies the
  // root group is the draft's exact grammar).
  const storedAst: QueryAst | null =
    builderSupport.editable && effectiveAst !== undefined ? safeParseAst(effectiveAst) : null;
  const appliedGroup: Group | null = storedAst !== null ? storedAst.root : null;

  // The draft composed for comparison: dirty = the pruned draft diverges
  // from the stored root. Half-typed rows prune out of both sides.
  const composedDraft = filterQueryToGroup(draft);
  const draftKey = JSON.stringify(composedDraft ?? null);
  const appliedKey = JSON.stringify(appliedGroup ?? null);
  const dirty = seeded && draftKey !== appliedKey;

  // The seeding law: the panel open on an editable stored query mirrors it
  // into the draft. First open, a tab switch, and a successful Apply all
  // reset `seeded` and re-mirror; an external AST change re-mirrors while
  // the draft is clean; the user's unapplied edits always win over a reseed.
  useEffect(() => {
    if (!panelOpen || !builderSupport.editable || seeded) return;
    setDraft((prev) => ({ ...prev, group: appliedGroup ?? EMPTY_FILTER_QUERY.group }));
    setSeeded(true);
  }, [panelOpen, appliedKey, builderSupport.editable, seeded, appliedGroup]);

  /**
   * The panel-open seam from the toolbar: opening starts an edit session
   * (the effect seeds the draft); closing ends it and discards unapplied
   * edits — the stored query is untouched either way.
   */
  const handlePanelOpenChange = (open: boolean): void => {
    setPanelOpen(open);
    if (!open) {
      setDraft(EMPTY_FILTER_QUERY);
      setSeeded(false);
    }
  };

  /** A tab switch starts a fresh edit session on the new tab's stored query. */
  const handleSelect = (next: string): void => {
    setTab(next);
    setDraft(EMPTY_FILTER_QUERY);
    setSeeded(false);
  };

  /** The Revert escape: restore the draft to the stored query, keep editing. */
  const revertDraft = (): void => {
    setDraft((prev) => ({ ...prev, group: appliedGroup ?? EMPTY_FILTER_QUERY.group }));
  };

  // The live preview: while the panel edits, the results answer for the
  // composed draft (Notion's filter register — every edit re-runs); closed,
  // they answer for the stored query. The previewing run rides the DRAFT
  // ALONE — an emptied draft runs nothing: passing the stored AST through
  // would make the disabled run record the stored key as handled and a later
  // revert would never re-run. An emptied draft previews the unspecified
  // state ("Set a query to see results.").
  const previewing = panelOpen && builderSupport.editable;
  const previewAst: QueryAst | null =
    previewing && composedDraft !== null
      ? { version: 2, scope: { type: "entire_workspace" }, root: composedDraft }
      : null;
  const runAst = previewing ? previewAst : effectiveAst;
  const runEnabled = previewing ? previewAst !== null : !unspecified;

  // The SELF anchor: the page hosting the query block — the containing page
  // of the block node, never the block itself (nothing usefully points at
  // the block).
  const selfNodeId = containingPageIdOf(client, nodeId);

  const run = useQueryRun(client, runAst, {
    enabled: runEnabled,
    ...(selfNodeId !== undefined ? { selfNodeId } : {}),
  });

  // The registry's availability gate on the FULL result set (the counts
  // ruling): gantt rides the switcher only while the results carry a valued
  // date property. A worn mode whose results change underneath renders its
  // honest empty state, like any view.
  const resultItems = useMemo(
    () =>
      run.result !== null && run.result.kind === "query"
        ? queryResultItems(client, run.result.rows, run.result.ids.length)
        : [],
    [client, run.result],
  );
  const viewModes = useAvailableViewModes(client, resultItems, QUERY_VIEW_MODES);
  const resultCount =
    run.result === null ? null : run.result.kind === "query" ? run.result.ids.length : run.result.rows.length;
  const exportable = run.result !== null && run.result.kind === "query" && run.result.ids.length > 0;

  /** "+" seeds the new tab from the bar's draft, else a copy of the default query. */
  const createAst = (): QueryAst => {
    const group = filterQueryToGroup(draft);
    return group === null
      ? (safeParseAst(tokenAst) ?? FACTORY_QUERY_AST)
      : { version: 2, scope: { type: "entire_workspace" }, root: group };
  };

  /** The per-tab builder commit: rewrite the SELECTED tab's query. */
  const applyToTab = async (ast: QueryAst): Promise<boolean> => {
    // The preservation law: an unsupported stored AST is never overwritten
    // from the block builder (the commit would drop the parts the draft
    // cannot carry). The toolbar withholds Apply in this state — this is the
    // backstop, not the UX.
    if (!builderSupport.editable) return false;
    if (selectedView !== null) {
      return updateSectionViewAst(client, nodeId, "", selectedView.id, ast);
    }
    if (tokenIndex >= 0) {
      await updateQueryTokenAst(client, nodeId, tokenIndex, ast);
    } else {
      // The class marks the block but no payload token exists yet — the
      // first Apply creates it.
      await appendQueryToken(client, nodeId, { queryAst: ast });
    }
    return true;
  };

  const handleExport = () => {
    if (run.result === null || run.result.kind !== "query" || run.result.ids.length === 0) return;
    downloadTextFile(
      queryExportFileName(run.result.ids),
      buildQueryExportMarkdown(client, run.result.ids),
    );
  };



  return (
    <div className="nt-query-node" onClick={(event) => event.stopPropagation()}>
      <NodeCollectionTopBar
        tabs={
          <NodeCollectionTabs
            client={client}
            nodeId={nodeId}
            sectionKey=""
            selected={selectedView !== null ? tab : SECTION_DEFAULT_TAB}
            onSelect={handleSelect}
            createAst={createAst}
            activeCount={resultCount}
          />
        }
        toolbar={
          /* The cluster rides the owner's register — the filter toolbar
             (search first), then the results' view-mode switcher (pivot is a
             registry mode like any other; its secondary tier rides the "…"
             overflow), then the "⋮ More actions" overflow of the secondary
             action tier (the export). The toolbar's key remounts it once
             when the /query slash queue is consumed — the panel's
             initial-open prop only reads at mount. */
          <>
            <NodeCollectionToolbar
              key={builderAutoOpen ? "builder-open" : "builder-closed"}
              client={client}
              layout="inline"
              value={draft}
              onChange={setDraft}
              matchCount={null}
              totalCount={null}
              panelOpen={panelOpen}
              onPanelOpenChange={handlePanelOpenChange}
              defaultPanelOpen={builderAutoOpen}
              {...(selfNodeId !== undefined ? { selfNodeId } : {})}
              {...(builderSupport.editable
                ? {
                    applyTarget: {
                      tabLabel: selectedView?.name ?? "Default",
                      onApply: applyToTab,
                      dirty,
                      onRevert: revertDraft,
                    },
                  }
                : {})}
            />
            {!builderSupport.editable && (
              <p className="nt-query-node__builder-note" role="status">
                The visual builder can’t edit this query without losing conditions:{" "}
                {builderSupport.reasons.join("; ")}. The stored query is untouched — edit it
                through the raw register instead.
              </p>
            )}
            <ViewSwitcher
              modes={viewModes}
              value={viewMode}
              onChange={(mode) => setViewMode(mode as ViewMode)}
            />
            <MoreActions
              items={[
                {
                  id: "export",
                  icon: "mdi mdi-download",
                  label: "Export results",
                  disabled: !exportable,
                  onSelect: handleExport,
                },
              ]}
            />
          </>
        }
      />
      <QueryResultsBody
        client={client}
        ast={runAst}
        run={run}
        unspecified={previewing ? previewAst === null : unspecified}
        viewMode={viewMode}
        onOpenNode={(id) => onOpenNode?.(id)}
      />
    </div>
  );
}
