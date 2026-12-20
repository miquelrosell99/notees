"""Map persisted MDI icon identifiers to native GTK symbolic icons."""

from __future__ import annotations

__all__ = ["native_icon_name"]

_DEFAULT = "text-x-generic-symbolic"
_PREFIXES = (
    ("mdiCalendar", "x-office-calendar-symbolic"),
    ("mdiCheckbox", "checkbox-checked-symbolic"),
    ("mdiCards", "view-paged-symbolic"),
    ("mdiAccount", "avatar-default-symbolic"),
    ("mdiBook", "x-office-document-symbolic"),
    ("mdiSource", "folder-symbolic"),
    ("mdiBriefcase", "folder-symbolic"),
    ("mdiMagnify", "system-search-symbolic"),
    ("mdiTable", "view-list-symbolic"),
    ("mdiDraw", "applications-graphics-symbolic"),
    ("mdiFile", "text-x-generic-symbolic"),
    ("mdiNote", "text-x-generic-symbolic"),
    ("mdiCode", "utilities-terminal-symbolic"),
    ("mdiPaperclip", "mail-attachment-symbolic"),
    ("mdiHelp", "help-faq-symbolic"),
    ("mdiClipboard", "view-list-symbolic"),
    ("mdiFormat", "x-office-document-symbolic"),
)


def native_icon_name(icon: str | None, *, is_class: bool = False) -> str:
    """Resolve one native icon without exposing wire identifiers as labels."""
    if icon:
        for prefix, native in _PREFIXES:
            if icon.startswith(prefix):
                return native
    return "folder-symbolic" if is_class else _DEFAULT
