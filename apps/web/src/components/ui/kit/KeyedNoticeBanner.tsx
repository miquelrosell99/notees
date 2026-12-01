/**
 * KeyedNoticeBanner — the post-keying honest notice.
 *
 * Renders after the key-this-workspace action lands ("Key this workspace" in
 * the plaintext refusal modal): the workspace now seals new content, and the
 * notice says the immutable-history part out loud — content written before
 * keying stays readable to the server, because the operation log is
 * immutable. Informational and dismissible (session-local, never persisted);
 * the exposure it warns about is historical, so dismissal is safe. The
 * caller gates it to the workspace it names (`keyedNoticeFor`) — a switch
 * must never carry the notice elsewhere.
 */

import { useState } from "react";
import { Icon } from "../../../ui/Icon.js";
import "./KeyedNoticeBanner.css";

export interface KeyedNoticeBannerProps {
  /** Clears the caller's keyed notice (the Dismiss action). */
  onDismiss: () => void;
}

export function KeyedNoticeBanner({ onDismiss }: KeyedNoticeBannerProps) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;

  return (
    <div className="keyed-notice-banner" role="status" aria-live="polite">
      <Icon path="mdi-check-circle-outline" className="keyed-notice-banner__icon" />
      <span className="keyed-notice-banner__text">
        New content is encrypted. Content written before keying is not.
      </span>
      <button
        type="button"
        className="keyed-notice-banner__dismiss"
        onClick={() => {
          onDismiss();
          setDismissed(true);
        }}
      >
        Dismiss
      </button>
    </div>
  );
}
