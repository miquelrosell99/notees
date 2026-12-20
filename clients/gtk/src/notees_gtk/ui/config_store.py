"""Persistence for :class:`ClientConfig` and the per-install device id.

Simple JSON under the XDG config directory (``~/.config/notees-gtk/`` by
default) — no new dependencies. Pure module (no GTK imports) so it stays
importable and testable on headless machines.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from notees_gtk.config import ClientConfig
from notees_gtk.core.api.client import DEFAULT_CARDS_ALGORITHM, CardsAlgorithm
from notees_gtk.core.protocol.ids import new_uuid7

__all__ = [
    "APP_DIR_NAME",
    "DEFAULT_SERVER_URL",
    "GTK_ACTOR_ID",
    "config_dir",
    "data_dir",
    "default_config",
    "ensure_device_id",
    "load_actor_id",
    "load_api_key",
    "load_cards_algorithm",
    "load_config",
    "load_graph_color_groups",
    "load_tasks_section",
    "load_view_preferences",
    "load_favorites",
    "load_recents",
    "is_workspace_fingerprint_verified",
    "save_actor_id",
    "save_api_key",
    "save_cards_algorithm",
    "save_config",
    "save_graph_color_groups",
    "save_tasks_section",
    "save_view_preferences",
    "save_favorites",
    "save_recents",
    "set_workspace_fingerprint_verified",
]

#: Directory name used under ``$XDG_CONFIG_HOME`` / ``$XDG_DATA_HOME``.
APP_DIR_NAME = "notees-gtk"

#: Default server offered by the login form.
DEFAULT_SERVER_URL = "http://localhost:8001"

#: Envelope actor id for this client — the fixed system-actor block
#: (``01920000-0000-7000-8000-…``): a1 is the web frontend's default actor,
#: a2..a5 are server-side migration actors; a6 is the GTK client.
GTK_ACTOR_ID = "01920000-0000-7000-8000-0000000000a6"

_CONFIG_FILE_NAME = "config.json"
_DEVICE_FILE_NAME = "device_id"


def config_dir() -> Path:
    """Return the client config directory, honoring ``XDG_CONFIG_HOME``."""
    base = os.environ.get("XDG_CONFIG_HOME")
    root = Path(base) if base else Path.home() / ".config"
    return root / APP_DIR_NAME


def data_dir() -> Path:
    """Return the default client data directory, honoring ``XDG_DATA_HOME``."""
    base = os.environ.get("XDG_DATA_HOME")
    root = Path(base) if base else Path.home() / ".local" / "share"
    return root / APP_DIR_NAME


def default_config() -> ClientConfig:
    """Return the config used when nothing has been persisted yet."""
    return ClientConfig(server_url=DEFAULT_SERVER_URL, data_dir=data_dir())


def _read_raw() -> dict[str, Any]:
    """Read the config JSON object; ``{}`` when missing or malformed."""
    try:
        raw = json.loads((config_dir() / _CONFIG_FILE_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


def _write_raw(payload: dict[str, Any]) -> None:
    directory = config_dir()
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / _CONFIG_FILE_NAME
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    # The file carries the bearer token — never leave it group/world-readable.
    os.chmod(path, 0o600)


def load_config() -> ClientConfig:
    """Load the persisted config, falling back to defaults when unreadable."""
    raw = _read_raw()
    fallback = default_config()
    server_url = raw.get("server_url")
    token = raw.get("token")
    api_key = raw.get("api_key")
    stored_data_dir = raw.get("data_dir")
    return ClientConfig(
        server_url=server_url if isinstance(server_url, str) and server_url else fallback.server_url,
        data_dir=Path(stored_data_dir) if isinstance(stored_data_dir, str) and stored_data_dir else fallback.data_dir,
        token=token if isinstance(token, str) and token else None,
        api_key=api_key if isinstance(api_key, str) and api_key else None,
    )


def save_config(config: ClientConfig) -> None:
    """Persist ``config``, preserving keys written by other helpers."""
    raw = _read_raw()
    raw.update(
        {
            "server_url": config.server_url,
            "data_dir": str(config.data_dir),
            "token": config.token,
            "api_key": config.api_key,
        }
    )
    _write_raw(raw)


def save_actor_id(actor_id: str) -> None:
    """Persist the envelope ``actor_id`` this install stamps envelopes with."""
    raw = _read_raw()
    raw["actor_id"] = actor_id
    _write_raw(raw)


def load_actor_id() -> str | None:
    """Return the persisted actor id, or ``None`` when unknown."""
    value = _read_raw().get("actor_id")
    return value if isinstance(value, str) and value else None


def save_api_key(api_key: str) -> None:
    """Persist the single-user API key used for v2 relay auth (``X-API-Key``).

    The config file is written owner-only (0600) by :func:`_write_raw`; the
    key is a secret and must never leave that protection.
    """
    raw = _read_raw()
    raw["api_key"] = api_key
    _write_raw(raw)


def load_api_key() -> str | None:
    """Return the persisted API key, or ``None`` when unconfigured."""
    value = _read_raw().get("api_key")
    return value if isinstance(value, str) and value else None


def load_cards_algorithm() -> CardsAlgorithm:
    """Read the device-cached memorization-cards scheduler (the prefs.ts
    ``readDevicePrefScalar`` port): a missing or garbled key is the
    ``"fsrs"`` default — the honest offline answer when the prefs store
    cannot be reached."""
    value = _read_raw().get("cards_algorithm")
    return value if value in ("sm2", "fsrs") else DEFAULT_CARDS_ALGORITHM


def load_graph_color_groups(workspace_id: str) -> list[dict[str, Any]]:
    """The device-cached graph color groups for one workspace (the same
    device-cache idiom): rows are opaque dicts — the ``core.graph``
    migration validates them at load. A missing or garbled key reads as no
    groups; malformed rows are dropped (the honest-cache posture — a row
    that is not an object has no recoverable content)."""
    value = _read_raw().get("graph_color_groups")
    if not isinstance(value, dict):
        return []
    rows = value.get(workspace_id)
    if not isinstance(rows, list):
        return []
    return [row for row in rows if isinstance(row, dict)]


def save_graph_color_groups(workspace_id: str, groups: list[dict[str, Any]]) -> None:
    """Persist one workspace's color groups in the device cache, preserving
    every other workspace's rows.

    Raises:
        ValueError: a row is not a JSON object — fail loud, never cache a
            shape the at-load migration could not read back.
    """
    if any(not isinstance(group, dict) for group in groups):
        raise ValueError("color groups must be a list of JSON objects")
    raw = _read_raw()
    value = raw.get("graph_color_groups")
    if not isinstance(value, dict):
        value = {}
    value[workspace_id] = groups
    raw["graph_color_groups"] = value
    _write_raw(raw)


def is_workspace_fingerprint_verified(server_url: str, user_id: str, fingerprint: str) -> bool:
    """Return whether this exact public fingerprint was explicitly verified."""
    verified = _read_raw().get("verified_fingerprints")
    if not isinstance(verified, dict):
        return False
    account = verified.get(server_url.rstrip("/"))
    return isinstance(account, dict) and account.get(user_id) == fingerprint


def set_workspace_fingerprint_verified(server_url: str, user_id: str, fingerprint: str) -> None:
    """Pin an explicitly compared public fingerprint for this account."""
    raw = _read_raw()
    verified = raw.get("verified_fingerprints")
    if not isinstance(verified, dict):
        verified = {}
    account = verified.get(server_url.rstrip("/"))
    if not isinstance(account, dict):
        account = {}
    account[user_id] = fingerprint
    verified[server_url.rstrip("/")] = account
    raw["verified_fingerprints"] = verified
    _write_raw(raw)


def save_cards_algorithm(value: CardsAlgorithm) -> None:
    """Persist the device-cached scheduler scalar beside the actor id.

    Raises:
        ValueError: ``value`` is not ``"sm2"``/``"fsrs"`` — fail loud, never
            cache a value the prefs grammar would reject.
    """
    if value not in ("sm2", "fsrs"):
        raise ValueError(f"cards algorithm must be 'sm2' or 'fsrs', got {value!r}")
    raw = _read_raw()
    raw["cards_algorithm"] = value
    _write_raw(raw)


def load_tasks_section() -> str:
    """The device-local Tasks-hub scope selection (the web's
    ``tasksHubSection`` device key): a section id or ``project:<id>``,
    ``"today"`` when never persisted — the fresh-device default. The value
    is opaque here; the hub sanitizes stale keys against the live model."""
    value = _read_raw().get("tasks_section")
    return value if isinstance(value, str) and value else "today"


def save_tasks_section(value: str) -> None:
    """Persist the Tasks-hub scope selection (device state, never an op)."""
    raw = _read_raw()
    raw["tasks_section"] = value
    _write_raw(raw)


def load_view_preferences(page_id: str) -> tuple[str, bool]:
    """Read one page's validated view mode and independent condensed layer."""
    pages = _read_raw().get("view_preferences")
    record = pages.get(page_id) if isinstance(pages, dict) else None
    if not isinstance(record, dict):
        return "outline", False
    mode = record.get("mode")
    return mode if mode in {"outline", "prose", "cards", "table"} else "outline", record.get("condensed") is True


