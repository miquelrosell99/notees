/**
 * WorkspacesView — the FULLSCREEN workspace manager: the first screen after
 * login and reachable later from the switcher's "Manage workspaces".
 * Faithful transfer of the archived WorkspaceManagementView: centered column,
 * "Your workspaces" welcome, action buttons, and a responsive CARD GRID with
 * per-card open/actions menu, created date, and an Active pill; the account
 * button sits at the header right. Features with no backend in this build
 * (import, share, restore) are omitted rather than faked.
 *
 * The default-workspace flag (the card context menu + the Default pill):
 * a per-account UI pref (`defaultWorkspaceId` riding the /me/prefs blob,
 * never op-log state) marking the workspace that auto-opens on launch.
 */

import { useEffect, useRef, useState } from "react";

import {
  createWorkspace,
  listWorkspaces,
  type AccountUser,
  type WorkspaceEntry,
} from "@/core/auth-api.js";
import { keyBundleForCreate } from "@/core/crypto-custody.js";
import { deleteDeviceWorkspaceKey } from "@/core/master-key-storage.js";
import {
  normalizeDefaultWorkspaceId,
  readDevicePrefList,
  readDevicePrefScalar,
  readDevicePrefString,
  writeDevicePrefString,
  type UserPrefs,
} from "@/core/workspace-client/prefs.js";
import { pullServerPrefs, pushServerPrefs } from "@/core/workspace-client/prefs-rest.js";

import { Icon } from "../../ui/Icon.js";
import { Button } from "../../components/ui/kit/Button.js";
import { Card } from "../../components/ui/kit/Card.js";
import { ConfirmationModal } from "../../components/ui/kit/ConfirmationModal.js";
import { ContextMenu } from "../../components/ui/kit/ContextMenu.js";
import { DataStateView } from "../../components/ui/kit/DataStateView.js";
import { Pill } from "../../components/ui/kit/Pill.js";
import { downloadBlob } from "../modals/download.js";
import { WorkspaceExportModal } from "./WorkspaceExportModal.js";
import { WorkspaceNameModal } from "./WorkspaceNameModal.js";
import type { AnyClient } from "../../ui/app/clients.js";
import { deleteWorkspace, renameWorkspace } from "./workspaceApi.js";
import { exportConnectedWorkspace } from "../export/exportWorkspace.js";
import { localWorkspaceCopies, rememberedWorkspaceList, rememberWorkspaceList } from "@/core/workspace-registry.js";
import "./WorkspacesView.css";

export interface WorkspacesViewProps {
  serverUrl: string;
  credential: string;
  user: AccountUser | null;
  /** The workspace the shell is connected to (null before the first connect). */
  activeWorkspaceId: string | null;
  /**
   * The connected store client (null before the first connect). The zip
   * export builds locally from this store — retired the server
   * `export.zip` route, so export is offered for the connected workspace.
   */
  activeClient?: AnyClient | null | undefined;
  /** Enter a workspace (connect on first login; switch when connected). */
  onEnter: (workspaceId: string, name: string) => void;
  /** Called after a rename so the shell can update its label. */
  onRenamed?: ((workspaceId: string, name: string) => void | undefined) | undefined;
  /** Open the user settings modal (header account menu). */
  onOpenUserSettings?: (() => void) | undefined;
  onSignOut?: (() => void) | undefined;
  /** Present when opened from the switcher while connected: returns to the app. */
  onClose?: (() => void) | undefined;
  /**
   * Launch mount only (phase "workspaces", not the switcher's manager): when
   * the account-default workspace is set and enterable, enter it instead of
   * showing the grid. Fires at most once per mount.
   */
  autoEnterDefault?: boolean;
}

type NameModalState =
  | { mode: "create" }
  | { mode: "rename"; workspace: WorkspaceEntry };

