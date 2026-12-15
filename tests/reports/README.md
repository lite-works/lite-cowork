# Report QA suite

Independent checks for the local report feature. Everything here is test
code only: no application, UI or production file is touched.

## Run it

    python -B tests/reports/check.py                # every check, one summary
    python -B tests/reports/check.py --strict       # pending gates also fail
    python -B tests/reports/check_baseline.py       # oracle against the 35bcf7f engine
    python -B tests/reports/test_report_contract.py # real API: scan, save, undo
    python -B tests/reports/test_report_ui.py       # headless browser over the real app

Exit codes: 0 no failure, 1 a gate failed, 2 only pending gates remain.

Needs Python 3.10+ with `playwright`, `openpyxl`, `reportlab` and
`python-docx`, Go for the local build, and a browser: the Playwright
chromium build or a local Edge or Chrome. The server runs hidden, the
browser runs headless, no AI service and no paid service is used.

## What each file is

| File | Purpose |
| --- | --- |
| `ledger_fixtures.py` | Deterministic synthetic ledger fixtures: CSV, XLSX, DOCX table, txt, text PDF, a cross-file duplicate, a signed refund, an unreadable file and a formula-like literal. |
| `ledger_oracle.py` | The independent expectations. It re-implements the documented review rules in Python, so no expectation comes from application output, and it keeps the list of expectations that are still pending. |
| `app_harness.py` | Boots the real local host with an isolated data directory, registers a workspace by explicit path so no native dialog appears, and reads the local token. |
| `baseline_model.mjs` | Dumps the shipped baseline report model for one CSV as JSON. |
| `check_baseline.py` | Proves the oracle matches the 35bcf7f CSV baseline and reports any rule the baseline adds. |
| `test_report_contract.py` | Drives `POST /api/reports/scan`, `/save` and `/undo` over loopback against the running app. Nothing is mocked. |
| `test_report_ui.py` | Opens the app in a headless browser through the real bootstrap token. |
| `check.py` | Runs everything and prints one summary. |

## How the checks report

A gate is `pass`, `fail` or `pending`. A gate is pending when the feature
it needs is not merged yet, and a pending gate is never counted as a pass:
the summary prints it and the strict mode turns it into a failure. A 404
from a report route means the route is absent, not that the contract holds.

## Pending expectations

These rules are owned by other lanes and are not asserted yet:

- rows with the same identifier in two different files are counted once
  (`web/src/reports/inputs.ts` owner);
- an unreadable file yields one issue and does not stop the other files
  (`internal/server` reports owner);
- the XLSX, DOCX, txt and PDF adapters map their rows onto the same
  `id, amount, kind, currency` schema (`web/src/reports/inputs.ts` owner);
- undo removes the file the save call returned and leaves every original
  input untouched (`internal/server` reports owner);
- the saved workbook writes text as inert literals, so a cell such as
  `=SUM(1,2)` cannot act as a formula (report UI owner).

The oracle lists the same items in `ledger_oracle.PENDING_EXPECTATIONS`.

## Known gaps

- The report suite is not part of `tests/check.ps1` yet.
- There is no local Office on this machine: no WPS, and the Excel and Word
  COM classes are not registered, so nothing here automates Office. The
  fixtures are written and read with `openpyxl`, `python-docx` and
  `reportlab`, and the PDF is read from its own bytes.
- The Playwright package can carry a browser build other than the one it
  expects; the UI check falls back to a local Edge or Chrome, and to any
  Playwright browser build that is present.
