/**
 * AppBody — the shell's body region: the ONE workspace drag session host
 * stack (NodeLinkMenuHost → NodeHoverPreviewHost → WorkspaceDndHost →
 * FloatingEditorHost) wrapping the Sidebar, the PageCard content routing
 * (node view / search / settings / hubs), and the right rail's peeked-page
 * cards. Pure composition: every behavior arrives via props from App.
 */

import { useState, type Dispatch, type RefObject, type SetStateAction } from "react";

import { parseDateNodeId } from "@notees/domain";

import type { ClientNode, SyncStatusSnapshot } from "@/core/workspace-client/index.js";
import type { AccountUser } from "@/core/auth-api.js";
import type { AnyClient } from "./clients.js";
import type { ShareTarget } from "../../features/node-menu/NodeMenuButton.js";
import type { NavKey } from "./Sidebar.js";
import { pathForNav } from "./routing.js";
import type { CalendarRoute, CalendarZoom } from "./routing.js";
import { Sidebar } from "./Sidebar.js";
import { runDrawerNavigation } from "./keymap.js";
import { NodeLinkMenuHost } from "../../features/node-menu/NodeLinkContextMenu.js";
import { FloatingEditorHost } from "../../features/block-editor/FloatingEditor.js";
import { NodeHoverPreviewHost } from "../../features/node-menu/NodeHoverPreview.js";
import { WorkspaceDndHost } from "../useWorkspaceDnd.js";
import { PageCard } from "../../features/page-sections/PageCard.js";
import { NodeView } from "../NodeView.js";
import { SearchPage } from "../SearchPage.js";
import { QueryBuilderPage } from "../QueryBuilderPage.js";
import { ConsolePage } from "../../features/console/ConsolePage.js";
import { SettingsPage, type SettingsSection } from "../../features/settings/SettingsPage.js";
import { JournalsView } from "../../features/calendar/JournalsView.js";
import { CalendarView } from "../../features/calendar/CalendarView.js";
import { SourcesHub } from "../../features/sources/SourcesHub.js";
import { DEFAULT_SOURCES_QUERY, type SourcesQueryState } from "../../features/sources/sourcesQuery.js";
import { GraphView } from "../../features/collection/graph/GraphView.js";
import { TrashHub } from "../../features/trash/TrashHub.js";
import { ArchivedHub } from "../../features/archived/ArchivedHub.js";
import { SharesHub } from "../../features/sharing/SharesHub.js";
import { NodeCard } from "../../features/collection/NodeCard.js";
import { NodeSelector } from "../../features/pickers/NodeSelector.js";
import { todayIsoLocal } from "../../features/calendar/calendarViewUtils.js";
import { Button } from "../../components/ui/kit/Button.js";
import { HubView } from "./HubView.js";
import { DayStepper } from "../../features/calendar/DayPageHeader.js";
import { RecorderButton } from "../../features/record/RecorderButton.js";
import { RecordingSaveHost } from "../../features/record/RecordingSaveHost.js";
import { ReviewSession } from "../../features/cards/ReviewSession.js";

