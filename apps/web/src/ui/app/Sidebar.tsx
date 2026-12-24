/**
 * Sidebar — the 260px workspace navigator on the background canvas. The
 * SHELL: the nav register (NAV_ENTRIES — labels, icons, `/`-paths for every
 * hub; the tab title and the URL table read it) + the user profile / account
 * popup at the foot.
 *
 * Information architecture: the workspace switcher +
 * New + search icons live in the top bar; NAVIGATION rows switch the main
 * view (Today / Journal / Inbox / Pages / Whiteboards / Tasks hubs — never
 * an inline page dump); FAVORITES and RECENTS are cross-device UI state —
 * the server per-user prefs store is the authority, device-local cache
 * offline (see nodePrefs.ts); the two lists render through
 * features/sidebar/FavoritesRecents.tsx, composed below (extracted
 *). Trash, Shares, and Archived LEFT the nav list: they
 * open from the account popup now (the v1 account-menu shape) — their
 * NAV_ENTRIES rows survive with `menuOnly` (labels, paths, tab titles).
 * The Queries hub was REMOVED entirely: the query system
 * class's page is the workspace's query registry, so a separate hub was a
 * second home for the same list.
 *
 * The bottom row is the user profile: avatar + name + email (the identity
 * line, owner restore) with a sync-state badge on the avatar's
 * corner (the sync dot relocated off the top bar). While a measurable sync
 * cycle runs (a paged pull, or a push draining the backlog), a labelled
 * determinate progress bar rides directly below the profile row — "N
 * pending" is never the only feedback. Click opens the account
 * popup — user header, sync details entry, Shares / Trash, Settings,
 * admin-only workspace settings, Sign out. A settings gear rides beside
 * the profile for one-click access (the shortcut-only
 * door was rejected — the button is the quick path, the popup entry and
 * the Ctrl/Cmd+, chord are the alternates).
 */

import { useRef, useState } from "react";

import type { AccountUser } from "@/core/auth-api.js";
import type { SyncStatusSnapshot } from "@/core/workspace-client/index.js";

import { MdiIcon as Icon } from '../../lib/MdiIcon.js';

import { FavoritesRecents, sidebarSection } from "../../features/sidebar/FavoritesRecents.js";
import type { AnyClient } from "../../features/sidebar/FavoritesRecents.js";
import { Button } from "../../components/ui/kit/Button.js";
import { Progress } from "../../components/ui/kit/Progress.js";
import { Separator } from "../../components/ui/kit/Separator.js";
import { Spinner } from "../../components/ui/kit/Spinner.js";
import { useDeviceSetting } from "../../features/settings/deviceSettings.js";
import { usePopupDismissal } from "../../components/ui/kit/usePopupDismissal.js";
import "./Sidebar.css";

export type { AnyClient };

export type NavKey = "today" | "journal" | "calendar" | "inbox" | "pages" | "classes" | "whiteboards" | "tasks" | "cards" | "sources" | "contacts" | "assets" | "graph" | "trash" | "archived" | "shares";

/**
 * The nav register: labels, icons, and `/`-paths for every hub — the tab
 * title and the URL table read it. `menuOnly` marks hubs that don't render
 * a sidebar row: they open from the account popup (Trash, Archived, Shares
 * / the classes-gallery batch), but they keep
 * their entry so the routing/title machinery names them.
 */
export const NAV_ENTRIES: Array<{ key: NavKey; label: string; icon: string; menuOnly?: boolean }> = [
  { key: "today", label: "Today", icon: "mdi-calendar-today-outline" },
  { key: "journal", label: "Journal", icon: "mdi-calendar-clock" },
  { key: "calendar", label: "Calendar", icon: "mdi-calendar-today" },
  { key: "inbox", label: "Inbox", icon: "mdi-tray-arrow-down" },
  { key: "pages", label: "Pages", icon: "mdi-book-open-page-variant" },
  { key: "classes", label: "Classes", icon: "mdi-shape-outline" },
  { key: "whiteboards", label: "Whiteboards", icon: "mdi-presentation" },
  { key: "tasks", label: "Tasks", icon: "mdi-format-list-checks" },
  { key: "cards", label: "Cards", icon: "mdi-cards-playing-outline" },
  { key: "sources", label: "Sources", icon: "mdi-bookshelf" },
  { key: "contacts", label: "Contacts", icon: "mdi-account-multiple-outline" },
  { key: "assets", label: "Assets", icon: "mdi-folder-multiple-image" },
  { key: "graph", label: "Graph", icon: "mdi-graph-outline" },
  { key: "trash", label: "Trash", icon: "mdi-delete-outline", menuOnly: true },
  { key: "archived", label: "Archived", icon: "mdi-archive-outline", menuOnly: true },
  { key: "shares", label: "Shares", icon: "mdi-share-variant", menuOnly: true },
];

