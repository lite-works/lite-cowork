from __future__ import annotations

from playwright.sync_api import Page


def close_file_viewer(page: Page) -> None:
    """Return from a file viewer using the control shown by the current route."""
    discard_edit = page.get_by_test_id("discard-edit")
    if discard_edit.count() and discard_edit.first.is_visible() and discard_edit.first.is_enabled():
        discard_edit.first.click()
        page.get_by_test_id("edit-document").wait_for(state="hidden", timeout=10_000)
        return
    close_preview = page.get_by_role("button", name="Close preview", exact=True)
    if close_preview.count() and close_preview.first.is_visible():
        close_preview.first.click()
        return
    back = page.locator("button.files-back:visible")
    if back.count():
        back.first.click()
        return
    open_file = page.get_by_role("button", name="Open file", exact=True)
    edit_document = page.get_by_test_id("edit-document")
    if open_file.count() and edit_document.count() and edit_document.first.is_visible():
        page.locator("button.new-task-button:visible").click()
        page.locator(".file-first-home").wait_for(state="visible", timeout=10_000)
        return
    page.screenshot(path="build/office-navigation-debug.png", full_page=True)
    buttons = page.locator("button").evaluate_all("nodes => nodes.map(node => ({text:node.innerText, aria:node.getAttribute('aria-label'), testid:node.getAttribute('data-testid'), visible:!!(node.offsetWidth||node.offsetHeight)}))")
    raise AssertionError(f"No visible file viewer exit control. Buttons: {buttons}")
