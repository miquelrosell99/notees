import { useCallback, useEffect, useState } from "react";

import type { SharedSpaceMirrorMode } from "@notees/sync";

import type { AnyClient } from "@/ui/app/clients.js";
import { getDeviceId } from "@/ui/app/storage.js";
import { requestOpenWorkspace } from "@/core/open-workspace-request.js";
import {
  createLiveSharedSpace,
  getSharedSpaceMirrorStatus,
  resumeSharedSpaceMirrors,
  revokeSharedSpaceMirror,
} from "@/core/shared-space-runtime.js";
import { Badge } from "@/components/ui/kit/Badge.js";
import { Button } from "@/components/ui/kit/Button.js";
import { Dropdown, type DropdownOption } from "@/components/ui/kit/Dropdown.js";
import { InlineConfirmButton } from "@/components/ui/kit/InlineConfirmButton.js";
import { listSharedSpaces, type SharedSpaceRecord } from "./sharedSpaceApi.js";

const MODE_OPTIONS: DropdownOption<SharedSpaceMirrorMode>[] = [
  { value: "read", label: "Reader", description: "Mirror source changes to the shared workspace only" },
  { value: "read-write", label: "Editor", description: "Mirror changes in both directions" },
];

export function LiveSharedSpaceSection({
  serverUrl,
  credential,
  rootNodeId,
  client,
}: {
  serverUrl: string;
  credential: string;
  rootNodeId: string;
  client?: AnyClient | undefined;
}) {
  const [spaces, setSpaces] = useState<SharedSpaceRecord[]>([]);
  const [mode, setMode] = useState<SharedSpaceMirrorMode>("read");
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const refresh = useCallback(async () => {
    if (client === undefined) return;
    setError(null);
    try {
      await resumeSharedSpaceMirrors(client, {
        serverUrl,
        credential,
        deviceId: getDeviceId(),
      });
      setSpaces(await listSharedSpaces(serverUrl, credential, client.getWorkspaceId()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoaded(true);
    }
  }, [client, credential, serverUrl]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(timer);
  }, [refresh]);

  async function create(): Promise<void> {
    if (client === undefined) return;
    setBusy(true);
    setError(null);
    try {
      await createLiveSharedSpace(client, {
        serverUrl,
        credential,
        deviceId: getDeviceId(),
        rootNodeId,
        mode,
      });
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(space: SharedSpaceRecord): Promise<void> {
    if (client === undefined) return;
    setBusyId(space.id);
    setError(null);
    try {
      await revokeSharedSpaceMirror(client, space.id, { serverUrl, credential });
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="nt-share__live" aria-label="Live shared space">
      <h3>Live shared space</h3>
      <p className="nt-share__hint">
        Create an independently encrypted workspace containing this subtree. Reader mode mirrors source changes to the shared workspace; editor mode also mirrors shared edits back.
      </p>
      <div className="nt-share__live-create">
        <Dropdown
          ariaLabel="Shared-space access"
          options={MODE_OPTIONS}
          value={mode}
          disabled={busy || client === undefined}
          onChange={(next) => {
            if (next !== null) setMode(next);
          }}
          size="sm"
        />
        <Button variant="primary" loading={busy} disabled={client === undefined} onClick={() => void create()}>
          Create shared space
        </Button>
      </div>
      {client === undefined && <p className="nt-share__hint">Open this page in the app to create a live shared space.</p>}
      {error !== null && <p className="nt-error" role="alert">Shared spaces unavailable: {error}</p>}
      {loaded && spaces.length === 0 && <p className="nt-share__hint">No live shared spaces for this source workspace.</p>}
      <ul className="nt-share__list">
        {spaces.map((space) => {
          const status = client === undefined ? null : getSharedSpaceMirrorStatus(client, space.id);
          const stateLabel = space.revokedAt !== null
            ? "Revoked"
            : status === null
              ? "Not running"
              : status.leader
                ? "Leader"
                : "Following";
          return (
            <li key={space.id} className="nt-share__row">
              <span className="nt-share__meta">
                {space.rootNodeId === rootNodeId ? "This subtree" : `Root ${space.rootNodeId}`} · target {space.sharedWorkspaceId}
              </span>
              <span className="nt-share__actions">
                <Badge variant={space.revokedAt !== null || status === null ? "neutral" : status.leader ? "secondary" : "warning"}>
                  {stateLabel}
                </Badge>
                {space.revokedAt === null && (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => requestOpenWorkspace({
                        workspaceId: space.sharedWorkspaceId,
                        name: "Shared space",
                      })}
                    >
                      Open target
                    </Button>
                    <InlineConfirmButton
                      variant="danger"
                      size="sm"
                      disabled={busyId === space.id}
                      title="Revoke this shared space"
                      confirmTitle="Stop mirroring and revoke now"
                      cancelTitle="Keep the shared space"
                      onConfirm={() => revoke(space)}
                    >
                      Revoke
                    </InlineConfirmButton>
                  </>
                )}
              </span>
              {status?.lastError != null && <span className="nt-error">{status.lastError}</span>}
              {(status?.rejected.length ?? 0) > 0 && (
                <span className="nt-share__meta">
                  {status!.rejected.length} rejected input{status!.rejected.length === 1 ? "" : "s"}: {status!.rejected[0]!.code} — {status!.rejected[0]!.message}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