export function Sidebar({
  client,
  user,
  offline,
  showSettings,
  onOpenSettings,
  selectedPageId,
  activeNav,
  onSelectNav,
  onOpenPage,
  onSignOut,
  onOpenInSidebar,
  /** The live sync snapshot — drives the profile-circle badge. */
  syncStatus,
  /** Live pull progress ({applied, total} per catch-up page) — drives the sync bar under the profile. */
  syncProgress,
  /** Opens the sync details modal (the popup's Sync entry); undefined hides it. */
  onOpenSyncDetails,
  /** Opens the workspace admin settings (admin users only); undefined hides the entry. */
  onOpenAdminSettings,
}: {
  client: AnyClient;
  user: AccountUser | null;
  offline: boolean;
  showSettings: boolean;
  onOpenSettings: () => void;
  selectedPageId: string | null;
  /** The highlighted hub — null highlights none (the settings page owns the
   * main view: leaving the last hub highlighted reads as a wayfinding lie). */
  activeNav: NavKey | null;
  onSelectNav: (key: NavKey) => void;
  onOpenPage: (nodeId: string) => void;
  onSignOut: () => void;
  /** Peek the node as a right-sidebar card (the row context menu). */
  onOpenInSidebar?: ((nodeId: string) => void) | undefined;
  syncStatus?: SyncStatusSnapshot | undefined;
  syncProgress?: { applied: number; total: number } | null | undefined;
  onOpenSyncDetails?: (() => void) | undefined;
  onOpenAdminSettings?: (() => void) | undefined;
}) {
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [accountMenu, setAccountMenu] = useState(false);

  /** The account popup + its trigger — the shared dismissal layer anchors. */
  const profileButtonRef = useRef<HTMLButtonElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  usePopupDismissal({
    popupRef: accountMenuRef,
    anchorRefs: [profileButtonRef],
    isOpen: accountMenu,
    onClose: () => setAccountMenu(false),
  });

  const fullName =
    user !== null ? [user.name, user.surnames].filter((part) => part !== null && part !== "").join(" ").trim() : "";
  const displayLine =
    fullName !== ""
      ? fullName
      : (user?.displayName ?? "") !== ""
        ? user!.displayName
        : (user?.email.split("@")[0] ?? "Offline");
  const initials =
    fullName !== ""
      ? fullName
          .split(/\s+/)
          .slice(0, 2)
          .map((part) => part[0]!.toUpperCase())
          .join("")
      : null;
  /**
   * The sync badge state (the top bar's old SyncDot logic, relocated):
   * error > syncing > backlog (pending + failed ops) > idle. Undefined
   * snapshot (boot screens never reach here, tests) renders no badge.
   */
  const syncBacklog = syncStatus === undefined ? 0 : syncStatus.pending + syncStatus.failed;
  const syncState =
    syncStatus === undefined
      ? null
      : syncStatus.status === "error"
        ? "error"
        : syncStatus.status === "syncing" ||
            syncStatus.projectionHealth === "behind" ||
            syncStatus.projectionHealth === "restoring"
          ? "syncing"
          : syncBacklog > 0
            ? "backlog"
            : "idle";
  // Client snapshot upload in flight: a full-image compact+seal+upload can
  // block the worker for seconds on a large sealed workspace — the bar is
  // what turns "the app froze" into "it is uploading 161 MiB, 60% done".
  const snapshotUpload = syncStatus?.snapshotUpload ?? null;
  const formatMiB = (bytes: number): string =>
    bytes >= 1048576 ? `${(bytes / 1048576).toFixed(0)} MiB` : `${Math.round(bytes / 1024)} KiB`;
  const snapshotUploadLabel =
    snapshotUpload === null
      ? ""
      : snapshotUpload.phase === "sealing"
        ? `Preparing snapshot (${formatMiB(snapshotUpload.totalBytes)})…`
        : `Uploading snapshot (${formatMiB(snapshotUpload.sentBytes)} / ${formatMiB(snapshotUpload.totalBytes)})`;
  const syncStateLabel =
    snapshotUpload !== null
      ? "uploading snapshot"
      : syncStatus?.projectionHealth === "quarantined"
        ? "remote conflicts"
        : syncStatus?.projectionHealth === "restoring" && syncState === "idle"
          ? "restoring"
          : syncStatus?.projectionHealth === "behind" && syncState === "idle"
            ? "catching up"
            : syncState === "backlog"
        ? `${syncBacklog} waiting`
        : syncState === "idle"
          ? "up to date"
          : (syncState ?? "");
  /**
   * The sync progress bar under the profile row. Determinate only (the
   * Progress primitive has no indeterminate mode — the avatar spinner covers
   * unmeasurable cycles): a pull in flight reports honest applied/total per
   * catch-up page; a pushing cycle drains the outbox backlog, whose only
   * measure is the count itself, so the bar's denominator is the high-water
   * mark seen while it drains (reset at zero).
   */
  const pushHighWaterRef = useRef(0);
  if (syncBacklog > pushHighWaterRef.current) pushHighWaterRef.current = syncBacklog;
  if (syncBacklog === 0) pushHighWaterRef.current = 0;
  const pullProgress =
    syncState === "syncing" && syncProgress !== null && syncProgress !== undefined && syncProgress.total > 0
      ? syncProgress
      : null;
  const syncBar =
    pullProgress !== null
      ? {
          value: pullProgress.applied,
          max: pullProgress.total,
          label: `Syncing · ${pullProgress.applied} of ${pullProgress.total} ops`,
        }
      : syncState === "syncing" && syncBacklog > 0 && pushHighWaterRef.current > 0
        ? {
            value: pushHighWaterRef.current - syncBacklog,
            max: pushHighWaterRef.current,
            label: `Pushing · ${pushHighWaterRef.current - syncBacklog} of ${pushHighWaterRef.current} ops`,
          }
        : null;
  // Workspace-settings sidebar visibility toggles (device-local).
  const [showJournals] = useDeviceSetting("sidebarShowJournals", true);
  const [showInbox] = useDeviceSetting("sidebarShowInbox", true);
  const [showCalendar] = useDeviceSetting("sidebarShowCalendar", true);

  const toggleSection = (title: string): void => {
    setCollapsedSections((previous) => ({ ...previous, [title]: previous[title] !== true }));
  };

  // The visible nav hubs (the section header's count badge names them).
  const navEntries = NAV_ENTRIES.filter(
    (entry) =>
      !entry.menuOnly &&
      (entry.key !== "journal" || showJournals) &&
      (entry.key !== "inbox" || showInbox) &&
      (entry.key !== "calendar" || showCalendar) &&
      // The Tasks hub is task-family chrome — hidden while
      // the family is off (live read; absent row = enabled).
      (entry.key !== "tasks" || client.isFeatureEnabled("tasks")) &&
      // The Contacts hub is person-family chrome — hidden while the persons
      // feature is off (the same live read).
      (entry.key !== "contacts" || client.isFeatureEnabled("persons")) &&
      // The journal surfaces ride the journal toggle: the journal view AND Today-page management
      // hide while it is off — the date classes stay always-on.
      (entry.key !== "journal" && entry.key !== "today" || client.isFeatureEnabled("journal")),
  );

  return (
    <aside className="nt-sidebar">
      {/* No top row: the workspace selector and the
          New/Search buttons live in the top bar — the sidebar starts with
          the Navigation section. */}
      <nav className="nt-sidebar-nav">
        {sidebarSection(
          "Navigation",
          navEntries.map((entry) => (
            <li key={entry.key} className="nt-side-row">
              <button
                type="button"
                className={
                  activeNav === entry.key && selectedPageId === null
                    ? "nt-side-item nt-side-item-active"
                    : "nt-side-item"
                }
                onClick={() => onSelectNav(entry.key)}
              >
                <Icon path={entry.icon} size={1} className="nt-side-item-icon" />
                <span className="nt-side-item-label">{entry.label}</span>
              </button>
            </li>
          )),
          // The section icon rides the header like Favorites' star and
          // Recents' clock (the shared sidebarSection shell); the count
          // names the visible hubs.
          { icon: "mdi-compass-outline", count: navEntries.length },
          collapsedSections,
          toggleSection,
        )}
        <FavoritesRecents
          client={client}
          selectedPageId={selectedPageId}
          onOpenPage={onOpenPage}
          onOpenInSidebar={onOpenInSidebar}
          collapsedSections={collapsedSections}
          onToggleCollapse={toggleSection}
        />
      </nav>
      {snapshotUpload !== null && (
        <div className="nt-sidebar-upload" role="status">
          <Progress
            value={snapshotUpload.sentBytes}
            max={snapshotUpload.totalBytes}
            label={snapshotUploadLabel}
          />
        </div>
      )}
      <div className="nt-sidebar-bottom">
        <button
          type="button"
          ref={profileButtonRef}
          className="nt-profile"
          title={user?.email ?? "Account"}
          aria-label="Account"
          onClick={() => setAccountMenu((open) => !open)}
        >
          <span className="nt-profile-avatar" aria-hidden="true">
            {user?.avatarUrl ? (
              <img src={user.avatarUrl} alt="" />
            ) : initials !== null ? (
              initials
            ) : (
              <Icon path="mdi-account-outline" size={1} />
            )}
            {syncState !== null && (
              <span
                className={`nt-profile-sync nt-profile-sync--${syncState}`}
                title={`Sync: ${syncStateLabel}`}
                aria-hidden="true"
              >
                {syncState === "syncing" && <Spinner size="sm" />}
              </span>
            )}
          </span>
          <span className="nt-profile-text">
            <span className="nt-profile-name">{displayLine}</span>
            <span className="nt-profile-email">{user?.email ?? "Offline workspace"}</span>
          </span>
          {syncState !== null && <span className="sr-only">{`Sync: ${syncStateLabel}`}</span>}
        </button>
        {showSettings && (
          /* The quick-access gear (restored after one
             popup-only day: the owner doesn't want a shortcut as the
             settings door). Same target as the popup's Settings entry. */
          <Button
            type="button"
            variant="ghost"
            size="sm"
            icon="mdi mdi-cog-outline"
            title="Settings"
            aria-label="Settings"
            onClick={onOpenSettings}
          />
        )}
        {accountMenu && (
          <div
            className="nt-account-menu"
            role="menu"
            ref={accountMenuRef}
            // Escape owned by the popup's own interior (the shared layer
            // skips keydowns that originate inside the popup): close here.
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              setAccountMenu(false);
            }}
          >
            <div className="nt-account-header">
              <span className="nt-profile-avatar" aria-hidden="true">
                {user?.avatarUrl ? (
                  <img src={user.avatarUrl} alt="" />
                ) : initials !== null ? (
                  initials
                ) : (
                  <Icon path="mdi-account-outline" size={1} />
                )}
              </span>
              <span className="nt-account-identity">
                <span className="nt-profile-name">{displayLine}</span>
                <span className="nt-profile-email">{user?.email ?? "Offline workspace"}</span>
              </span>
            </div>
            <Separator />
            {syncState !== null && onOpenSyncDetails !== undefined && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAccountMenu(false);
                  onOpenSyncDetails();
                }}
              >
                <Icon path="mdi-sync" size={0.9} />
                <span>Sync</span>
                <span className="nt-account-item-caption">{syncStateLabel}</span>
              </button>
            )}
            {!offline && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAccountMenu(false);
                  onSelectNav("shares");
                }}
              >
                <Icon path="mdi-share-variant" size={0.9} />
                <span>Shares</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setAccountMenu(false);
                onSelectNav("trash");
              }}
            >
              <Icon path="mdi-delete-outline" size={0.9} />
              <span>Trash</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setAccountMenu(false);
                onSelectNav("archived");
              }}
            >
              <Icon path="mdi-archive-outline" size={0.9} />
              <span>Archived</span>
            </button>
            <Separator />
            {showSettings && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAccountMenu(false);
                  onOpenSettings();
                }}
              >
                <Icon path="mdi-cog-outline" size={0.9} />
                <span>Settings</span>
              </button>
            )}
            {onOpenAdminSettings !== undefined && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAccountMenu(false);
                  onOpenAdminSettings();
                }}
              >
                <Icon path="mdi-account-cog" size={0.9} />
                <span>Admin settings</span>
              </button>
            )}
            <Separator />
            <button
              type="button"
              role="menuitem"
              className="nt-account-item--danger"
              onClick={() => {
                setAccountMenu(false);
                onSignOut();
              }}
            >
              <Icon path="mdi-logout-variant" size={0.9} />
              <span>Sign out</span>
            </button>
          </div>
        )}
      </div>
      {syncBar !== null && (
        <div className="nt-sidebar-sync" role="status">
          <Progress value={syncBar.value} max={syncBar.max} label={syncBar.label} />
        </div>
      )}
    </aside>
  );
}
