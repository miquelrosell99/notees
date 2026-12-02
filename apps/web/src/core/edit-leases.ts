/**
 * Advisory same-block edit leases — the web client's half.
 *
 * The sync server keeps ephemeral per-device "editing now" rows
 * (apps/server/src/edit-leases.ts — coordination state, never op-log state).
 * This module is the framework-free REST seam the block editor rides: the
 * App configures it at connect time (serverUrl + credential + workspaceId +
 * the device identity the sync layer already stamps on envelopes), the
 * editor acquires on edit-session start, renews while the session lives,
 * and releases on exit; a peer probe on edit-mode entry feeds the
 * "also being edited on another device" notice.
 *
 * Advisory by contract, local-first by failure policy: every call swallows
 * its errors. No server configured (offline workspaces), an unreachable
 * server, or a rejected request all degrade to "no leases, no notice,
 * editing unaffected" — the lease channel is INVISIBLE when anything is
 * wrong, and no content write ever consults it.
 *
 * Payloads carry node ids and the device id only — no content — so the
 * channel is safe for keyed (E2EE) workspaces.
 */

export interface EditLease {
  nodeId: string;
  deviceId: string;
  acquiredAt: number;
  expiresAt: number;
}

/** Renew cadence while an edit session lives (server TTL is 45 s — three missed renews of margin). */
export const EDIT_LEASE_RENEW_MS = 15_000;

interface EditLeaseConfig {
  serverUrl: string;
  credential: string;
  workspaceId: string;
  deviceId: string;
}

let config: EditLeaseConfig | null = null;

/**
 * Bind the lease channel to the live connection (connect time), or clear it
 * (offline workspaces, disconnect). The deviceId is the SAME identity the
 * sync layer stamps on this device's envelopes — never a lease-only id.
 */
export function configureEditLeases(next: EditLeaseConfig | null): void {
  config = next;
}

async function call(path: string, init: RequestInit): Promise<Response | null> {
  if (config === null) return null;
  try {
    const response = await fetch(`${config.serverUrl}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.credential}`,
        ...(init.headers ?? {}),
      },
    });
    return response.ok ? response : null;
  } catch {
    // Failure honesty: the server is unreachable — no leases, no notice.
    return null;
  }
}

function leasePath(workspaceId: string, nodeId: string): string {
  return `/api/workspaces/${workspaceId}/edit-leases/${nodeId}`;
}

/** Acquire or renew this device's lease on a node (one PUT; the server upserts). Silent on any failure. */
export async function acquireEditLease(nodeId: string): Promise<void> {
  if (config === null) return;
  await call(leasePath(config.workspaceId, nodeId), {
    method: "PUT",
    body: JSON.stringify({ deviceId: config.deviceId }),
  });
}

/**
 * Release this device's lease on a node. `keepalive` lets the release
 * survive the page unloading mid-edit-session. Silent on any failure — an
 * unreleased lease simply ages out server-side (the TTL is the backstop).
 */
export async function releaseEditLease(nodeId: string): Promise<void> {
  if (config === null) return;
  await call(leasePath(config.workspaceId, nodeId), {
    method: "DELETE",
    body: JSON.stringify({ deviceId: config.deviceId }),
    keepalive: true,
  });
}

/**
 * The peer probe: fresh leases OTHER devices hold on the given nodes.
 * Empty on any failure — an unreachable server reads exactly like "no one
 * else is editing", which is the local-first honest answer.
 */
export async function fetchForeignEditLeases(nodeIds: string[]): Promise<EditLease[]> {
  if (config === null || nodeIds.length === 0) return [];
  const query = `nodes=${nodeIds.join(",")}&deviceId=${encodeURIComponent(config.deviceId)}`;
  const response = await call(
    `/api/workspaces/${config.workspaceId}/edit-leases?${query}`,
    { method: "GET" },
  );
  if (response === null) return [];
  try {
    const body = (await response.json()) as { leases?: EditLease[] };
    return Array.isArray(body.leases) ? body.leases : [];
  } catch {
    return [];
  }
}
