# Report QA suite

Independent, deterministic QA for the local report scan/review/save/undo
flow. The Python oracle calculates expected results from the fixture rows;
the browser and API tests exercise the real local app, never mocked routes.
Everything is synthetic and runs locally without an AI service, network
service or paid call. The app process is hidden and Playwright is headless.

## Run

From the repository root in PowerShell:

    python -B tests/reports/check.py --output-dir "$env:TEMP\lite-reports-qa"

This builds the current web bundle, runs the independent 35bcf7f baseline
check, starts the real app for the API lifecycle check, then starts it again
for the headless browser flow. It exits 0 only when all required checks pass,
1 on any failure, and stores `report-qa.json`, fixtures, saved outputs,
server logs and screenshots under the selected temporary directory.

Useful focused checks:

    python -B tests/reports/check_baseline.py --output-dir "$env:TEMP\lite-reports-baseline"
    python -B tests/reports/test_report_contract.py --output-dir "$env:TEMP\lite-reports-contract"
    python -B tests/reports/test_report_ui.py --output-dir "$env:TEMP\lite-reports-ui"

The app-backed checks build `build/lile-test.exe` from the current Go source
and use the integrated `web/dist`. The UI check needs Playwright with a
Chromium build installed, or local Edge/Chrome. The suite uses openpyxl,
python-docx, reportlab and pypdf to create/read fixtures and independently
inspect the output files. No WPS is installed and Excel/Word COM classes are
not registered, so there is no Office automation on this machine.

## Assertions

The mixed fixture contains a tiny English `id,amount,kind,currency` table in
CSV, XLSX, DOCX, plain text and text PDF; a duplicate in another file; two
identical CSV rows; a signed refund; a conflicting ID; a second currency; a
formula-like literal string; and a binary unreadable `.csv`. Its independent
expected totals are USD 12.60 across 6 included figures and EUR 4.00 across 1.
The second run adds one USD 1.00 row, so the expected USD total becomes 13.60
across 7 figures.

The tests check summary totals, detail inclusion/exclusion, issues, sources
and row references; no silent row loss; byte-preserved originals; explicit
save confirmation; same-name collision rejection and save under a fresh name;
rescan after changed input; safe undo of untouched output; and refusal to undo
an externally edited output. The workbook is opened with openpyxl and the
brief with python-docx.

## Current integrated blockers

A passing test is not inferred from a missing feature. At the first integrated
run, the app reported concrete failures that this test suite keeps as failing
checks rather than pending or passing:

- A valid openpyxl-produced XLSX is rejected as “contains no readable sheet.”
  The workbook opens with openpyxl and contains `Ledger`; the browser adapter's
  workbook relationship parser does not accept the attribute ordering emitted
  by this valid package.
- The text PDF fixture is valid and pypdf extracts its expected row, but the
  browser PDF adapter fails with `No "GlobalWorkerOptions.workerSrc" specified.`
- The unreadable-file issue appears in the review, but the UI counts its
  zero-row coverage as read and does not increment the failed-file count.

These checks belong to the integration owner to repair in production code.
This worktree intentionally changes only files under `tests/reports/`.