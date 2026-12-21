"""Two-way relay sync engine for the Notees GTK client.

Mirrors the mobile client's sync contract (``mobile-sync.md ``): the outbox is
drained in chunks of 100 with whole-chunk ack semantics (the server dedupes by
envelope id, so ``saved_ids `` may omit ids that were sent), 401/403 abort the
push so the caller can re-authenticate, other 4xx quarantine the chunk, and
network/5xx/429 failures retry within the same push on the backoff schedule
``[5, 15, 60, 300, 1800] `` seconds (429 honors ``Retry-After `` when present).
Pull pages catch-up from the persisted seq cursor, persisting the cursor after
every page so a mid-page crash only re-fetches the tail; op-id dedupe makes
catch-up/live overlap harmless.

Realtime (WIRE.md): :meth:`start_realtime` subscribes to the workspace's WS
acceleration path. Live ``ops `` apply directly; ops arriving while a catch-up
pull is in flight are buffered and drained when the pull finishes (op-id
dedupe makes the overlap harmless — every envelope applies exactly once). A
fresh ``hello `` after a reconnect advertises ``latest_seq ``/ ``restore_epoch ``:
an epoch change wipes local state (the server was restored from backup), and a
``latest_seq `` ahead of the cursor triggers a normal pull from the cursor.
The socket is only an accelerator — the seq cursor stays the authoritative
recovery mechanism.

E2EE (the ``EnvelopeCrypto `` boundary): the engine CONSTRUCTS with a crypto
provider (E2EE is the only mode — a client without its workspace key fails
loud at open, never drifting a plaintext wire). Push seals a COPY of each
outbox chunk before it hits the wire — outbox rows and the local mirror's
self-apply stay plaintext — and every remote envelope decrypts at the single
apply chokepoint before store validation. Snapshot blobs follow the probe's
``sealed `` declaration: clients decrypt and restore ONLY sealed images; a
plaintext server image is skipped with a counted warning (catch-up replays
the log — restoring the content-empty image would blank the workspace).
Checkpoint publishing (``snapshot_upload_enabled=True``) seals and uploads
the local derived image when the server snapshot lags it (chunked part+commit
above the comfort threshold, single PUT below); it is opt-in by default while
non-canonical exporters are contained, and normal push/pull/realtime sync is
identical either way. A workspace whose key the client cannot resolve never
gets an engine (the UI shows the locked banner) — there is no plaintext
fallback.
"""

from __future__ import annotations

import logging
import math
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol

from notees_gtk.core.api import (
    ApiError,
    HelloInfo,
    NetworkError,
    NoteesClient,
    QuarantinedError,
    RateLimitedError,
    RealtimeClient,
    ServerError,
    SnapshotMeta,
)
from notees_gtk.core.protocol.clock import Clock, Hlc
from notees_gtk.core.protocol.crypto import EpochSealedAsset
from notees_gtk.core.protocol.ids import new_uuid7
from notees_gtk.core.protocol.models import RelayEnvelope, WireEnvelope
from notees_gtk.core.protocol.presence import RemotePresence
from notees_gtk.data.errors import EnvelopeValidationError, StoreError
from notees_gtk.data.store import LocalStore

__all__ = [
    "BACKOFF_SECONDS",
    "OUTBOX_CHUNK_SIZE",
    "SNAPSHOT_CHUNK_THRESHOLD",
    "SNAPSHOT_COMPACT_THRESHOLD",
    "SNAPSHOT_PART_SIZE",
    "SNAPSHOT_SELF_HEAL_BEHIND_OPS",
    "SNAPSHOT_UPLOAD_BODY_LIMIT",
    "EnvelopeCrypto",
    "PrunedRebuildSkippedError",
    "PullResult",
    "PushResult",
    "SnapshotRestoreRefusedError",
    "SyncEngine",
    "is_server_log_complete",
    "snapshot_image_preflight_reason",
]

_log = logging.getLogger(__name__)

#: Pre-flight snapshot-upload body limit (bytes): at or above this the upload
#: is skipped rather than transferred, mirroring the relay's own body cap
#: (the tooling-safe margin, not the relay's 512 MiB route ceiling).
SNAPSHOT_UPLOAD_BODY_LIMIT = 256 * 1024 * 1024

#: Raw-image floor for compacting before an upload (bytes): at or above this
#: the image is VACUUMed before sealing so replay-derived free pages don't
#: ride along.
SNAPSHOT_COMPACT_THRESHOLD = 32 * 1024 * 1024

#: Sealed-image ceiling for the single-PUT path (bytes): above this the
#: upload rides the part+commit multipart flow (the reference client chunks
#: at this comfort threshold).
SNAPSHOT_CHUNK_THRESHOLD = 48 * 1024 * 1024

#: Part size for the chunked upload path (bytes; the WIRE.md part ceiling).
SNAPSHOT_PART_SIZE = 64 * 1024 * 1024

#: Behind-ops threshold for the verified-rebuild self-heal (packages/sync
#: ``SNAPSHOT_SELF_HEAL_BEHIND_OPS`` parity): an upload-gated device whose
#: restored checkpoint trails the log head by more than this replays the full
#: log locally to refresh the checkpoint.
SNAPSHOT_SELF_HEAL_BEHIND_OPS = 10_000


def is_server_log_complete(meta: SnapshotMeta) -> bool:
    """True when the relay log still holds every envelope from seq 1.

    ``packages/sync`` ``isServerLogComplete`` parity: ``prunedEnvelopeCount``
    is authoritative when present; a relay reporting only ``oldestSeq`` falls
    back to ``oldestSeq <= 1``; a legacy relay reporting neither is treated
    as unpruned.
    """
    if meta.pruned_envelope_count is not None:
        return meta.pruned_envelope_count == 0
    if meta.oldest_seq is not None:
        return meta.oldest_seq <= 1
    return True


class PrunedRebuildSkippedError(RuntimeError):
    """A destructive from-0 rebuild was refused because the relay log is pruned."""