export function WorkspacesView({
  serverUrl,
  activeClient,
  credential,
  user,
  activeWorkspaceId,
  onEnter,
  onRenamed,
  onOpenUserSettings,
  onSignOut,
  onClose,
  autoEnterDefault = false,
}: WorkspacesViewProps) {
  const [workspaces, setWorkspaces] = useState<WorkspaceEntry[] | null>(null);
  const [listError, setListError] = useState<Error | null>(null);
  /** The list came from the device-local registry (the server didn't answer):
   * read-only — create/rename/delete/export all wait for recovery. */
  const [offline, setOffline] = useState(false);
  const [nameModal, setNameModal] = useState<NameModalState | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [cardMenu, setCardMenu] = useState<{
    workspace: WorkspaceEntry;
    x: number;
    y: number;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkspaceEntry | null>(null);
  const [exportTarget, setExportTarget] = useState<WorkspaceEntry | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  /**
   * The account-default workspace id ("" = explicitly unset), null = still
   * loading. Rides the /me/prefs blob (per-account UI state); the device
   * cache answers when the server doesn't.
   */
  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState<string | null>(null);
  /** The launch auto-enter fires at most once per mount. */
  const autoEnterFired = useRef(false);

  useEffect(() => {
    let cancelled = false;
    pullServerPrefs(serverUrl, credential).then((prefs) => {
      if (cancelled) return;
      setDefaultWorkspaceId(
        prefs !== null ? prefs.defaultWorkspaceId : readDevicePrefString("defaultWorkspaceId"),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [serverUrl, credential]);

  // Launch auto-enter: the account-default workspace replaces the grid when
  // it is set, listed, and enterable (offline without a local copy is not).
  useEffect(() => {
    if (!autoEnterDefault || autoEnterFired.current) return;
    if (workspaces === null || defaultWorkspaceId === null) return;
    const target = workspaces.find((workspace) => workspace.id === defaultWorkspaceId);
    if (target === undefined) return;
    if (target.id === activeWorkspaceId) return;
    if (offline && !localWorkspaceCopies().has(target.id)) return;
    autoEnterFired.current = true;
    handleSelectWorkspace(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleSelectWorkspace is stable over the values it reads.
  }, [autoEnterDefault, workspaces, defaultWorkspaceId, activeWorkspaceId, offline]);

  useEffect(() => {
    let cancelled = false;
    setWorkspaces(null);
    setListError(null);
    listWorkspaces(serverUrl, credential)
      .then(({ workspaces: list }) => {
        if (cancelled) return;
        rememberWorkspaceList(list);
        setWorkspaces(list);
        setOffline(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // The server didn't answer: the remembered list stands in — cards
        // without a local copy render muted and inert below.
        const remembered = rememberedWorkspaceList();
        if (remembered.length > 0) {
          setWorkspaces(remembered);
          setOffline(true);
          return;
        }
        setListError(err instanceof Error ? err : new Error(String(err)));
      });
    return () => {
      cancelled = true;
    };
  }, [serverUrl, credential]);

  const refresh = (): void => {
    listWorkspaces(serverUrl, credential)
      .then(({ workspaces: list }) => {
        rememberWorkspaceList(list);
        setWorkspaces(list);
        setOffline(false);
      })
      .catch((err: unknown) => {
        const remembered = rememberedWorkspaceList();
        if (remembered.length > 0) {
          setWorkspaces(remembered);
          setOffline(true);
          return;
        }
        setListError(err instanceof Error ? err : new Error(String(err)));
      });
  };

  const handleSelectWorkspace = (workspace: WorkspaceEntry): void => {
    if (workspace.id === activeWorkspaceId) {
      onClose?.();
      return;
    }
    setSwitching(true);
    onEnter(workspace.id, workspace.name ?? "Workspace");
  };

  /**
   * Set/clear the account-default workspace. Merge-patches the /me/prefs blob
   * (the full prefs round-trip through pull → set → push, mirroring the
   * client's patchPrefs merge); the device cache writes through on both ends,
   * so the pill updates even when the server is unreachable.
   */
  const handleToggleDefault = (workspace: WorkspaceEntry): void => {
    const next = normalizeDefaultWorkspaceId(
      defaultWorkspaceId === workspace.id ? "" : workspace.id,
    );
    void pullServerPrefs(serverUrl, credential).then(async (pulled) => {
      const merged: UserPrefs =
        pulled ?? {
          favorites: readDevicePrefList("favorites"),
          recents: readDevicePrefList("recents"),
          cardsAlgorithm: readDevicePrefScalar("cardsAlgorithm"),
          defaultWorkspaceId: readDevicePrefString("defaultWorkspaceId"),
          adsApiToken: "",
        };
      merged.defaultWorkspaceId = next;
      const saved = await pushServerPrefs(serverUrl, credential, merged);
      if (saved === null) writeDevicePrefString("defaultWorkspaceId", next);
      setDefaultWorkspaceId(saved !== null ? saved.defaultWorkspaceId : next);
    });
  };

  const handleNameSubmit = (name: string): void => {
    if (nameModal === null) return;
    setNameError(null);
    setSubmitting(true);
    if (nameModal.mode === "create") {
      // Keyless (API-key session): null bundle → the POST fires WITHOUT a
      // wrappedKey and the server decides — keying is mandatory, so the
      // 422's own directional sentence surfaces through the name error.
      keyBundleForCreate(serverUrl, credential)
        .then((bundle) => createWorkspace(
          serverUrl,
          credential,
          name,
          bundle?.wrappedKey,
          bundle?.id,
          bundle?.recipientWrap,
        ))
        .then((created) => {
          setSubmitting(false);
          setNameModal(null);
          setSwitching(true);
          onEnter(created.id, name);
        })
        .catch((err: unknown) => {
          setSubmitting(false);
          setNameError(err instanceof Error ? err.message : String(err));
        });
    } else {
      const { workspace } = nameModal;
      renameWorkspace(serverUrl, credential, workspace.id, name)
        .then((result) => {
          setSubmitting(false);
          setNameModal(null);
          const nextName = result.name ?? name;
          setWorkspaces(
            (prev) => prev?.map((w) => (w.id === workspace.id ? { ...w, name: nextName } : w)) ?? null,
          );
          onRenamed?.(workspace.id, nextName);
        })
        .catch((err: unknown) => {
          setSubmitting(false);
          setNameError(err instanceof Error ? err.message : String(err));
        });
    }
  };

  const handleExport = (includeAssets: boolean): void => {
    if (exportTarget === null) return;
    const target = exportTarget;
    if (target.id !== activeWorkspaceId || activeClient === null || activeClient === undefined) {
      // The server no longer bundles exports — the zip is built
      // from the connected workspace's local store.
      setExportError("Open this workspace to export it — exports are built locally now.");
      setExportTarget(null);
      return;
    }
    setExporting(true);
    setExportError(null);
    void exportConnectedWorkspace(activeClient, {
      includeAssets,
      workspaceName: target.name ?? "Workspace",
    })
      .then(({ blob, filename }) => {
        downloadBlob(blob, filename);
        setExportTarget(null);
      })
      .catch((err: unknown) => {
        setExportError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        setExporting(false);
      });
  };

  const list = workspaces ?? [];
  const hasNoWorkspaces = workspaces !== null && list.length === 0;
  /** Offline: which of the remembered cards actually hold a local copy. */
  const localCopies = offline ? localWorkspaceCopies() : null;
  const fullName =
    user !== null
      ? [user.name, user.surnames].filter((p) => p !== null && p !== "").join(" ").trim()
      : "";
  const accountLabel = fullName !== "" ? fullName : (user?.displayName ?? user?.email ?? "Account");

  return (
    <div className="workspace-management">
      <div className="workspace-management__container">
        {/* Header */}
        <header className="workspace-management__header">
          <div className="workspace-management__header-content">
            <div className="workspace-management__logo">
              <h1 className="workspace-management__title">Notees</h1>
            </div>
          </div>
          <span className="workspace-management__account">
            <button
              type="button"
              className="workspace-management__account-btn"
              aria-label="Account"
              aria-expanded={accountOpen}
              onClick={() => setAccountOpen((open) => !open)}
            >
              <span className="workspace-management__account-avatar" aria-hidden="true">
                {user?.avatarUrl ? (
                  <img src={user.avatarUrl} alt="" />
                ) : (
                  <Icon path="mdi-account-circle-outline" size={1.2} />
                )}
              </span>
              <span className="workspace-management__account-name">{accountLabel}</span>
              <Icon path={accountOpen ? "mdi-chevron-up" : "mdi-chevron-down"} size={0.8} />
            </button>
            {accountOpen && (
              <span className="workspace-management__account-menu" role="menu">
                {onOpenUserSettings !== undefined && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAccountOpen(false);
                      onOpenUserSettings();
                    }}
                  >
                    <Icon path="mdi-cog-outline" size={0.9} />
                    <span>Settings</span>
                  </button>
                )}
                {onSignOut !== undefined && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAccountOpen(false);
                      onSignOut();
                    }}
                  >
                    <Icon path="mdi-logout-variant" size={0.9} />
                    <span>Sign out</span>
                  </button>
                )}
              </span>
            )}
          </span>
        </header>

        {/* Main Content */}
        <main className="workspace-management__main">
          <div className="workspace-management__welcome">
            <h2>{hasNoWorkspaces ? "Welcome! Create your first workspace" : "Your workspaces"}</h2>
            <p className="workspace-management__subtitle">
              {offline
                ? "Offline — cloud-tagged workspaces have no copy on this device and can&apos;t open; server actions (create, rename, delete, export) wait for recovery."
                : hasNoWorkspaces
                ? "A workspace holds all your notes and pages — click the + card below to create one."
                : "Select a workspace to open, or create a new one."}
            </p>
          </div>

          {/* Workspace cards */}
          <DataStateView
            isLoading={workspaces === null && listError === null}
            error={listError}
            onRetry={refresh}
            skeletonRows={4}
          >
            {list.length > 0 || hasNoWorkspaces ? (
              <div className="workspace-management__grid">
                {list.map((workspace) => {
                  const isActive = workspace.id === activeWorkspaceId;
                  const isDefault = defaultWorkspaceId === workspace.id;
                  const unavailable = localCopies !== null && !localCopies.has(workspace.id);
                  const displayName = workspace.name ?? "Workspace";
                  // Unnamed workspaces read as product chrome, not identity —
                  // three "Workspace" cards are indistinguishable (UX audit
                  // N16). The muted "Unnamed" register names the gap and
                  // invites the rename that the card menu already offers.
                  const unnamed = workspace.name === null;
                  return (
                    <Card
                      key={workspace.id}
                      className={`workspace-management__card ${isActive ? "workspace-management__card--active" : ""} ${
                        unavailable ? "workspace-management__card--unavailable" : ""
                      }`}
                      elevation="low"
                      padding={false}
                    >
                      <div className="workspace-management__card-header">
                        <div className="workspace-management__card-title">
                          <span
                            className={
                              unnamed
                                ? "workspace-management__card-name workspace-management__card-name--unnamed"
                                : "workspace-management__card-name"
                            }
                          >
                            {displayName}
                          </span>
                          {isDefault && (
                            <Pill
                              text="Default"
                              className="workspace-management__pill--default"
                              leftIcon={<Icon path="mdi-flag-outline" size={0.8} />}
                            />
                          )}
                          {unavailable && (
                            <Icon
                              path="mdi-cloud-off-outline"
                              size={0.9}
                              className="workspace-management__unavailable-icon"
                            />
                          )}
                          <div className="workspace-management__card-badges">
                            {workspace.encrypted === true && (
                              <span
                                className="workspace-management__encrypted-badge"
                                title="Encrypted — opening asks for your password"
                              >
                                <Icon path="mdi-lock-outline" size={0.85} />
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="workspace-management__card-actions">
                          <Button
                            aria-label={`Open ${displayName}`}
                            variant="ghost"
                            size="sm"
                            onClick={() => handleSelectWorkspace(workspace)}
                            title={
                              unavailable
                                ? "Not available offline — open it once while online to keep a copy on this device"
                                : "Open workspace"
                            }
                            className="workspace-management__access-btn"
                            disabled={switching || unavailable}
                            icon="mdi mdi-arrow-right"
                          />
                          {!offline && (
                            <Button
                              aria-label={`Actions for ${displayName}`}
                              variant="ghost"
                              size="sm"
                              onClick={(event) =>
                                setCardMenu({
                                  workspace,
                                  x: event.clientX,
                                  y: event.clientY,
                                })
                              }
                              title="Workspace actions"
                              disabled={switching}
                              icon="mdi mdi-dots-vertical"
                            />
                          )}
                        </div>
                      </div>
                      <div className="workspace-management__card-content">
                        <div className="workspace-management__card-footer">
                          <div className="workspace-management__card-meta">
                            {unavailable ? (
                              <span>Not on this device — open once while online to keep a copy here.</span>
                            ) : (
                              <>
                                <span>
                                  Created {new Date(workspace.createdAt).toLocaleDateString()}
                                </span>
                                <span>{workspace.envelopeCount} operations</span>
                              </>
                            )}
                          </div>
                          {isActive && (
                            <Pill text="Active" className="workspace-management__pill--active" />
                          )}
                        </div>
                      </div>
                    </Card>
                  );
                })}
                {!offline && (
                  <button
                    type="button"
                    className="workspace-management__card workspace-management__card--create"
                    aria-label="Create workspace"
                    onClick={() => {
                      setNameError(null);
                      setNameModal({ mode: "create" });
                    }}
                  >
                    <Icon path="mdi-plus" size={1.4} />
                    <span>New workspace</span>
                  </button>
                )}
              </div>
            ) : null}
          </DataStateView>
        </main>

        {/* Footer */}
        <footer className="workspace-management__footer">
          <p>Notees - Your personal knowledge base</p>
        </footer>
      </div>

      {nameModal !== null && (
        <WorkspaceNameModal
          isOpen
          onClose={() => {
            setNameModal(null);
            setNameError(null);
          }}
          onSubmit={handleNameSubmit}
          title={
            nameModal.mode === "create"
              ? "Create New Workspace"
              : `Rename "${nameModal.workspace.name ?? "Workspace"}"`
          }
          submitLabel={nameModal.mode === "create" ? "Create Workspace" : "Rename Workspace"}
          isLoading={submitting}
          error={nameError}
        />
      )}

      {cardMenu !== null && (
        <ContextMenu
          position={{ x: cardMenu.x, y: cardMenu.y }}
          alignRight
          onClose={() => setCardMenu(null)}
          items={[
            {
              id: "rename",
              label: "Rename",
              icon: "mdi mdi-pencil-outline",
              disabled: cardMenu.workspace.role !== "owner",
              onClick: () => {
                setNameError(null);
                setNameModal({ mode: "rename", workspace: cardMenu.workspace });
              },
            },
            {
              id: "export",
              label: "Export",
              icon: "mdi mdi-export",
              onClick: () => {
                setExportError(null);
                setExportTarget(cardMenu.workspace);
              },
            },
            {
              id: "default",
              label: defaultWorkspaceId === cardMenu.workspace.id ? "Remove default" : "Set as default",
              icon:
                defaultWorkspaceId === cardMenu.workspace.id
                  ? "mdi mdi-flag"
                  : "mdi mdi-flag-outline",
              disabled: switching,
              onClick: () => handleToggleDefault(cardMenu.workspace),
            },
            {
              id: "delete",
              label: "Delete",
              icon: "mdi mdi-delete-outline",
              danger: true,
              disabled: cardMenu.workspace.role !== "owner",
              onClick: () => setDeleteTarget(cardMenu.workspace),
            },
          ]}
        />
      )}

      {exportTarget !== null && (
        <WorkspaceExportModal
          isOpen
          workspaceName={exportTarget.name ?? "Workspace"}
          isLoading={exporting}
          error={exportError}
          onClose={() => {
            setExportTarget(null);
            setExportError(null);
          }}
          onExport={handleExport}
        />
      )}

      {deleteTarget !== null && (
        <ConfirmationModal
          isOpen
          variant="danger"
          title={`Delete "${deleteTarget.name ?? "Workspace"}"?`}
          message="This permanently deletes the workspace and all of its data: pages, blocks, classes, assets, and the full edit history."
          secondaryMessage="Other members will lose access immediately. This cannot be undone."
          confirmLabel="Delete workspace"
          onCancel={() => setDeleteTarget(null)}
          onConfirm={async () => {
            const target = deleteTarget;
            await deleteWorkspace(serverUrl, credential, target.id);
            // The custody record must not outlive the workspace (F1): drop
            // the device-local key record too. Best-effort, never throws —
            // a workspace the device never keyed has no record to delete.
            await deleteDeviceWorkspaceKey(target.id);
            setDeleteTarget(null);
            refresh();
            if (target.id === activeWorkspaceId) onClose?.();
          }}
        />
      )}

      {switching && (
        <div className="workspace-management__switching-overlay" aria-live="assertive" role="status">
          <div className="workspace-management__switching-box">Opening workspace…</div>
        </div>
      )}
    </div>
  );
}
