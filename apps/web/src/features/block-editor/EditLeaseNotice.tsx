/**
 * EditLeaseNotice — the advisory peer-editing notice.
 *
 * Renders inside the block editor's root when ANOTHER device of the account
 * holds a fresh edit lease on the block being edited: an
 * "also being edited elsewhere — text edits merge automatically" heads-up,
 * never a lock. Advisory by contract: the editor stays fully writable,
 * nothing is refused, and dismissal is safe (object.text.merge converges
 * concurrent inline edits; structural gestures stay LWW by HLC).
 * role="status" + aria-live="polite" announce it without stealing focus; it
 * carries no animation, so it is reduced-motion safe by construction.
 * Invisible whenever no fresh foreign lease exists — the common case.
 */

import { Button } from "../../components/ui/kit/Button.js";
import { MdiIcon as Icon } from '../../lib/MdiIcon.js';
import "./EditLeaseNotice.css";

export interface EditLeaseNoticeProps {
  /** Hides the notice for the rest of this edit session (session-local, never persisted). */
  onDismiss: () => void;
}

export function EditLeaseNotice({ onDismiss }: EditLeaseNoticeProps) {
  return (
    <div className="edit-lease-notice" role="status" aria-live="polite">
      <Icon path="mdi-account-edit-outline" className="edit-lease-notice__icon" />
      <span className="edit-lease-notice__text">
        Also being edited on another device — text edits merge automatically.
      </span>
      <Button
        variant="ghost"
        size="xs"
        className="edit-lease-notice__dismiss"
        onClick={onDismiss}
        aria-label="Dismiss the peer-editing notice"
      >
        Dismiss
      </Button>
    </div>
  );
}
