import { useEffect, useState } from "react";

import { fetchMe, type AccountUser } from "@/core/auth-api.js";
import type { AnyClient } from "@/ui/app/clients.js";
import { Spinner } from "@/components/ui/kit/Spinner.js";
import {
  EnvelopePaddingCard,
  WorkspaceKeyringCard,
  WorkspaceMembersCard,
} from "../settings/WorkspaceSecurityCards.js";

export function WorkspaceSharingSection({
  serverUrl,
  credential,
  workspaceId,
  client,
}: {
  serverUrl: string;
  credential: string;
  workspaceId: string;
  workspaceRole: string;
  client?: AnyClient | undefined;
}) {
  const [user, setUser] = useState<AccountUser | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUser(null);
    setError(null);
    fetchMe(serverUrl, credential)
      .then((me) => {
        if (!cancelled) setUser(me);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [serverUrl, credential, workspaceId]);

  if (client === undefined || client.getWorkspaceId() !== workspaceId) {
    return (
      <div className="settings-section">
        <h3 className="settings-section__title">Sharing &amp; encryption</h3>
        <p className="settings-item__description">
          Open this workspace in the app to manage its members, X25519 key epochs, and envelope padding.
        </p>
      </div>
    );
  }

  if (error !== null) return <p className="nt-error">{error}</p>;
  if (user === null) {
    return (
      <div className="nt-share__loading">
        <Spinner />
      </div>
    );
  }

  return (
    <div className="settings-section">
      <h3 className="settings-section__title">Sharing &amp; encryption</h3>
      <p className="settings-item__description">
        Members receive every workspace epoch key sealed to their X25519 account key. Removing a member rotates the
        workspace key for everyone who stays.
      </p>
      <WorkspaceMembersCard serverUrl={serverUrl} token={credential} user={user} client={client} isOffline={false} />
      <WorkspaceKeyringCard serverUrl={serverUrl} token={credential} user={user} client={client} isOffline={false} />
      <EnvelopePaddingCard client={client} />
    </div>
  );
}
