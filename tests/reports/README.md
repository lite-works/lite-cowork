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
save confirmation; same-name collision rejection and fresh-name save; rescan
after changed input; safe undo of untouched output; refusal to undo an
externally edited output; and template save/reload/re-scan. The workbook is
opened with openpyxl and the brief with python-docx.

## Verified integrated status

On the integrated local app, `python -B tests/reports/check.py --output-dir
"$env:TEMP\\lite-abcf-verified"` passes the web build, baseline oracle, real
API contract and headless UI run. The initial mixed scan contains 11 parseable
rows; the repeat adds one CSV row and verifies 12 source records and the USD
total changes from 12.60 to 13.60. The UI run saves and inspects both XLSX and
DOCX, verifies original hashes, tests name collision, normal undo and external
edit protection, and reloads a saved template before rescanning. The complete
`pwsh -NoProfile -File tests/check.ps1` suite also passes.

The suite intentionally changes only files under `tests/reports/`; it does
not modify or release application code.