export interface AppBodyProps {
  client: AnyClient;
  clientRef: RefObject<AnyClient | null>;
  user: AccountUser | null;
  offline: boolean;
  sessionSignedIn: boolean;
  syncStatus: SyncStatusSnapshot;
  /** Live pull progress for the sidebar's sync bar (null = no measurable pull in flight). */
  syncProgress: { applied: number; total: number } | null;
  setSyncDetailsOpen: Dispatch<SetStateAction<boolean>>;
  setAdminSettingsOpen: Dispatch<SetStateAction<boolean>>;
  selectedPageId: string | null;
  activeNav: NavKey;
  sidebarOpen: boolean;
  setSidebarOpen: Dispatch<SetStateAction<boolean>>;
  setActiveNav: Dispatch<SetStateAction<NavKey>>;
  setSettingsSection: Dispatch<SetStateAction<SettingsSection | null>>;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  setSelectedPageId: Dispatch<SetStateAction<string | null>>;
  pushNav: (url: string, state: Record<string, unknown>) => void;
  openPage: (nodeId: string) => void;
  openPageAt: (nodeId: string) => void;
  openInSidebar: (nodeId: string) => void;
  openSettingsSection: (section: SettingsSection) => void;
  handleNodeDeleted: (node: ClientNode) => void;
  handleSignOut: () => Promise<void>;
  handleForgetServer: () => void;
  handleConnectServer: (url: string) => void;
  searchOpen: boolean;
  /** The search surface's answered query replaces the current /search?q= slot. */
  onSearchQueryChange: (query: string) => void;
  /** The routed query-builder surface flag (law 9 — /query-builder owns its URL). */
  queryBuilderOpen: boolean;
  setQueryBuilderOpen: Dispatch<SetStateAction<boolean>>;
  /** The routed scripting-console surface flag (law 9 — /console owns its URL). */
  consoleOpen: boolean;
  settingsSection: SettingsSection | null;
  serverUrl: string;
  token: string;
  shareTarget: ShareTarget | undefined;
  sectionsLayout: boolean;
  setPresentingId: Dispatch<SetStateAction<string | null>>;
  rightPanelOpen: boolean;
  setRightPanelOpen: Dispatch<SetStateAction<boolean>>;
  /** Focus mode hides every side panel. */
  focusMode: boolean;
  sidebarCards: string[];
  closeSidebarCard: (nodeId: string) => void;
  closeOtherSidebarCards: (nodeId: string) => void;
  closeAllSidebarCards: () => void;
  collapsedCards: ReadonlySet<string>;
  toggleSidebarCardCollapsed: (nodeId: string) => void;
  collapseOtherSidebarCards: (nodeId: string) => void;
  collapseAllSidebarCards: () => void;
  expandAllSidebarCards: () => void;
  /** The calendar surface's parsed route (null off the surface). */
  calendarRoute: CalendarRoute | null;
  /** The calendar's URL seam: zoom changes push, day changes replace. */
  onCalendarRouteChange: (route: { zoom: CalendarZoom; iso: string }, mode: "push" | "replace") => void;
  /** The calendar's tab-title contribution while mounted (law 9). */
  onCalendarTitle: (title: string | null) => void;
  /** Leaving the surface for another hub: the bare path becomes the default. */
  resetCalendarRoute: () => void;
  /** The cards-review subroute flag (law 9 — /cards/review owns its surface). */
  cardsReview: boolean;
  /** The review surface's exit: a real pushNav back to /cards (the hub). */
  onExitCardsReview: () => void;
  /** Leaving the review surface for another hub (the sidebar's hub switch). */
  resetCardsReview: () => void;
  /** The Sources hub's parsed query state (law 9 — /sources owns its URL). */
  sourcesQuery: SourcesQueryState;
  /** The Sources hub's URL seam: type picks push, q/sort changes replace. */
  onSourcesQueryChange: (next: SourcesQueryState, mode: "push" | "replace") => void;
}

