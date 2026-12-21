# Lite Cowork Cellar and News handoff

Updated 2026-12-20 UTC

## Goal

Finish the first milestone for Cellar and AI News Editor in Lite Cowork, and update the original News dashboard. Users should be able to select or drop source files, enter a useful instruction in Composer, retry failures without losing their work, and verify saved results. Batch automation and history remain a later milestone.

## Worktrees and commits

### Lite Cowork host

Worktree: `C:\Users\stanc\github\lc-editor-host`

Branch `codex/editor-host` is four commits ahead of `origin/main` at `9c91726`:

- `f9028a9` runs a Composer turn for an installed LiteApp.
- `7866cfc` adds the Lite App Manager and Composer overlay.
- `8290552` restores Composer file picker and drag and drop. Cellar intake accepts CSV, TSV, XLS, XLSX, XLSB, ODS, and PDF.
- `8a3cac2` integrates Go backend support for Manager launch and Composer sessions.

The focused guarded check passed on HEAD `8a3cac2`: `go test ./internal/server ./cmd/lile`. This does not prove a complete desktop workflow. Review the source and complete independent QA.

### Cellar LiteApp

Worktree: `C:\Users\stanc\github\lc-editor-ui`

Branch `codex/editor-ui` is clean at `a8584d4`:

- `b0e6ebe` fixes import guidance in English and Chinese and removes user-facing formula instructions.
- `e69ba7f` retains retailer IDs, including `*` prefixes, refuses invalid IDs and duplicate reports, and aligns formula handling with the reference importer.
- `a8584d4` rejects ambiguous mixed retailer and standard reports and validates canonical product IDs.

The implementation report records 41 passing assertions and `npm run build` passing at `a8584d4`. An independent reviewer confirmed `e69ba7f` and reviewed the reference branch fixtures, but did not review `a8584d4`. Re-review that commit independently.

Remaining acceptance work is real Windows UI testing of file picker and drop, matched-column preview, import confirmation, actionable errors, retry, persisted record and inventory counts after app reopen, and no duplicate import. Reference formula paths were tested with synthetic workbook cases because the reference workbook fixtures do not contain formulas.

### Original News dashboard

Worktree: `C:\Users\stanc\github\lc-news-host-ai`

Branch `codex/news-host-ai` contains provider integration `76dd6ed` and UI error-message fix `529df92`. The resumed isolated fake-host QA passed on `76dd6ed` with a synthetic DOCX, two failed attempts and two successful retries. It verified prompt and file retention and a generated Chinese draft. Four screenshots are in `%LOCALAPPDATA%\Temp\lc-news-qa\shots`. Both QA servers were stopped and ports closed. Inspect screenshots before relying on visual claims.

The screenshots showed the host HTTP error text in the failure message. Commit `529df92` replaces it with a simpler temporary-failure message. This commit still needs the same isolated browser check. The previous worker `w-3aae5d5bd579d987` was resumed, but its final latest-commit review was deferred and is not verified.

The News branch also includes batch and history backend work from `1d2ace2`. Remove or defer that scope before first-milestone merge.

## Delivery still required

1. Independent review of Cellar `a8584d4` and News `529df92`.
2. Complete host integration and all three apps through the real Lite Cowork Manager on Windows, with screenshots for success, failure and retry.
3. Verify Cellar persisted quantities and counts after reopening, and confirm a repeat import creates no duplicates.
4. Remove first-milestone batch/history scope from the News dashboard.
5. Create focused PRs, pass required checks, merge to each remote main, fetch and verify merged commits.
6. Build front end and Windows host from final merged sources, launch the new binary, verify process path and SHA-256, and compare required baseline interactions. Close only apps opened for this QA.

The original `C:\Users\stanc\github\lite-cowork` checkout remains dirty with unrelated user work. Keep it untouched. The worktrees listed above are the task checkouts.

This handoff is also present in the active C:\Users\stanc\github\lite-cowork\docs checkout. It remains an uncommitted task note in both worktrees until the next session decides where to include it.