class SnapshotRestoreRefusedError(RuntimeError):
    """A snapshot or epoch target was refused BEFORE local state or cursor changed."""

    def __init__(self, message: str, *, up_to_seq: int | None = None) -> None:
        self.up_to_seq = up_to_seq
        super().__init__(message)


SQLITE_MAGIC = b"SQLite format 3\x00"
SQLITE_USER_VERSION_OFFSET = 60


def snapshot_image_preflight_reason(blob: bytes) -> str | None:
    """Return a refusal reason for a decrypted snapshot SQLite image, or None when accepted.

    Rejects non-SQLite blobs and ``PRAGMA user_version = 0`` partial exports
    before any local wipe/adopt; the declared storeSchemaVersion format gate
    layers on top of this container check.
    """
    if len(blob) < 100 or not blob.startswith(SQLITE_MAGIC):
        return "decrypted snapshot blob is not a complete SQLite database image"
    user_version = int.from_bytes(
        blob[SQLITE_USER_VERSION_OFFSET : SQLITE_USER_VERSION_OFFSET + 4], "big"
    )
    if user_version == 0:
        return "snapshot image carries PRAGMA user_version = 0 (no declared canonical store schema)"
    return None


class EnvelopeCrypto(Protocol):
    """The E2EE boundary (the TS ``packages/sync`` ``EnvelopeCrypto`` port).

    The client owns custody and constructs the engine WITH a provider —
    E2EE is the only mode; there is no plaintext fallback. All four
    operations are synchronous — ``cryptography`` has no async surface.
    """

    @property
    def active_epoch(self) -> int: ...

    def encrypt_envelope(self, envelope: RelayEnvelope) -> WireEnvelope: ...
    def decrypt_envelope(self, wire: WireEnvelope) -> RelayEnvelope: ...
    def decrypt_legacy_envelope(self, legacy: dict[str, Any]) -> RelayEnvelope: ...
    def encrypt_bytes(self, data: bytes) -> bytes: ...
    def decrypt_bytes(self, data: bytes, key_epoch: int | None = None) -> bytes: ...
    def seal_asset(self, data: bytes) -> EpochSealedAsset: ...
    def open_asset(self, iv: bytes, blob: bytes, key_epoch: int | None = None) -> bytes: ...


#: Retry backoff schedule (seconds) for network/5xx/429 push failures.
BACKOFF_SECONDS: tuple[float, ...] = (5, 15, 60, 300, 1800)

#: Outbox envelopes submitted per ``POST /batch `` chunk.
OUTBOX_CHUNK_SIZE = 100


def _now_ms() -> int:
    """Return the current wall-clock time in milliseconds."""
    return int(time.time() * 1000)


@dataclass(frozen=True)
class PushResult:
    """Outcome of one :meth:`SyncEngine.push` round.

    Attributes:
        sent: Envelopes acknowledged by the server (whole-chunk acks).
        quarantined: Envelopes parked in quarantine (unretryable 4xx).
    """

    sent: int
    quarantined: int


@dataclass(frozen=True)
class PullResult:
    """Outcome of one :meth:`SyncEngine.pull` round.

    Attributes:
        applied: Envelopes newly applied to the local cache.
        cursor: The seq cursor adopted from the final catch-up page.
    """

    applied: int
    cursor: int


