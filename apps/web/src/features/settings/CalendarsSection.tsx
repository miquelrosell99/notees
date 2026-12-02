/**
 * CalendarsSection — Settings → Calendars: the two one-way iCal directions.
 *
 * Subscribe (inbound): manage the workspace's ONE-WAY iCal subscriptions
 * (the server module calendar-subscriptions.ts owns the semantics). Add a
 * feed (URL + optional name/timezone), see each subscription's last refresh
 * status, refresh now, remove (ingested events stay — ordinary graph
 * content).
 *
 * Publish (outbound): mint a READ-ONLY public ICS feed over the workspace's
 * event collection (calendar-feeds.ts owns the capability contract). The
 * mint form names exactly what the URL exposes — the workspace, the
 * optional date range, and the fields (titles, dates/times, recurrence;
 * never notes, backlinks, or other properties) — before anything is
 * minted; the raw URL is revealed ONCE (the server stores only its
 * digest), with Copy; every feed lists with its lifecycle stamps, Rotate
 * (the old URL dies immediately, the new one shows once), and Revoke.
 * End-to-end-encrypted workspaces get the honest unavailable state — the
 * server holds no plaintext channel into a keyed store.
 *
 * Server-backed rows (owner/admin gated server-side); the section is
 * honest offline — a failed list read shows the error line instead of a
 * lying empty state.
 */

import { useCallback, useEffect, useState } from "react";

import { listWorkspaces } from "../../core/auth-api.js";
import { Button } from "../../components/ui/kit/Button.js";
import { Card } from "../../components/ui/kit/Card.js";
import { readStored, STORAGE_KEYS } from "../../ui/app/storage.js";

interface MissingEvent {
  uid: string;
  nodeId: string;
  title: string | null;
  missedCount: number;
}

interface Subscription {
  id: string;
  url: string;
  name: string;
  timezone: string;
  refreshMinutes: number;
  lastFetchedAt: number | null;
  lastStatus: string | null;
  missingCount: number;
  missing: MissingEvent[];
}

interface Feed {
  id: string;
  name: string;
  timezone: string;
  fromDate: string | null;
  toDate: string | null;
  createdAt: number;
  rotatedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
}

/** The one-time reveal after a mint or rotate — never re-fetchable. */
interface RevealedUrl {
  feedId: string;
  url: string;
}