export function AppBody(props: AppBodyProps) {
  const {
    client,
    clientRef,
    user,
    offline,
    sessionSignedIn,
    syncStatus,
    syncProgress,
    setSyncDetailsOpen,
    setAdminSettingsOpen,
    selectedPageId,
    activeNav,
    setActiveNav,
    setSettingsSection,
    setSearchOpen,
    setSelectedPageId,
    pushNav,
    openPage,
    openPageAt,
    openInSidebar,
    openSettingsSection,
    handleNodeDeleted,
    handleSignOut,
    handleForgetServer,
    handleConnectServer,
    searchOpen,
    onSearchQueryChange,
    queryBuilderOpen,
    consoleOpen,
    setQueryBuilderOpen,
    settingsSection,
    serverUrl,
    token,
    shareTarget,
    sectionsLayout,
    setPresentingId,
    rightPanelOpen,
    setRightPanelOpen,
    focusMode,
    sidebarCards,
    closeSidebarCard,
    closeOtherSidebarCards,
    closeAllSidebarCards,
    collapsedCards,
    toggleSidebarCardCollapsed,
    collapseOtherSidebarCards,
    collapseAllSidebarCards,
    expandAllSidebarCards,
    calendarRoute,
    onCalendarRouteChange,
    onCalendarTitle,
    resetCalendarRoute,
    cardsReview,
    onExitCardsReview,
    resetCardsReview,
    sourcesQuery,
    onSourcesQueryChange,
  } = props;
  /** The rail top bar's add-picker anchor (viewport coords); null = closed. */
  const [addPicker, setAddPicker] = useState<{ top: number; left: number } | null>(null);
  const { sidebarOpen, setSidebarOpen } = props;
  return (
    <>
    <RecordingSaveHost client={client} />
    <div className="nt-body">
      <NodeLinkMenuHost
        client={client}
        openNode={openPage}
        openInSidebar={openInSidebar}
      >
      <NodeHoverPreviewHost client={client} openNode={openPage}>
      {/* The ONE workspace drag session: the host wraps the FloatingEditorHost
          (which wraps the regions), so the main content card, the right
          rail's workspace cards, and the floating editor windows (portals
          keep the React context) all join the same drag — useWorkspaceDnd.ts.
          The rail's cards have no drag kind of their own: the header is a
          BLOCK drop target only. */}
      <WorkspaceDndHost>
      <FloatingEditorHost client={client} openNode={openPage} openInSidebar={openInSidebar}>
      {sidebarOpen && <div className="nt-sidebar-scrim" aria-hidden="true" />}
      <Sidebar
        client={client}
        user={user}
        offline={offline}
        showSettings={sessionSignedIn && user !== null && !offline}
        onOpenSettings={() => openSettingsSection("appearance")}
        syncStatus={syncStatus}
        syncProgress={syncProgress}
        onOpenSyncDetails={() => setSyncDetailsOpen(true)}
        onOpenAdminSettings={
          sessionSignedIn && user !== null && !offline && user.isAdmin
            ? () => setAdminSettingsOpen(true)
            : undefined
        }
        selectedPageId={selectedPageId}
        activeNav={settingsSection !== null ? null : activeNav}
        onSelectNav={(key) =>
          runDrawerNavigation({
            isSidebarOpen: () => sidebarOpen,
            closeSidebar: () => setSidebarOpen(false),
            run: () => {
              // Today is a page, not a hub: ensure the chain and open the day page,
              // gated on the journal feature toggle like the sidebar entry itself.
              if (key === "today") {
                const live = clientRef.current;
                if (live !== null && live.isFeatureEnabled("journal")) {
                  void live.ensureDateChain(todayIsoLocal()).then(({ day }) => openPage(day));
                }
                return;
              }
              setSettingsSection(null);
              setSearchOpen(false);
              setQueryBuilderOpen(false);
              setActiveNav(key);
              setSelectedPageId(null);
              resetCalendarRoute();
              resetCardsReview();
              // Law 9 state/URL parity: the bare hub path carries no stale query state.
              onSourcesQueryChange(DEFAULT_SOURCES_QUERY, "replace");
              pushNav(pathForNav(key), { node: null, nav: key });
            },
          })
        }
        onOpenPage={(nodeId) =>
          runDrawerNavigation({
            isSidebarOpen: () => sidebarOpen,
            closeSidebar: () => setSidebarOpen(false),
            run: () => openPage(nodeId),
          })
        }
        onSignOut={() => void handleSignOut()}
        onOpenInSidebar={openInSidebar}
      />
      <PageCard
        accent={
          selectedPageId !== null
            ? (() => {
                const current = client.getNode(selectedPageId);
                return current === undefined ? null : client.effectiveNodeColor(current);
              })()
            : null
        }
      >
        {selectedPageId !== null ? (() => {
          // Day pages ride ONE bar: the DayStepper (‹ bordered Today ›) is INJECTED into
          // NodeView's own SurfaceTopBar (topBarActionsExtra) instead of a
          // second bar stacked above the page; the target day page is
          // materialized on demand (the ensureDateChain pattern). The
          // .day-page-surface wrapper stays for the full-bleed flex fill
          // only — it carries no chrome of its own.
          const parsedDay =
            selectedPageId === null
              ? null
              : (() => {
                  const parsed = parseDateNodeId(selectedPageId);
                  return parsed !== null && parsed.precision === "day"
                    ? `${parsed.year}-${String(parsed.month).padStart(2, "0")}-${String(parsed.day).padStart(2, "0")}`
                    : null;
                })();
          const pageView = (
            <NodeView
              client={client}
              nodeId={selectedPageId}
              onOpenNode={openPage}
              onOpenNodeRaw={openPageAt}
              onOpenInSidebar={openInSidebar}
              onDeleted={handleNodeDeleted}
              onPresent={(id) => setPresentingId(id)}
              cornerMenu
              shareTarget={shareTarget}
              sectionsLayout={sectionsLayout}
              topBarActionsExtra={
                <>
                  {parsedDay !== null ? (
                    <DayStepper
                      iso={parsedDay}
                      onNavigateDay={(iso) => {
                        void client
                          .ensureDateChain(iso)
                          .then(({ day }) => openPage(day))
                          .catch(() => {});
                      }}
                    />
                  ) : undefined}
                  <RecorderButton nodeId={selectedPageId} />
                </>
              }
            />
          );
          // The day page rides the .day-page-surface full-bleed wrapper (the
          // flex fill beneath the card's 13xl cap); its stepper is IN the
          // NodeView's own bar (topBarActionsExtra above) — the wrapper
          // carries no chrome of its own (one bar per surface).
          return parsedDay !== null ? (
            <div className="day-page-surface">{pageView}</div>
          ) : (
            pageView
          );
        })() : searchOpen ? (
          <SearchPage
            client={client}
            onOpenNode={openPage}
            initialQuery={new URLSearchParams(window.location.search).get("q") ?? ""}
            onQueryChange={onSearchQueryChange}
          />
        ) : queryBuilderOpen ? (
          /* The routed query builder (law 9 — /query-builder owns its URL
             AND its tab title): the standalone workbench hosting the
             full-grammar block builder. A deep link's seed query rides the
             ?q= (DSL) / ?ast= (JSON) params, read by the page on mount. */
          <QueryBuilderPage
            client={client}
            onOpenNode={openPage}
            initialDsl={new URLSearchParams(window.location.search).get("q") ?? undefined}
            initialAst={new URLSearchParams(window.location.search).get("ast") ?? undefined}
          />
        ) : consoleOpen ? (
          /* The routed scripting console (law 9 — /console owns its URL AND
             its tab title): the query language as the read idiom, the batch
             verbs as dry-run-first writes. */
          <ConsolePage client={client} onOpenNode={openPage} />
        ) : settingsSection !== null && user !== null ? (
          <SettingsPage
            section={settingsSection}
            onNavigate={openSettingsSection}
            serverUrl={serverUrl}
            token={token}
            user={user}
            client={client}
            isOffline={offline}
            onSignOut={() => void handleSignOut()}
            onForgetServer={() => handleForgetServer()}
            onConnectServer={(url) => handleConnectServer(url)}
          />
        ) : activeNav === "journal" ? (
          <JournalsView client={client} onOpenPage={openPage} />
        ) : activeNav === "calendar" ? (
          <CalendarView
            client={client}
            onOpenPage={openPage}
            onOpenInSidebar={openInSidebar}
            route={calendarRoute}
            onRouteChange={onCalendarRouteChange}
            onTitle={onCalendarTitle}
          />
        ) : activeNav === "graph" ? (
          /* The graph hub renders edge-to-edge in the main content card —
             the canvas is the card's sole content (the whiteboard-surface
             treatment; the card frame itself stays). */
          <div className="nt-graph-surface">
            <GraphView client={client} onNodeClick={openPage} />
          </div>
        ) : activeNav === "sources" ? (
          /* The Sources hub (the source-library surface): the Zotero-parity
             library manager — type facets · items table · type-aware detail.
             Owns /sources + the tab title through the nav register; the
             shell composes the shared MainContentFrame. The query state is
             App-owned (law 9) — the panes' filter gestures push the URL
             through onSourcesQueryChange. */
          <SourcesHub
            client={client}
            query={sourcesQuery}
            onQueryChange={onSourcesQueryChange}
            onOpenNode={openPage}
          />
        ) : activeNav === "cards" ? (
          /* The Cards hub (memorization cards): the card-family collection
             with the due/fresh/later buckets, the transient query-builder
             subset, and the Review actions that hand a session off to
             /cards/review. Owns /cards + the tab title through the nav
             register (law 9). The review session rides ON TOP as a modal
             (the owner ruling: it floats over the hub, it does not replace
             it) — /cards/review + the "Review - Notees" title still owned
             through the subroute flag (law 9), the exit a real pushNav back
             to /cards so the in-app back stack keeps the hub. */
          <>
            <HubView client={client} nav="cards" onOpenNode={openPage} onOpenInSidebar={openInSidebar} />
            {cardsReview && <ReviewSession client={client} onExit={onExitCardsReview} />}
          </>
        ) : activeNav === "trash" ? (
          /* The Trash hub: browse / restore / permanently delete trashed
             subtrees (the data path always existed — this is the v1
             sidebar surface restored for the web). Reached from the
             account popup since. */
          <TrashHub client={client} onOpenNode={openPage} />
        ) : activeNav === "archived" ? (
          /* The Archived hub (the classes-gallery
             batch): the archival side of the liveness bit — archived nodes
             (no trash row) with unarchive / delete actions. Reached from
             the account popup, beside Trash. Owns /archived + the tab
             title through the nav register. */
          <ArchivedHub client={client} onOpenNode={openPage} />
        ) : activeNav === "shares" ? (
          /* The Shares hub: the v1 SharesUnifiedView's
             Shared-Out tab over the v2 public-link share register —
             reached from the account popup. */
          <SharesHub
            client={client}
            serverUrl={serverUrl}
            credential={token}
            onOpenNode={openPage}
          />
        ) : (
          <HubView client={client} nav={activeNav} onOpenNode={openPage} onOpenInSidebar={openInSidebar} />
        )}
      </PageCard>
      {rightPanelOpen && !focusMode && (
        /* Focus mode hides every side panel. */
        <aside className="nt-right-card" aria-label="Right sidebar">
          {/* The cards-only rail: the node-relevant widgets
              (graph/TOC/Activity/Comments) relocated into the page chrome's
              context column; this rail hosts workspace cards exclusively —
              NodeCard, the generic frame around NodeView, most recent first.
              The top bar is the rail's only standing chrome: add a node
              (the empty rail's door into the picker) + clear all. */}
          <div className="nt-right-card__topbar">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              icon="mdi mdi-plus"
              aria-label="Add node to sidebar"
              title="Add node to sidebar"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setAddPicker({ top: rect.bottom, left: rect.left });
              }}
            />
            {sidebarCards.length > 0 && (
              <Button type="button" variant="ghost" size="sm" onClick={closeAllSidebarCards}>
                Clear all
              </Button>
            )}
          </div>
          {addPicker !== null && (
            <NodeSelector
              client={client}
              anchorRect={addPicker}
              searchMode="pages"
              searchPlaceholder="Search pages…"
              onClose={() => setAddPicker(null)}
              onAdd={(node) => {
                setAddPicker(null);
                openInSidebar(node.id);
              }}
            />
          )}
          {sidebarCards.map((cardId) => (
            <NodeCard
              key={cardId}
              client={client}
              nodeId={cardId}
              onOpenNode={openPage}
              onOpenNodeRaw={openPageAt}
              onOpenInSidebar={openInSidebar}
              onClose={() => closeSidebarCard(cardId)}
              collapsed={collapsedCards.has(cardId)}
              onToggleCollapsed={() => toggleSidebarCardCollapsed(cardId)}
              stackActions={{
                closeOthers: () => closeOtherSidebarCards(cardId),
                closeAll: closeAllSidebarCards,
                collapseOthers: () => collapseOtherSidebarCards(cardId),
                collapseAll: collapseAllSidebarCards,
                expandAll: expandAllSidebarCards,
              }}
            />
          ))}
        </aside>
      )}
      </FloatingEditorHost>
      </WorkspaceDndHost>
      </NodeHoverPreviewHost>
      </NodeLinkMenuHost>
    </div>
    </>
  );
}