class SyncEngine:
    """Drives push/pull sync between a :class:`LocalStore` and the relay.

    Args:
        client: REST client for the Notees server (or a test fake).
        store: Local SQLite cache and outbox.
        actor_id: Public id of the syncing user; envelopes are stamped with it
            by the producers (Task 5/6), the engine itself is actor-agnostic.
        workspace_id: Workspace to sync.
        clock: Local HLC clock. Every catch-up page merges the newest received
            HLC into it so envelopes stamped after a sync stay causally ahead
            of state the client just pulled; defaults to a fresh clock bound
            to ``actor_id `` (callers that stamp envelopes, e.g. the GTK
            window, should inject their shared instance).
        sleeper: Callable sleeping ``n `` seconds between retries; injectable so
            tests can record the backoff schedule without real delays.
        page_size: Catch-up page size (server clamps to [1, 10,000]).
    """

    def __init__(
        self,
        client: NoteesClient,
        store: LocalStore,
        *,
        actor_id: str,
        workspace_id: str,
        clock: Clock | None = None,
        sleeper: Callable[[float], None] = time.sleep,
        page_size: int = 1000,
        crypto: EnvelopeCrypto,
        snapshot_upload_limit: int = SNAPSHOT_UPLOAD_BODY_LIMIT,
        snapshot_compact_threshold: int = SNAPSHOT_COMPACT_THRESHOLD,
        snapshot_chunk_threshold: int = SNAPSHOT_CHUNK_THRESHOLD,
        snapshot_part_size: int = SNAPSHOT_PART_SIZE,
        snapshot_self_heal_behind_ops: int = SNAPSHOT_SELF_HEAL_BEHIND_OPS,
        snapshot_upload_enabled: bool = False,
        on_key_epoch_rotate: Callable[[int, str], None] | None = None,
        on_diagnostic: Callable[[Exception], None] | None = None,
        on_presence: Callable[[RemotePresence], None] | None = None,
    ) -> None:
        """Initialize the engine binding client, store, and workspace.

        Args:
            crypto: The E2EE provider (a
                :class:`notees_gtk.core.protocol.crypto.WorkspaceKeyCrypto`) —
                a constructor requirement (E2EE is the only mode): push seals
                a COPY of each envelope before it hits the wire and remote
                envelopes decrypt before apply; snapshot blobs seal/decrypt
                at the engine boundary. A workspace whose key the client
                cannot resolve never gets an engine (the UI shows the locked
                banner) — there is no plaintext fallback.
            snapshot_upload_limit: Pre-flight upload cap in bytes — at or
                above it the upload is skipped with a report rather than
                transferred (the relay would 413 it).
            snapshot_compact_threshold: Raw-image floor for VACUUMing before
                an upload.
            snapshot_chunk_threshold: Sealed-image ceiling for the
                single-PUT path; above it the multipart part+commit flow
                rides (the transport always falls back to the single PUT).
            snapshot_part_size: Chunk size for the multipart flow.
            snapshot_upload_enabled: Checkpoint publishing gate. Defaults to
                False until local checkpoint export is canonical; normal push,
                catch-up pull, and realtime sync are unaffected either way.
        """
        self._client = client
        self._store = store
        self._actor_id = actor_id
        self._workspace_id = workspace_id
        self._clock = clock if clock is not None else Clock(device_id=actor_id)
        self._sleeper = sleeper
        self._page_size = page_size
        self._crypto = crypto
        self._store.set_available_subtree_keys(getattr(getattr(crypto, "keyring", None), "subtree_keys", {}))
        self._snapshot_upload_limit = snapshot_upload_limit
        self._snapshot_compact_threshold = snapshot_compact_threshold
        self._snapshot_chunk_threshold = snapshot_chunk_threshold
        self._snapshot_part_size = snapshot_part_size
        self._snapshot_self_heal_behind_ops = snapshot_self_heal_behind_ops
        self._snapshot_upload_enabled = snapshot_upload_enabled
        self._on_key_epoch_rotate = on_key_epoch_rotate
        self._on_diagnostic = on_diagnostic
        self._on_presence = on_presence
        # Content-verification upload gate (packages/sync ``verifiedSeq``
        # parity): the durable ``verified_seq`` watermark advances only as a
        # contiguous local replay; a snapshot restore pins it at 0. The
        # verified-rebuild self-heal is bounded to two runs per session.
        self._snapshot_unverified_reported = False
        self._rebuild_requested = False
        self._rebuild_attempts = 0
        self._pruned_rebuild_reported = False
        # Skip bookkeeping: the up_to_seq of the snapshot we declined (the
        # plaintext server image while keyed — warn counted once per
        # snapshot; reset when a provider is swapped so a later cycle
        # re-warns).
        self._declined_snapshot_seq: int | None = None
        # Count of snapshot restores declined this session (plaintext or
        # refused partial/corrupt images).
        self.skipped_snapshots = 0
        # Hard preflight refusals by snapshot_id (a fresh upload at the same
        # up_to_seq has a new snapshot_id and is re-evaluated): re-raised
        # without re-downloading so callers never fall through to catch-up.
        self._refused_checkpoints: dict[str, SnapshotRestoreRefusedError] = {}
        # Snapshot-upload watermarks and report latches (the TS
        # maybeUploadSnapshot parity): the cursor seq of the last published
        # checkpoint, the max remote HLC seen this session (the coverage
        # watermark the upload declares), and once-per-session reports for
        # the quarantine skip and the never-heals 413.
        self._uploaded_snapshot_seq: int | None = None
        self._received_hlc: Hlc | None = None
        self._snapshot_quarantine_reported = False
        self._snapshot_oversize_reported = False
        # Realtime state (start_realtime/stop_realtime). The lock serializes
        # catch-up pulls (main thread or the WS reader thread after a
        # reconnect hello) with live-ops buffering/application.
        self._realtime: RealtimeClient | None = None
        self._rt_lock = threading.RLock()
        self._rt_buffer: list[tuple[list[WireEnvelope], dict[str, int]]] = []
        self._pull_in_flight = False

    # -------------------------------------------------------------------- E2EE

    @property
    def snapshot_upload_enabled(self) -> bool:
        """Whether this engine publishes local checkpoints (normal sync never depends on it)."""
        return self._snapshot_upload_enabled

    @property
    def crypto(self) -> EnvelopeCrypto:
        """The current E2EE provider (follows key-rotation swaps via ``set_crypto``)."""
        return self._crypto

    def set_crypto(self, crypto: EnvelopeCrypto) -> None:
        """Swap the E2EE provider between rounds (key rotation).

        Synchronous — ``cryptography `` is sync — and safe to call between
        rounds; the next push/pull uses the new provider. The swap clears
        the snapshot-decline marker (a fresh provider re-evaluates the
        declined snapshot).
        """
        self._crypto = crypto
        self._store.set_available_subtree_keys(getattr(getattr(crypto, "keyring", None), "subtree_keys", {}))
        self._declined_snapshot_seq = None
        self._refused_checkpoints.clear()

    def _seal_for_wire(self, chunk: list[RelayEnvelope]) -> list[WireEnvelope]:
        """Encrypt a COPY of the chunk for the wire; the outbox rows and the
        local mirror stay plaintext (the plan's encrypt-a-copy law)."""
        return [self._crypto.encrypt_envelope(env) for env in chunk]

    # ------------------------------------------------------------------- push

    def push(self) -> PushResult:
        """Drain the outbox in chunks of :data:`OUTBOX_CHUNK_SIZE`.

        Whole-chunk ack semantics: once ``submit_batch `` returns (HTTP 200),
        the entire chunk is applied to the local cache and removed from the
        outbox — the server dedupes by envelope id, so ``saved_ids `` may omit
        ids that were sent. 401/403 re-raise so the caller re-authenticates;
        other 4xx quarantine the chunk and the loop continues with the next
        one; network/5xx/429 retry on the backoff schedule, then give up for
        this round leaving the chunk pending.
        """
        sent = 0
        quarantined = 0
        while True:
            pending = self._store.pending_outbox(self._workspace_id, limit=OUTBOX_CHUNK_SIZE)
            if not pending:
                break
            first_key_id = pending[0].key_id
            chunk = [env for env in pending if env.key_id == first_key_id]
            ids = [env.id for env in chunk]
            try:
                delivered = self._submit_with_retry(
                    self._seal_for_wire(chunk),
                    actor_id=chunk[0].actor_id,
                    write_capability=(
                        self._crypto.write_capability_for(first_key_id)
                        if first_key_id is not None and hasattr(self._crypto, "write_capability_for")
                        else None
                    ),
                )
            except QuarantinedError as exc:
                self._store.quarantine_outbox(ids, reason=exc.detail)
                quarantined += len(chunk)
                _log.warning("Quarantined outbox chunk of %d envelopes: %s", len(chunk), exc.detail)
                continue
            if not delivered:
                _log.warning("Giving up on outbox chunk of %d envelopes this round", len(chunk))
                break
            for env in chunk:
                # Our own envelope was already server-accepted at this point;
                # a local mirror apply that violates a guard (a bug, not a
                # sync condition) must not stall the outbox forever.
                try:
                    self._store.apply_remote(env)
                except StoreError as exc:
                    _log.warning("Skipping local apply of %s (%s): %s", env.id, env.op_type, exc)
            self._store.mark_outbox_sent(ids)
            sent += len(chunk)
        return PushResult(sent=sent, quarantined=quarantined)

    def _submit_with_retry(
        self,
        chunk: list[WireEnvelope],
        *,
        actor_id: str | None = None,
        write_capability: str | None = None,
    ) -> bool:
        """Submit one chunk, sleeping :data:`BACKOFF_SECONDS` between attempts.

        Makes at most ``len(BACKOFF_SECONDS) `` attempts per round. Returns
        ``True `` when the batch was accepted; ``False `` when every attempt
        failed transiently (the chunk stays in the outbox for the next round).
        ``RateLimitedError.retry_after `` overrides the schedule slot when
        advertised. Quarantined (4xx) and authentication failures propagate to
        the caller.
        """
        for attempt in range(len(BACKOFF_SECONDS)):
            try:
                if write_capability is not None:
                    self._client.submit_batch(chunk, actor_id=actor_id, write_capability=write_capability)
                else:
                    self._client.submit_batch(chunk, actor_id=actor_id)
                return True
            except (NetworkError, ServerError, RateLimitedError) as exc:
                if attempt == len(BACKOFF_SECONDS) - 1:
                    break
                retry_after = exc.retry_after if isinstance(exc, RateLimitedError) else None
                delay = retry_after if retry_after is not None else BACKOFF_SECONDS[attempt]
                _log.warning("Push attempt %d failed (%s); retrying in %ss", attempt + 1, exc.detail, delay)
                self._sleeper(delay)
        return False

    # ------------------------------------------------------------------- pull

    def pull(self, *, ignore_snapshot: bool = False, replaying_history: bool = False) -> PullResult:
        """Page catch-up from the stored cursor and apply every envelope.

        The cursor is persisted after every page, so a mid-page crash only
        re-fetches the tail (op-id dedupe covers the overlap). The local HLC
        clock merges the newest envelope HLC of every page so subsequently
        stamped envelopes stay causally ahead of pulled state. The final
        page's ``next_after_seq `` covers the tail and is adopted as the
        stored cursor; a page reporting no cursor progress breaks the loop
        instead of spinning on a misbehaving server.

        A ``restore_epoch `` change on a catch-up response means the server was
        restored from backup: local state is wiped, the epoch re-persisted,
        and the pull restarts from seq 0. Envelopes whose application violates
        a store guard (a cycle close, a move guard, ...) are logged and
        skipped — one bad envelope must not stall the whole pull; its dedupe
        record rolled back with the throw, so a retry after a wipe can still
        apply it. Pulls are serialized with the realtime stream and any
        buffered live ops are drained afterwards (op-id dedupe makes the
        overlap harmless).

        ``verified_seq `` advances with ``cursor_seq `` only as a contiguous
        extension of an already-verified base (``@notees/sync `` ``verifiedSeq ``
        parity): a snapshot restore leaves it at 0 until a full local replay
        (an epoch wipe or a verified rebuild) re-verifies the head.
        """
        applied = 0
        with self._rt_lock:
            self._pull_in_flight = True
            try:
                after = self._store.cursor(self._workspace_id)
                try:
                    meta = self._client.snapshot_probe(self._workspace_id)
                except ApiError:
                    meta = None  # best-effort probe: normal catch-up still runs; legacy import retries next pull
                stored_epoch = self._store.stored_restore_epoch(self._workspace_id)
                if meta is not None and meta.restore_epoch != stored_epoch:
                    _log.warning(
                        "Server restore_epoch changed %s → %s; wiping local state",
                        stored_epoch,
                        meta.restore_epoch,
                    )
                    self._store.wipe_derived(self._workspace_id, keep_outbox=True)
                    self._store.set_restore_epoch(self._workspace_id, meta.restore_epoch)
                    after = 0
                    replaying_history = True
                if meta is not None and meta.latest_seq is not None and meta.latest_seq < after:
                    raise RuntimeError(
                        f"relay log head (seq {meta.latest_seq}) is behind this device's cursor (seq {after}) "
                        "with restore_epoch unchanged — the relay log was rewound without bumping restore_epoch; "
                        "refusing to report a false sync"
                    )
                if self._store.rebuild_pending(self._workspace_id) and meta is not None and not is_server_log_complete(meta):
                    self._store.set_rebuild_pending(self._workspace_id, False)
                    self._rebuild_requested = False
                    self._report_pruned_rebuild_skipped(meta)
                replaying = replaying_history or self._store.rebuild_pending(self._workspace_id)
                legacy_max = (meta.legacy_max_seq or 0) if meta is not None else 0
                if meta is not None and (meta.legacy_envelope_count or 0) > 0 and legacy_max > after:
                    _log.info("Importing archived pre-v4 envelopes up to seq %d", legacy_max)
                    while True:
                        legacy_page = self._client.catch_up_legacy(
                            self._workspace_id, after_seq=after, limit=self._page_size
                        )
                        for entry in legacy_page.envelopes:
                            raw = entry.model_dump(mode="json", by_alias=True, exclude={"seq"})
                            applied += self._apply_guarded(self._crypto.decrypt_legacy_envelope(raw))
                        if legacy_page.next_after_seq is not None and legacy_page.next_after_seq > after:
                            page_start = after
                            after = legacy_page.next_after_seq
                            self._store.set_cursor(self._workspace_id, after)
                            if self._store.verified_seq(self._workspace_id) >= page_start:
                                self._store.set_verified_seq(self._workspace_id, after)
                        if not legacy_page.has_more or legacy_page.next_after_seq is None:
                            break
                while True:
                    page = self._client.catch_up(self._workspace_id, after_seq=after, limit=self._page_size)
                    stored_epoch = self._store.stored_restore_epoch(self._workspace_id)
                    if page.restore_epoch != stored_epoch:
                        _log.warning(
                            "Server restore_epoch changed %s → %s during catch-up; wiping local state",
                            stored_epoch,
                            page.restore_epoch,
                        )
                        self._store.wipe_derived(self._workspace_id, keep_outbox=True)
                        self._store.set_restore_epoch(self._workspace_id, page.restore_epoch)
                        after = 0
                        replaying = True
                        continue  # The page came from an obsolete epoch; re-fetch from seq 0.
                    opened_page = [self._open(env) for env in page.envelopes]
                    for env in opened_page:
                        applied += self._apply_guarded(env)
                    if opened_page:
                        newest = max(opened_page, key=lambda env: (env.hlc.physical, env.hlc.logical)).hlc
                        self._clock.update(newest, _now_ms())
                        if self._received_hlc is None or (newest.physical, newest.logical) > (
                            self._received_hlc.physical,
                            self._received_hlc.logical,
                        ):
                            self._received_hlc = newest
                    if page.next_after_seq is not None:
                        if page.next_after_seq <= after:
                            _log.warning(
                                "Catch-up made no progress (next_after_seq=%s after seq %s); aborting pull",
                                page.next_after_seq,
                                after,
                            )
                            break
                        page_start = after
                        after = page.next_after_seq
                        self._store.set_cursor(self._workspace_id, after)
                        if self._store.verified_seq(self._workspace_id) >= page_start:
                            self._store.set_verified_seq(self._workspace_id, after)
                    if not page.has_more or page.next_after_seq is None:
                        break
                # An epoch-wipe / verified-rebuild replay that applied every
                # surviving envelope with zero quarantines re-verified the head
                # (the TS epoch-resync checkpoint-refresh refinement).
                if (
                    replaying
                    and self._store.verified_seq(self._workspace_id) < after
                    and self._store.quarantined_outbox_count() == 0
                ):
                    self._store.set_verified_seq(self._workspace_id, after)
                if self._store.rebuild_pending(self._workspace_id) and self._store.verified_seq(self._workspace_id) >= after:
                    self._store.set_rebuild_pending(self._workspace_id, False)
            finally:
                self._pull_in_flight = False
            applied += self._drain_rt_buffer_locked()
            self._maybe_upload_snapshot(meta)
        if self._rebuild_requested:
            self.run_verified_rebuild()
        return PullResult(applied=applied, cursor=self._store.cursor(self._workspace_id))

    def _open(self, env: WireEnvelope | RelayEnvelope) -> RelayEnvelope:
        """Open a sealed v4 wire envelope (already-open local envelopes pass through)."""
        return self._crypto.decrypt_envelope(env) if isinstance(env, WireEnvelope) else env

    def _apply_guarded(self, env: WireEnvelope | RelayEnvelope) -> int:
        """Apply one envelope; halt fail-loud on envelope validation errors.

        Unknown op types and strict payload schema failures raise rather than
        skip past them; other semantic guard violations are logged and skipped.

        The single remote-apply chokepoint (catch-up pages, live frames, the
        realtime buffer all route here): a wire envelope decrypts BEFORE
        ``store.apply_remote ``. A decryption failure raises — real corruption, fail loud.
        """
        env = self._open(env)
        if env.op_type == "workspace.key.rotate" and self._on_key_epoch_rotate is not None:
            new_epoch = int(env.payload["newEpoch"])
            if new_epoch > self._crypto.active_epoch:
                self._on_key_epoch_rotate(new_epoch, str(env.payload["reason"]))
        try:
            return 1 if self._store.apply_remote(env) else 0
        except EnvelopeValidationError:
            # Invalid payload schema or unknown op type: halt pull fail-loud
            # before the page cursor advances over the envelope.
            raise
        except StoreError as exc:
            _log.warning("Skipping envelope %s (%s): %s", env.id, env.op_type, exc)
            return 0

    def sync(self) -> None:
        """Run one full sync round: push then pull."""
        self.push()
        self.pull()

    # -------------------------------------------------------------- realtime

    @property
    def realtime_latest_seq(self) -> int | None:
        """Highest server seq advertised by the last realtime hello (None when stopped)."""
        return self._realtime.latest_seq if self._realtime is not None else None

    @property
    def realtime_restore_epoch(self) -> int | None:
        """Restore epoch advertised by the last realtime hello (None when stopped)."""
        return self._realtime.restore_epoch if self._realtime is not None else None

    def start_realtime(self) -> None:
        """Subscribe to the workspace's WS acceleration path (idempotent).

        Runs until :meth:`stop_realtime`; reconnects after abnormal closes on
        the client's backoff schedule.
        """
        if self._realtime is not None:
            return
        self._realtime = RealtimeClient(
            self._client,
            self._workspace_id,
            on_hello=self._on_rt_hello,
            on_ops=self._on_rt_ops,
            on_ack=lambda saved_ids: _log.info("Realtime batch acked (%d ids)", len(saved_ids)),
            on_presence=self._on_rt_presence,
            on_error=lambda error: _log.warning("Realtime: %s", error),
        )
        self._realtime.start()

    def send_presence(
        self,
        *,
        node_id: str | None,
        anchor: int | None = None,
        head: int | None = None,
        typing: bool | None = None,
        device_id: str | None = None,
    ) -> bool:
        """Publish ephemeral caret state when realtime is connected."""
        if self._realtime is None:
            return False
        return self._realtime.send_presence(node_id=node_id, anchor=anchor, head=head, typing=typing, device_id=device_id)

    def _on_rt_presence(self, presence: RemotePresence) -> None:
        if self._on_presence is not None:
            self._on_presence(presence)

    def stop_realtime(self) -> None:
        """Unsubscribe and drain: clean close (code 1000), no reconnect."""
        realtime = self._realtime
        if realtime is None:
            return
        self._realtime = None
        realtime.stop()
        with self._rt_lock:
            self._rt_buffer.clear()

    def _on_rt_hello(self, info: HelloInfo) -> None:
        """Fresh handshake (initial connect or reconnect).

        A ``restore_epoch `` change means the server was restored from backup:
        wipe local state and re-persist the epoch. When the advertised
        ``latest_seq `` is ahead of the cursor, run the normal pull from the
        cursor (idempotent overlap with anything buffered); otherwise drain
        the buffer directly. Runs on the WS reader thread; the pull is
        serialized with any in-flight pull via ``_rt_lock ``.
        """
        if info.restore_epoch != self._store.stored_restore_epoch(self._workspace_id):
            stored = self._store.stored_restore_epoch(self._workspace_id)
            _log.warning("Realtime restore_epoch changed %s → %s; wiping local state", stored, info.restore_epoch)
            self._store.wipe(self._workspace_id)
            self._store.set_restore_epoch(self._workspace_id, info.restore_epoch)
        if info.latest_seq > self._store.cursor(self._workspace_id):
            self.pull()
        else:
            with self._rt_lock:
                self._drain_rt_buffer_locked()

    def _on_rt_ops(self, envelopes: list[WireEnvelope], seqs: dict[str, int]) -> None:
        """Live batch broadcast.

        Applies directly unless a catch-up pull is in flight — the consumer
        buffers while catching up and relies on op-id dedupe, so an envelope
        that rode both paths applies exactly once (WIRE.md overlap
        discipline). The socket is an accelerator: the seq cursor stays
        authoritative, so live ops deliberately do NOT advance it.
        """
        with self._rt_lock:
            if self._pull_in_flight:
                self._rt_buffer.append((envelopes, seqs))
                return
            for env in envelopes:
                self._apply_guarded(env)
            self._advance_verified_from_frame_locked(envelopes, seqs)

    def _advance_verified_from_frame_locked(self, envelopes: list[WireEnvelope], seqs: dict[str, int]) -> None:
        """Advance ``verified_seq `` on a contiguous WS frame (capped at the cursor).

        A restored device sits at ``verified_seq = 0`` while live frames start
        far above it, so a gap never verifies unapplied history; a contiguous
        frame only verifies up to the already-caught-up cursor.
        """
        cursor = self._store.cursor(self._workspace_id)
        verified = self._store.verified_seq(self._workspace_id)
        frame_seqs = [seqs[env.id] for env in envelopes if env.id in seqs]
        if not frame_seqs:
            return
        min_seq, max_seq = min(frame_seqs), min(max(frame_seqs), cursor)
        if min_seq <= verified + 1 and verified < max_seq:
            self._store.set_verified_seq(self._workspace_id, max_seq)

    def _drain_rt_buffer_locked(self) -> int:
        """Apply every buffered live frame (caller holds ``_rt_lock ``).

        Returns the number of envelopes newly applied; dedupe hits (the pull
        already applied the envelope) count as 0.
        """
        applied = 0
        while self._rt_buffer:
            envelopes, seqs = self._rt_buffer.pop(0)
            for env in envelopes:
                applied += self._apply_guarded(env)
            self._advance_verified_from_frame_locked(envelopes, seqs)
        return applied

    # --------------------------------------------------------------- snapshot

    def maybe_restore_snapshot(self) -> bool:
        """Probe the server and restore a newer sealed snapshot when worthwhile.

        Fail-closed rules:
        - A ``restore_epoch`` change never wipes local state before the new
          epoch's checkpoint blob is downloaded, decrypted, preflighted, and
          transactionally restored — or, when no sealed checkpoint exists, the
          log is complete (otherwise raises without wiping).
        - Decrypted images failing SQLite magic or ``user_version = 0``
          preflight raise ``SnapshotRestoreRefusedError`` without touching
          local store, cursor, or outbox — and never fall through to catch-up.
        - ``sealed=False`` on an encrypted workspace is declined with a counted
          warning and cursor left put when the log is complete (catch-up from
          the durable cursor covers the prefix); on a pruned log it refuses
          loudly rather than risk skipping pruned envelopes.
        """
        meta = self._client.snapshot_probe(self._workspace_id)
        stored_epoch = self._store.stored_restore_epoch(self._workspace_id)
        epoch_changed = meta.restore_epoch != stored_epoch

        if epoch_changed:
            has_usable_sealed = meta.has_snapshot and meta.sealed and (meta.up_to_seq or 0) > 0
            if not is_server_log_complete(meta) and not has_usable_sealed:
                raise SnapshotRestoreRefusedError(
                    f"relay restore_epoch changed to {meta.restore_epoch} on a pruned log "
                    "without a sealed checkpoint — refusing to wipe local store; "
                    "local store and outbox left intact"
                )
            if not meta.has_snapshot:
                _log.warning("Server restore_epoch changed %s → %s; wiping derived state (outbox preserved)", stored_epoch, meta.restore_epoch)
                self._store.wipe_derived(self._workspace_id, keep_outbox=True)
                self._store.set_restore_epoch(self._workspace_id, meta.restore_epoch)
                return False
        elif self._store.rebuild_pending(self._workspace_id):
            if not is_server_log_complete(meta):
                self._store.set_rebuild_pending(self._workspace_id, False)
                self._rebuild_requested = False
                self._report_pruned_rebuild_skipped(meta)
            else:
                # A crash mid-heal resumes the from-0 replay; restoring the
                # checkpoint here would discard the partial replay and re-pin
                # verified_seq at 0.
                return False

        if not meta.has_snapshot:
            return False
        up_to_seq = meta.up_to_seq if meta.up_to_seq is not None else 0
        current_cursor = 0 if epoch_changed else self._store.cursor(self._workspace_id)
        if not epoch_changed and up_to_seq <= current_cursor:
            return False
        if epoch_changed and not meta.sealed:
            # Guarded above on pruned logs: log is complete, so a from-seq-0
            # wipe + pull after returning False rebuilds every envelope.
            self._store.wipe_derived(self._workspace_id, keep_outbox=True)
            self._store.set_restore_epoch(self._workspace_id, meta.restore_epoch)
            return False
        refusal_key = meta.snapshot_id or f"seq:{up_to_seq}"
        if refusal_key in self._refused_checkpoints:
            raise self._refused_checkpoints[refusal_key]
        if not epoch_changed and self._declined_snapshot_seq == up_to_seq:
            return False  # plaintext snapshot already declined — no re-download

        blob = self._client.snapshot_data(self._workspace_id)
        if not meta.sealed:
            if not is_server_log_complete(meta):
                error = SnapshotRestoreRefusedError(
                    f"relay snapshot up to seq {up_to_seq} is plaintext (sealed=false) on a pruned relay log "
                    "— refusing to skip into a partial catch-up; local store and cursor left unchanged",
                    up_to_seq=up_to_seq,
                )
                self._refused_checkpoints[refusal_key] = error
                self.skipped_snapshots += 1
                raise error
            self.skipped_snapshots += 1
            self._declined_snapshot_seq = up_to_seq
            _log.warning(
                "server snapshot is plaintext for an encrypted workspace (%d bytes, up to seq %d) — replaying the log instead; the image derives from a store that skips sealed envelopes",
                len(blob),
                up_to_seq,
            )
            return False
        plain = self._crypto.decrypt_bytes(blob, meta.key_epoch)
        refusal = snapshot_image_preflight_reason(plain)
        if refusal is None:
            if self._store.restore_snapshot(plain, workspace_id=self._workspace_id):
                if epoch_changed:
                    self._store.reset_sync_bookkeeping(self._workspace_id)
                    self._store.set_restore_epoch(self._workspace_id, meta.restore_epoch)
                self._store.set_cursor(self._workspace_id, up_to_seq)
                # The restored image is upstream trust: content stays unverified until
                # the log is replayed locally (the upload gate in _maybe_upload_snapshot).
                self._store.set_verified_seq(self._workspace_id, 0)
                _log.info("Restored snapshot up to seq %d", up_to_seq)
                return True
            refusal = "snapshot image failed schema or workspace mapping validation"

        error = SnapshotRestoreRefusedError(
            f"relay snapshot up to seq {up_to_seq} refused: {refusal} — "
            "local store, cursor, and outbox left unchanged",
            up_to_seq=up_to_seq,
        )
        self._refused_checkpoints[refusal_key] = error
        self.skipped_snapshots += 1
        raise error


    # ---------------------------------------------------------- snapshot upload

    def _maybe_upload_snapshot(self, meta: SnapshotMeta | None = None) -> None:
        """Publish the local derived image when enabled and when the server snapshot lags it.

        No-op by default while ``snapshot_upload_enabled`` is False — normal
        pull/catch-up/watermarks run identically with publishing disabled.
        (the TS ``maybeUploadSnapshot `` port — best-effort, runs at the end
        of every pull).

        Watermarks: the local cursor must be ahead of both the server's
        snapshot coverage (``meta.up_to_seq ``) and the checkpoint this
        session already uploaded. Engines BUFFER a copy of the image
        (:meth:`LocalStore.snapshot_image`), VACUUM it past the compact
        threshold, seal it, and declare ``sealed=1 `` — above the chunk
        threshold the upload rides the multipart part+commit flow, below it
        the single PUT (the transport falls back automatically). A projection
        carrying quarantined ops never uploads (the poisoned-snapshot lineage
        ruling), and an image at/over the body limit is skipped — the 413 it
        would draw never heals, so it is reported ONCE per session. No
        failure here ever fails the sync round.
        """
        if not self._snapshot_upload_enabled:
            return
        if self._store.quarantined_outbox_count() > 0:
            if not self._snapshot_quarantine_reported:
                self._snapshot_quarantine_reported = True
                _log.error(
                    "Snapshot upload skipped: the local projection carries quarantined envelopes — "
                    "uploading would spread the divergence. Wipe the local store to rehydrate cleanly; "
                    "the upload resumes once the quarantine table is empty.",
                )
            return
        if meta is None:
            try:
                meta = self._client.snapshot_probe(self._workspace_id)
            except ApiError as exc:
                _log.info("Snapshot upload skipped: probe failed (%s)", exc.detail)
                return
        cursor = self._store.cursor(self._workspace_id)
        # Content-verification invariant (@notees/sync verifiedSeq parity):
        # only locally replayed content may become a bootstrap checkpoint; a
        # device that restored from a snapshot (verified_seq < cursor) may
        # re-poison every fresh restore if it re-uploads upstream-trust bytes.
        if self._store.verified_seq(self._workspace_id) < cursor:
            self._maybe_schedule_verified_rebuild(meta)
            return
        newer_than_server = not meta.has_snapshot or cursor > (meta.up_to_seq or 0)
        newer_than_uploaded = self._uploaded_snapshot_seq is None or cursor > self._uploaded_snapshot_seq
        if not (newer_than_server and newer_than_uploaded):
            return
        key_epoch = self._crypto.active_epoch
        try:
            # Buffer + seal: the image is sealed before any size decision.
            image = self._store.snapshot_image(self._workspace_id)
            if len(image) >= self._snapshot_compact_threshold:
                self._store.compact()
                image = self._store.snapshot_image(self._workspace_id)
            sealed = self._crypto.encrypt_bytes(image)
            if len(sealed) >= self._snapshot_upload_limit:
                self._report_oversize_upload(len(sealed))
                return
            if len(sealed) > self._snapshot_chunk_threshold:
                upload_id = new_uuid7()
                part_count = math.ceil(len(sealed) / self._snapshot_part_size)
                for index in range(part_count):
                    start = index * self._snapshot_part_size
                    self._client.upload_snapshot_part(
                        self._workspace_id, upload_id, index, sealed[start : start + self._snapshot_part_size]
                    )
                self._client.commit_snapshot(
                    self._workspace_id, upload_id, parts=part_count, up_to_seq=cursor, key_epoch=key_epoch
                )
            else:
                self._client.upload_snapshot(self._workspace_id, sealed, up_to_seq=cursor, key_epoch=key_epoch)
        except ApiError as exc:
            # Best-effort: a failed upload must not fail sync. The one error
            # that never heals — the relay's body cap (413) — is surfaced
            # once per session; anything else is a single quiet log line.
            if exc.status == 413:
                self._report_oversize_upload(None, error=exc)
            else:
                _log.info("Snapshot upload failed (best-effort): %s", exc.detail)
            return
        self._uploaded_snapshot_seq = cursor
        self._snapshot_oversize_reported = False
        self._snapshot_quarantine_reported = False
        self._snapshot_unverified_reported = False

    def _maybe_schedule_verified_rebuild(self, meta: SnapshotMeta) -> None:
        """The upload gate's self-heal scheduler (TS ``maybeScheduleVerifiedRebuild``)."""
        behind = self._store.cursor(self._workspace_id) - (meta.up_to_seq or 0)
        if behind > self._snapshot_self_heal_behind_ops and self._rebuild_attempts < 2:
            if not is_server_log_complete(meta):
                self._report_pruned_rebuild_skipped(meta)
                return
            if not self._rebuild_requested:
                self._rebuild_requested = True
                _log.warning(
                    "Server snapshot is %d ops behind and this device restored from a snapshot (upload-gated) — "
                    "scheduling a verified rebuild (local wipe + full log replay) to refresh the checkpoint",
                    behind,
                )
            return
        if not self._snapshot_unverified_reported:
            self._snapshot_unverified_reported = True
            _log.warning(
                "Snapshot upload skipped: store content verified through seq %d but the cursor is at %d "
                "(restored from a snapshot — upstream trust); upload resumes after a full local replay",
                self._store.verified_seq(self._workspace_id),
                self._store.cursor(self._workspace_id),
            )

    def _pruned_rebuild_error(self, meta: SnapshotMeta) -> PrunedRebuildSkippedError:
        detail = (
            f"{meta.pruned_envelope_count} pruned envelope(s), oldest surviving seq {meta.oldest_seq or 'none'}"
            if meta.pruned_envelope_count is not None
            else f"oldest surviving seq {meta.oldest_seq or 'none'}"
        )
        return PrunedRebuildSkippedError(
            f"verified rebuild skipped: the server log is pruned ({detail}), so replaying from seq 0 "
            "cannot rebuild pre-prune state. The local store and restored snapshot were left intact "
            "(snapshot + tail replay); a full-log rebuild requires an unpruned log."
        )

    def _report_pruned_rebuild_skipped(self, meta: SnapshotMeta) -> None:
        if self._pruned_rebuild_reported:
            return
        self._pruned_rebuild_reported = True
        error = self._pruned_rebuild_error(meta)
        if self._on_diagnostic is not None:
            self._on_diagnostic(error)
        else:
            _log.warning("%s", error)

    def rebuild_from_server(self) -> None:
        """Manual verified rebuild: wipe the projection and replay the log from seq 0."""
        self.run_verified_rebuild(manual=True)

    def run_verified_rebuild(self, *, manual: bool = False) -> None:
        """Wipe the projection, replay from seq 0 with the snapshot ignored, and re-push parked ops.

        Mirrors ``@notees/sync`` ``runVerifiedRebuild``: fails closed BEFORE
        the wipe when the relay log is pruned, keeps pending outbox envelopes
        across the wipe, and holds ``rebuild_pending`` until ``verified_seq``
        catches the cursor so a crash mid-heal never restores the stale
        checkpoint over the partial replay.
        """
        self._rebuild_requested = False
        meta = self._client.snapshot_probe(self._workspace_id)
        if meta.restore_epoch == self._store.stored_restore_epoch(self._workspace_id) and not is_server_log_complete(meta):
            if self._store.rebuild_pending(self._workspace_id):
                self._store.set_rebuild_pending(self._workspace_id, False)
            error = self._pruned_rebuild_error(meta)
            if manual:
                raise error
            self._report_pruned_rebuild_skipped(meta)
            return
        self._rebuild_attempts += 1
        with self._rt_lock:
            self._store.wipe_derived(self._workspace_id, keep_outbox=True)
            self._store.set_cursor(self._workspace_id, 0)
            self._store.set_verified_seq(self._workspace_id, 0)
            self._store.set_rebuild_pending(self._workspace_id, True)
            try:
                self.pull(ignore_snapshot=True, replaying_history=True)
            finally:
                if self._store.verified_seq(self._workspace_id) >= self._store.cursor(self._workspace_id):
                    self._store.set_rebuild_pending(self._workspace_id, False)
            if self._store.pending_outbox_count(self._workspace_id) > 0:
                self.push()
                self.pull()

    def _report_oversize_upload(self, size: int | None, *, error: ApiError | None = None) -> None:
        """The never-heals 413 latch: reported ONCE per session, loudly."""
        if self._snapshot_oversize_reported:
            return
        self._snapshot_oversize_reported = True
        size_text = f" ({size} bytes)" if size is not None else ""
        message = (
            f"snapshot upload skipped{size_text}: the projection meets the relay's body cap — uploading "
            "would be rejected. A server-side snapshot covers restore; the client upload stays skipped "
            "this session."
        )
        if error is not None:
            _log.error("%s (%s)", message, error.detail)
        else:
            _log.error("%s", message)
