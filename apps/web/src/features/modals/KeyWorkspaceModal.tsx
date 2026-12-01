/**
 * KeyWorkspaceModal — the fail-loud open refusal for a plaintext workspace.
 *
 * A workspace whose key route answers 404 NEVER opens: the connect aborts
 * before any client exists and this modal takes over, blocking like the
 * UnlockWorkspaceModal (there is no dismiss-into-the-workspace — the only
 * exits are keying the workspace or going back to the selector). A password
 * session keys it in one click: the caller publishes the device-local key's
 * wrap when this device created the workspace offline, or mints a fresh key
 * and PUTs its wrap (`ensureWorkspaceKey`), then reconnects so the engine
 * seals from here on. An API-key session has no master key to wrap with: the
 * form is replaced by the directional copy, exactly the unlock modal's
 * keyless arm. A failed keying keeps the modal open and names the failure.
 */

import { useEffect, useState } from "react";
import { Button } from "../../components/ui/kit/Button.js";
import { Modal } from "../../components/ui/kit/Modal.js";
import "./KeyWorkspaceModal.css";

export interface KeyWorkspaceModalProps {
  isOpen: boolean;
  /** The workspace's display name (the copy names it). */
  workspaceName: string;
  /**
   * An API-key session has no password path: the Key action is replaced by
   * copy directing to signing in with email + password.
   */
  apiKeySession?: boolean | undefined;
  /** Back to the workspace selector (the only exit besides keying). */
  onClose: () => void;
  /**
   * Keys the workspace (device-key publish or fresh mint + wrap + PUT) and
   * reconnects. Resolves on success; rejects with the error to display.
   */
  onKey: () => Promise<void>;
}

export function KeyWorkspaceModal({
  isOpen,
  workspaceName,
  apiKeySession = false,
  onClose,
  onKey,
}: KeyWorkspaceModalProps) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setError(null);
      setPending(false);
    }
  }, [isOpen]);

  async function handleKey(): Promise<void> {
    if (pending) return;
    setError(null);
    setPending(true);
    try {
      await onKey();
    } catch (err) {
      // A failed keying keeps the modal open and names the failure — the
      // workspace is still unencrypted and the refusal stands.
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Encrypt this workspace" size="sm">
      {apiKeySession ? (
        <div className="key-workspace-modal">
          <p className="key-workspace-modal__explain">
            <strong>{workspaceName}</strong> is not encrypted, and sessions signed in with an
            API key can&apos;t encrypt it. Sign out and sign in with your email and password to
            open it.
          </p>
          <div className="key-workspace-modal__actions">
            <Button type="button" variant="outline" onClick={onClose}>
              Back
            </Button>
          </div>
        </div>
      ) : (
        <div className="key-workspace-modal">
          <p className="key-workspace-modal__explain">
            <strong>{workspaceName}</strong> is not encrypted — Notees only opens encrypted
            workspaces. Keying it generates its encryption key now; content written before
            keying stays readable to the server, because the log is immutable.
          </p>
          {error !== null && (
            <p className="key-workspace-modal__error" role="alert">
              {error}
            </p>
          )}
          <div className="key-workspace-modal__actions">
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>
              Back
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={pending}
              onClick={() => void handleKey()}
            >
              {pending ? "Keying…" : "Key this workspace"}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
