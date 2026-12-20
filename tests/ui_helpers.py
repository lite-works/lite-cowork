from __future__ import annotations

from playwright.sync_api import Page


def close_file_viewer(page: Page) -> None:
    """Return from a file viewer using the control shown by the current route."""
    discard_edit = page.get_by_test_id("discard-edit")
    if discard_edit.count() and discard_edit.first.is_visible():
        discard_edit.first.click()
    close_preview = page.get_by_role("button", name="Close preview", exact=True)
    if close_preview.count() and close_preview.first.is_visible():
        close_preview.first.click()
        return
    page.locator("button.files-back:visible").first.click()
