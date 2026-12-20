"""Regression pin: persisted MDI identifiers never become visible icon text."""

from notees_gtk.ui.icons import native_icon_name


def test_mdi_identifiers_resolve_to_native_icons() -> None:
    assert native_icon_name("mdiCalendarText") == "x-office-calendar-symbolic"
    assert native_icon_name("mdiCheckboxMarkedCircleOutline") == "checkbox-checked-symbolic"
    assert native_icon_name("mdiSomethingCustom") == "text-x-generic-symbolic"
    assert native_icon_name("mdiSomethingCustom", is_class=True) == "folder-symbolic"
