/**
 * AppOverlays — the shell's always-on status layer: the in-process store
 * banner, the post-keying honest notice, the sync-details modal, the admin
 * workspace-settings modal, the backend-down risk lock, and the notification
 * toaster. Pure composition: every behavior arrives via props from App.
 */

import type { Dispatch, SetStateAction } from "react";
import { useEffect, useState } from "react";

import type { SyncStatusSnapshot } from "@/core/workspace-client/index.js";
import { rememberWorkspaceName, rememberedWorkspaceList } from "@/core/workspace-registry.js";
import { readinessBannerSpec, useServerReadinessController } from "@/core/server-readiness.js";
import { STORAGE_KEYS, readStored } from "./storage.js";
import type { AnyClient } from "./clients.js";
import type { StoreMode } from "./storeMode.js";
import { Banner } from "../../components/ui/kit/Banner.js";
import { InProcessStoreBanner } from "../../components/ui/kit/InProcessStoreBanner.js";
import { KeyedNoticeBanner } from "../../components/ui/kit/KeyedNoticeBanner.js";
import { SyncDetailsModal } from "../../features/modals/SyncDetailsModal.js";
import { WorkspaceSettingsModal } from "../../features/workspaces/WorkspaceSettingsModal.js";
import { WorkspaceSettingsHost } from "../../features/workspaces/WorkspaceSettingsHost.js";
import { requestAddSource } from "../../features/sources/AddSourceHost.js";
import { BackendDownLock } from "../../components/ui/kit/BackendDownLock.js";
import { NotificationToaster } from "../../components/ui/kit/NotificationToaster.js";

export interface AppOverlaysProps {
  client: AnyClient;
  storeMode: StoreMode;
  storeReason: string | undefined;
  syncStatus: SyncStatusSnapshot;
  /** Live pull progress — forwarded to the sync modal's Queue tab. */
  syncProgress: { applied: number; total: number } | null;
  syncDetailsOpen: boolean;
  setSyncDetailsOpen: Dispatch<SetStateAction<boolean>>;
  adminSettingsOpen: boolean;
  setAdminSettingsOpen: Dispatch<SetStateAction<boolean>>;
  serverUrl: string;
  token: string;
  workspaceName: string;
  setWorkspaceName: Dispatch<SetStateAction<string>>;
  /** The workspace id the post-keying honest notice names (null = no notice). */
  keyedNoticeFor: string | null;
  /** Clears the post-keying notice. */
  onDismissKeyedNotice: () => void;
  /** Open a node from the sync-details queue rows (the hover-reveal arrow). */
  onOpenNode: (nodeId: string) => void;
}

export function AppOverlays(props: AppOverlaysProps) {
  const {
    client,
    storeMode,
    storeReason,
    syncStatus,
    syncProgress,
    syncDetailsOpen,
    setSyncDetailsOpen,
    adminSettingsOpen,
    setAdminSettingsOpen,
    serverUrl,
    token,
    workspaceName,
    setWorkspaceName,
    keyedNoticeFor,
    onDismissKeyedNotice,
    onOpenNode,
  } = props;
  const activeWorkspaceId = readStored(STORAGE_KEYS.workspaceId);
  const serverReadiness = useServerReadinessController();
  const readiness = serverReadiness?.readiness ?? null;
  // The post-keying notice only names the workspace it keying'd — a switch
  // must not carry it onto another workspace.
  const keyedNotice = keyedNoticeFor !== null && keyedNoticeFor === activeWorkspaceId;
  return (
    <>
      {storeMode === "in-process" && <InProcessStoreBanner reason={storeReason} />}
      {keyedNotice && <KeyedNoticeBanner onDismiss={onDismissKeyedNotice} />}
      {readiness !== null && !readiness.ready && (
        (() => {
          const spec = readinessBannerSpec(readiness);
          return (
            <Banner
              className="nt-readiness-banner"
              tone={spec.tone}
              icon={spec.icon}
              progress={spec.progress}
              progressValue={spec.progressValue}
            >
              {spec.body}
            </Banner>
          );
        })()
      )}
      <SyncDetailsModal
        client={client}
        snapshot={syncStatus}
        syncProgress={syncProgress}
        isOpen={syncDetailsOpen}
        onClose={() => setSyncDetailsOpen(false)}
        serverReadiness={readiness}
        serverRebuild={
          serverReadiness !== null
            ? { rebuilding: serverReadiness.rebuilding, run: serverReadiness.rebuild }
            : null
        }
        onOpenNode={onOpenNode}
      />
      {adminSettingsOpen && (
        /* The account popup's admin entry (admin users only): the active
           workspace's settings, opened on the plugins tab — the
           admin-gated surface (the server enforces admin on the routes). */
        <WorkspaceSettingsModal
          isOpen
          onClose={() => setAdminSettingsOpen(false)}
          serverUrl={serverUrl}
          credential={token}
          workspaceId={activeWorkspaceId}
          workspaceName={workspaceName}
          workspaceRole={
            rememberedWorkspaceList().find((ws) => ws.id === activeWorkspaceId)?.role ?? "owner"
          }
          initialTab="plugins"
          client={client}
          onAddSource={() => requestAddSource({})}
          onRenamed={(name) => {
            const id = readStored(STORAGE_KEYS.workspaceId);
            rememberWorkspaceName(id, name);
            setWorkspaceName(name);
          }}
        />
      )}
      <BackendDownLock syncStatus={syncStatus} />
      <NotificationToaster />
      {/* The workspace-settings modal's app-level host: any surface
          requesting the modal (the AddSourceDialog's resolver-disabled
          pointer, the workspace switcher) opens it through the
          module-level queue, the AddSourceHost idiom. */}
      <WorkspaceSettingsHost
        client={client}
        serverUrl={serverUrl}
        credential={token}
        workspaceName={workspaceName}
        onRenamed={(name) => setWorkspaceName(name)}
      />
    </>
  );
}
