/**
 * InProcessStoreBanner — the loud warning for the in-process store mode.
 *
 * Shown when detectStoreMode() falls back to WorkspaceClient (the Web Worker
 * store unavailable): every store read then runs synchronously on the UI
 * thread, so large workspaces can freeze the app (the profiled 75%-of-
 * capture jank). Session-local dismiss; App passes the diagnosed cause
 * (insecure context hiding OPFS, missing OPFS, or no Worker) so the banner
 * says what to do, not just that something is wrong.
 *
 * A thin wrapper over the kit Banner (the warning tone) — the strip chrome,
 * dismiss register, and narrow-viewport wrap ride the shared primitive.
 */

import { Banner } from "./Banner.js";

export function InProcessStoreBanner({ reason }: { reason?: string | undefined }) {
  return (
    <Banner tone="warning" icon="mdi-alert-outline" dismissible className="in-process-banner">
      Background store unavailable — running in-process, so large workspaces may freeze the UI.
      {reason !== undefined && <> Cause: {reason}.</>}
    </Banner>
  );
}
