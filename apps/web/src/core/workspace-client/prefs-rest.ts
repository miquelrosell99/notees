/**
 * The shared /api/me/prefs REST core both clients' getPrefs/patchPrefs ride:
 * GET/PUT → blob unwrap (account master key when in memory). PURE — the REST
 * layer never writes the device-local prefs cache: a server answer that
 * diverges from the device (stale last-write-wins from another device, an
 * empty never-written default, a blob the session cannot open) must never
 * rewrite `notees.favorites` / `notees.recents` behind the live store's back —
 * that clobber, adopted on the next legacy broadcast, is how the sidebar
 * lists collapsed fleet-wide. The ONLY server→device reconciliation is the
 * guarded merge in features/settings/nodePrefs.ts `ensureNodePrefsLoaded`.
 * The one exception is the `defaultWorkspaceId` scalar: it is authored
 * server-side only (the device copy mirrors the last known server value, so
 * a write-through cannot strand a newer device-side edit).
 * Resolves null when the server is unreachable, answers non-ok, or the blob
 * is unreadable with this session's keys; each caller's prologue (REST-config
 * check, operator-key probe, offline fallback) stays at the call site.
 * MAIN-THREAD ONLY — pulls prefs-wire → crypto custody (the worker never
 * sees the master key).
 */

import { openPrefsBlob, parsePrefsWire, sealPrefsBlob, serializePrefs } from "../prefs-wire.js";
import { writeDevicePrefString, type UserPrefs } from "./prefs.js";

/** The server answer → unwrapped prefs. Throws when the blob is unreadable. */
async function parsePrefsResponse(body: unknown): Promise<UserPrefs> {
  const blob = (body as { blob?: unknown }).blob;
  const prefs = parsePrefsWire(await openPrefsBlob(typeof blob === "string" ? blob : ""));
  // The default-workspace flag is server-authored state — mirror it device-
  // locally so an offline launch still sees the last known value.
  writeDevicePrefString("defaultWorkspaceId", prefs.defaultWorkspaceId);
  return prefs;
}

/**
 * GET /api/me/prefs (session or API-key credential). Null when the server
 * is unreachable, answers non-ok, or the blob cannot be opened with this
 * session's keys — the caller's local cache is the honest answer in every
 * one of those cases, and it is left untouched here.
 */
export async function pullServerPrefs(serverUrl: string, apiKey: string): Promise<UserPrefs | null> {
  try {
    const response = await fetch(`${serverUrl.replace(/\/$/, "")}/api/me/prefs`, {
      headers: { "X-API-Key": apiKey },
    });
    if (!response.ok) return null;
    return await parsePrefsResponse(await response.json());
  } catch {
    return null;
  }
}

/**
 * PUT /api/me/prefs (merge patch; each present list replaces its column
 * wholesale, a present cardsAlgorithm replaces the scalar). The sealed blob
 * rides the account master key when one is in memory, verbatim otherwise.
 * Null when the server is unreachable or answers non-ok — the caller's
 * local write already landed. A response whose blob is unreadable also
 * resolves null: the server stored what we sent (the PUT succeeded), we
 * simply cannot parse its echo — the optimistic local state stands.
 */
export async function pushServerPrefs(
  serverUrl: string,
  apiKey: string,
  merged: UserPrefs,
): Promise<UserPrefs | null> {
  try {
    const response = await fetch(`${serverUrl.replace(/\/$/, "")}/api/me/prefs`, {
      method: "PUT",
      headers: { "X-API-Key": apiKey, "content-type": "application/json" },
      body: JSON.stringify({ blob: await sealPrefsBlob(serializePrefs(merged)) }),
    });
    if (!response.ok) return null;
    return await parsePrefsResponse(await response.json());
  } catch {
    return null;
  }
}