export function CalendarsSection({
  serverUrl,
  token,
}: {
  serverUrl: string;
  token: string;
}) {
  const workspaceId = readStored(STORAGE_KEYS.workspaceId);
  const [subscriptions, setSubscriptions] = useState<Subscription[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  // Publish state.
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [workspaceEncrypted, setWorkspaceEncrypted] = useState(false);
  const [feeds, setFeeds] = useState<Feed[] | null>(null);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [feedName, setFeedName] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [feedBusy, setFeedBusy] = useState(false);
  const [revealed, setRevealed] = useState<RevealedUrl | null>(null);
  const [copied, setCopied] = useState(false);

  const request = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const response = await fetch(`${serverUrl}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
        },
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
      }
      return (await response.json()) as T;
    },
    [serverUrl, token],
  );

  const reload = useCallback(async () => {
    try {
      const body = await request<{ subscriptions: Subscription[] }>(
        `/api/calendars?workspaceId=${encodeURIComponent(workspaceId)}`,
      );
      setSubscriptions(body.subscriptions);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [request, workspaceId]);

  const reloadFeeds = useCallback(async () => {
    try {
      const body = await request<{ feeds: Feed[] }>(
        `/api/calendar-feeds?workspaceId=${encodeURIComponent(workspaceId)}`,
      );
      setFeeds(body.feeds);
      setFeedError(null);
    } catch (cause) {
      setFeedError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [request, workspaceId]);

  useEffect(() => {
    void reload();
    void reloadFeeds();
  }, [reload, reloadFeeds]);

  useEffect(() => {
    let cancelled = false;
    listWorkspaces(serverUrl, token)
      .then(({ workspaces }) => {
        if (cancelled) return;
        const current = workspaces.find((entry) => entry.id === workspaceId);
        setWorkspaceName(current?.name ?? null);
        setWorkspaceEncrypted(current?.encrypted === true);
      })
      .catch(() => {
        // The name is a courtesy label — the section works without it.
      });
    return () => {
      cancelled = true;
    };
  }, [serverUrl, token, workspaceId]);

  const add = async () => {
    if (url.trim() === "" || busy) return;
    setBusy(true);
    try {
      await request("/api/calendars", {
        method: "POST",
        body: JSON.stringify({
          workspaceId,
          url: url.trim(),
          ...(name.trim() !== "" ? { name: name.trim() } : {}),
        }),
      });
      setUrl("");
      setName("");
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const refresh = async (id: string) => {
    try {
      await request(`/api/calendars/${id}/refresh`, { method: "POST" });
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const remove = async (id: string) => {
    try {
      await request(`/api/calendars/${id}`, { method: "DELETE" });
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const mint = async () => {
    if (feedBusy) return;
    setFeedBusy(true);
    try {
      const body = await request<{ feed: Feed; urlPath: string }>("/api/calendar-feeds", {
        method: "POST",
        body: JSON.stringify({
          workspaceId,
          ...(feedName.trim() !== "" ? { name: feedName.trim() } : {}),
          ...(fromDate !== "" ? { fromDate } : {}),
          ...(toDate !== "" ? { toDate } : {}),
        }),
      });
      setRevealed({ feedId: body.feed.id, url: `${serverUrl}${body.urlPath}` });
      setCopied(false);
      setFeedName("");
      setFromDate("");
      setToDate("");
      await reloadFeeds();
    } catch (cause) {
      setFeedError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setFeedBusy(false);
    }
  };

  const rotate = async (id: string) => {
    try {
      const body = await request<{ feed: Feed; urlPath: string }>(
        `/api/calendar-feeds/${id}/rotate`,
        { method: "POST" },
      );
      setRevealed({ feedId: body.feed.id, url: `${serverUrl}${body.urlPath}` });
      setCopied(false);
      await reloadFeeds();
    } catch (cause) {
      setFeedError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const revoke = async (id: string) => {
    try {
      await request(`/api/calendar-feeds/${id}`, { method: "DELETE" });
      setRevealed((current) => (current !== null && current.feedId === id ? null : current));
      await reloadFeeds();
    } catch (cause) {
      setFeedError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const copyRevealed = async () => {
    if (revealed === null) return;
    try {
      await navigator.clipboard.writeText(revealed.url);
      setCopied(true);
    } catch {
      // Clipboard access can be denied — the URL stays selectable.
    }
  };

  const exposedWorkspace = workspaceName ?? "this workspace";
  const liveFeeds = feeds?.filter((feed) => feed.revokedAt === null) ?? null;
  const revokedFeeds = feeds?.filter((feed) => feed.revokedAt !== null) ?? null;

  return (
    <div className="settings-section">
      <h3 className="settings-section__title">Calendars</h3>
      <Card>
        <div className="settings-item">
          <div className="settings-item__info">
            <label htmlFor="calendar-feed-url" className="settings-item__label">
              Subscribe to a calendar
            </label>
            <p className="settings-item__description">
              A one-way iCal feed (a Google secret iCal URL, a Nextcloud calendar, any
              .ics): events import as event pages and refresh automatically. Removing a
              subscription keeps the imported events.
            </p>
          </div>
        </div>
        <div className="settings-item">
          <input
            id="calendar-feed-url"
            className="settings-item__select"
            type="url"
            placeholder="https://…/calendar.ics"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
          <input
            aria-label="Calendar name (optional)"
            className="settings-item__select"
            type="text"
            placeholder="Name (optional)"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Button size="sm" onClick={() => void add()} disabled={busy || url.trim() === ""}>
            {busy ? "Subscribing…" : "Subscribe"}
          </Button>
        </div>

        {error !== null && (
          <p className="settings-section__subtitle" role="alert">
            {error}
          </p>
        )}

        {subscriptions !== null && subscriptions.length === 0 && error === null && (
          <p className="settings-section__subtitle">No calendar subscriptions yet.</p>
        )}

        {subscriptions?.map((subscription) => (
          <div className="settings-item" key={subscription.id}>
            <div className="settings-item__info">
              <span className="settings-item__label">{subscription.name}</span>
              <p className="settings-item__description">
                {subscription.url} · every {subscription.refreshMinutes} min ·{" "}
                {subscription.lastStatus ?? "never refreshed"}
              </p>
              {subscription.missingCount > 0 && (
                <p className="settings-item__description">
                  Missing from the feed (kept here):{" "}
                  {subscription.missing
                    .map((event) => event.title ?? event.uid)
                    .join(", ")}
                </p>
              )}
            </div>
            <Button size="sm" variant="ghost" onClick={() => void refresh(subscription.id)}>
              Refresh
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void remove(subscription.id)}>
              Remove
            </Button>
          </div>
        ))}
      </Card>

      <Card>
        <div className="settings-item">
          <div className="settings-item__info">
            <span className="settings-item__label">Publish a calendar feed</span>
            <p className="settings-item__description">
              A read-only public URL that calendar apps (Google, Apple, Thunderbird) can
              subscribe to. It exposes {exposedWorkspace}&rsquo;s events — titles, dates
              and times, and recurrence, optionally bounded to a date range — never
              notes, backlinks, or other properties. Anyone with the URL can read those
              events until you revoke it; the URL is shown only once.
            </p>
          </div>
        </div>

        {workspaceEncrypted ? (
          <p className="settings-section__subtitle">
            End-to-end-encrypted workspaces can&rsquo;t publish a server feed — the
            server holds no plaintext channel into an encrypted store.
          </p>
        ) : (
          <div className="settings-item">
            <input
              aria-label="Feed name (optional)"
              className="settings-item__select"
              type="text"
              placeholder="Name (optional)"
              value={feedName}
              onChange={(event) => setFeedName(event.target.value)}
            />
            <input
              aria-label="From date (optional)"
              className="settings-item__select"
              type="date"
              value={fromDate}
              onChange={(event) => setFromDate(event.target.value)}
            />
            <input
              aria-label="To date (optional)"
              className="settings-item__select"
              type="date"
              value={toDate}
              onChange={(event) => setToDate(event.target.value)}
            />
            <Button size="sm" onClick={() => void mint()} disabled={feedBusy}>
              {feedBusy ? "Minting…" : "Create feed URL"}
            </Button>
          </div>
        )}

        {feedError !== null && (
          <p className="settings-section__subtitle" role="alert">
            {feedError}
          </p>
        )}

        {revealed !== null && (
          <div className="settings-item">
            <div className="settings-item__info">
              <span className="settings-item__label">Feed URL — shown only once</span>
              <p className="settings-item__description">{revealed.url}</p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void copyRevealed()}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        )}

        {liveFeeds !== null && liveFeeds.length === 0 && feedError === null && (
          <p className="settings-section__subtitle">No published feeds yet.</p>
        )}

        {liveFeeds?.map((feed) => (
          <div className="settings-item" key={feed.id}>
            <div className="settings-item__info">
              <span className="settings-item__label">{feed.name}</span>
              <p className="settings-item__description">
                {feed.timezone}
                {feed.fromDate !== null || feed.toDate !== null
                  ? ` · ${feed.fromDate ?? "…"} → ${feed.toDate ?? "…"}`
                  : " · all dates"}{" "}
                · created {new Date(feed.createdAt).toLocaleDateString()}
                {feed.rotatedAt !== null
                  ? ` · rotated ${new Date(feed.rotatedAt).toLocaleDateString()}`
                  : ""}
                {feed.expiresAt !== null
                  ? ` · expires ${new Date(feed.expiresAt).toLocaleDateString()}`
                  : ""}
              </p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void rotate(feed.id)}>
              Rotate
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void revoke(feed.id)}>
              Revoke
            </Button>
          </div>
        ))}

        {revokedFeeds !== null && revokedFeeds.length > 0 && (
          <p className="settings-section__subtitle">
            {revokedFeeds.length} revoked feed{revokedFeeds.length === 1 ? "" : "s"} kept
            as history.
          </p>
        )}
      </Card>
    </div>
  );
}