def save_view_preferences(page_id: str, mode: str, condensed: bool) -> None:
    """Persist one page's view transform as device-local state, never an op."""
    if mode not in {"outline", "prose", "cards", "table"}:
        raise ValueError(f"unknown editor view mode {mode!r}")
    raw = _read_raw()
    pages = raw.get("view_preferences")
    if not isinstance(pages, dict):
        pages = {}
    pages[page_id] = {"mode": mode, "condensed": condensed}
    raw["view_preferences"] = pages
    _write_raw(raw)


def load_favorites() -> tuple[str, ...]:
    """Read device-cached favorite node ids for the honest offline answer."""
    value = _read_raw().get("favorites")
    return tuple(item for item in value if isinstance(item, str)) if isinstance(value, list) else ()


def save_favorites(value: tuple[str, ...]) -> None:
    """Persist favorite node ids as device-local UI state."""
    raw = _read_raw()
    raw["favorites"] = list(value)
    _write_raw(raw)


def load_recents() -> tuple[str, ...]:
    """Read device-cached recent node ids, most recently opened first."""
    value = _read_raw().get("recents")
    return tuple(item for item in value if isinstance(item, str)) if isinstance(value, list) else ()


def save_recents(value: tuple[str, ...]) -> None:
    """Persist recent node ids as device-local UI state."""
    raw = _read_raw()
    raw["recents"] = list(value)
    _write_raw(raw)


def ensure_device_id() -> str:
    """Return the stable per-install device id, creating it on first use.

    The HLC clock is bound to a device identifier; persisting one per install
    keeps causality tracking meaningful across restarts.
    """
    path = config_dir() / _DEVICE_FILE_NAME
    try:
        existing = path.read_text(encoding="utf-8").strip()
    except OSError:
        existing = ""
    if existing:
        return existing
    value = new_uuid7()
    config_dir().mkdir(parents=True, exist_ok=True)
    path.write_text(value + "\n", encoding="utf-8")
    return value
