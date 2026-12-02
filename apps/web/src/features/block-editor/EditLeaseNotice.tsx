/**
 * EditLeaseNotice — the advisory peer-editing notice.
 *
 * Renders inside the block editor's root when ANOTHER device of the account
 * holds a fresh edit lease on the block being edited: an honest
 * "also being edited elsewhere — last write wins" heads-up, never a lock.
 * Advisory by contract: the editor stays fully writable, nothing is
 * refused, and dismissal is safe (the LWW merge is the semantic either
 * way). role="status" + aria-live="polite" announce it without stealing
 * focus; it carries no animation, so it is reduced-motion safe by
 * construction. Invisible whenever no fresh foreign lease exists — the
 * common case.
 */

import { Button } from "../../components/ui/kit/Button.js";
import { Icon } from "../../ui/Icon.js";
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
        Also being edited on another device — last write wins.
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
