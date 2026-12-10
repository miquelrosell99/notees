/**
 * KeyedNoticeBanner — the post-keying honest notice.
 *
 * Renders after the key-this-workspace action lands ("Key this workspace" in
 * the plaintext refusal modal): the workspace now seals new content, and
 * the notice says the immutable-history part out loud — content written
 * before keying stays readable to the server, because the operation log is
 * immutable. Informational and dismissible (session-local, never persisted);
 * the exposure it warns about is historical, so dismissal is safe. The
 * caller gates it to the workspace it names (`keyedNoticeFor`) — a switch
 * must never carry the notice elsewhere.
 *
 * A thin wrapper over the kit Banner (the success tone) — the strip chrome,
 * dismiss register, and narrow-viewport wrap ride the shared primitive.
 */

import { Banner } from "./Banner.js";

export interface KeyedNoticeBannerProps {
  /** Clears the caller's keyed notice (the Dismiss action). */
  onDismiss: () => void;
}

export function KeyedNoticeBanner({ onDismiss }: KeyedNoticeBannerProps) {
  return (
    <Banner tone="success" onDismiss={onDismiss} className="keyed-notice-banner">
      New content is encrypted. Content written before keying is not.
    </Banner>
  );
}
