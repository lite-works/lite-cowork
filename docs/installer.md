# Installation, data, and troubleshooting

This guide covers the **Lite Cowork 0.3.1 private beta for Windows 10 or 11, x64**. Setup is per-user under `%LOCALAPPDATA%\Programs\lile` and does not require administrator access. News Editor, Ordering, and Counter are separate signed mini app packages. Mini app code runs with host access and is not an untrusted-code sandbox; install only packages from publishers you trust.

For the short walkthrough, open [Quickstart (English)](Quickstart.en.html) or [快速上手（简体中文）](Quickstart.zh-CN.html).

## Install and open a mini app

1. Obtain `Lite-Cowork-Setup.exe` and its `Lite-Cowork-Setup.exe.sha256` file from the beta distributor. Compare the hash with the installer; a matching hash checks file integrity but does not verify publisher identity.
2. Run setup as your Windows user and accept the per-user install location. Open **Lite Cowork** from the Start menu.
3. Open **Mini Apps** from the sidebar, choose **Choose package**, select the signed package from a publisher you trust, then choose **Install → Open**. A fresh platform installation starts with an empty mini app library.

Use these package names:

- **News Editor (新闻采编):** `News.lileapp`
- **Ordering:** `Ordering.lileapp`
- **Counter:** `Counter.lileapp` (optional example)

To upgrade Ordering, select and install the new signed `Ordering.lileapp` package. Existing Ordering data is preserved. Installing a package verifies its publisher signature before extraction. A signature associates the package with a publisher key; it does not prove the app is risk-free.

## Capsule navigation and settings

Mini apps open in an immersive capsule. At an app's root, **Back** returns to the mini app library. **Close** restores the workspace that was open before entering the capsule. News Editor saves drafts as you work; leaving the capsule preserves saved work.

Open **Settings** from the app-title dropdown. Set Lite Cowork's language to **English** or **简体中文** there. The selection applies across the host and mini apps and does not change Windows.

## News Editor

News Editor is independent of Ordering and keeps its articles and drafts in its own local data. On first use, refresh the 23 configured Canadian sources manually. The source list shows refresh status. Search the collected articles by keyword, date, or region; launching News Editor does not refresh sources or generate AI content.

Open an article to review its source and create a draft. Before each AI generation, explicitly consent to sending the article content to the configured service. This request can incur charges. The default output language is Simplified Chinese; select English per story when needed. Generated text may be wrong or incomplete, so compare the draft with the original article and edit it.

Approve the current draft only after review. Approval is tied to the article and the exact source snapshot and draft; edits or source changes require a new review. **Copy** and Word export are available only for the currently approved draft. These actions do not publish the story. Dismissing a consent prompt creates no AI output. Collected articles and drafts are stored locally; if you consent to AI generation, the selected article text is also sent to the configured service.

## Ordering

**New install.** Install the full signed Ordering.lileapp from your distributor after installing Lite Cowork 0.3.1. You can transfer both files on local media. The package includes its own Node runtime and license. Import CSV reports, calculate recommendations, review draft decisions and reopen them offline. No system Node, model account or runtime download is required. Windows needs WebView2 to display the desktop. Optional OCR and forecasting workers have separate prerequisites.

**Upgrading from 0.3.0.** Close Lite Cowork and run setup over the same installation. Do not uninstall first. On first launch the host checks the two known 0.3.0 Ordering builds against their original publisher signatures. A matching install with the original runtime and license receives a signed local update. It keeps the old runtime in place and leaves your order data alone. Newer or modified packages are never automatically replaced.

**Repair.** If the runtime, license or app files are missing or modified, or the older build is unrecognized, install the full signed Ordering.lileapp from local media in Mini Apps. Keep a copy with your backup. Avoid copying executables from other systems. After uninstalling and reinstalling the host, the full package may be needed to restore the runtime.

**AI analysis.** This optional feature needs an internet connection and an encrypted setup packet from an administrator. Import it through **Settings** and use Ordering's connection check when requested. Connection and consent for report analysis are separate: report content is sent to the configured service only after you consent. AI requests can incur charges. Never include credentials, recovery materials, or customer and report data in support messages.

For a synthetic tour, use **Try sample reports**. The sample creates four dated synthetic CSV reports. Importing replaces the active report bundle and clears its previous drafts; validation failure preserves the current bundle. In the Riverbend sample, review product `100101`, change the suggested transfer of 4 cases to a purchase of 2 cases, and enter a reason. Review before exporting. Ordering creates drafts and does not submit supplier orders.

To make an order report, choose **Generate Order Report**. In **Save order report**, select a workspace and save as Word, then choose **Save and open** to review or edit it. Verify quantities, prices, dates, and receiving store before using any exported draft.

## Data and uninstall

Lite Cowork stores app data under `%LOCALAPPDATA%\lile\data`. Removing or upgrading a mini app preserves its data. News Editor data is independent of Ordering data. Uninstalling Lite Cowork removes the app and shortcuts but deliberately retains user data.

Before uninstalling or manually changing data, copy `%LOCALAPPDATA%\lile\data` and important workspaces to a location you control. Check that the backup is usable. Workspaces outside this app-data folder are not managed as backups by Lite Cowork.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The app does not open | Retry from the Start menu. If Windows reports a browser-runtime issue, close Lite Cowork, reconnect to the internet, start it again, and allow setup to finish. If it still fails, record the displayed error and Windows version for support. |
| A mini app does not appear | In **Mini Apps**, choose **Choose package** and install its signed package. If signature verification fails, obtain a fresh package from the trusted distributor. |
| News Editor shows no recent articles | Refresh its sources manually. Check each source's status and internet access; some publishers may be unavailable or publish no new items. |
| A draft or article seems missing | Confirm the correct mini app is open. News Editor and Ordering keep independent data. Check the selected article and local search filters. |
| AI generation is unavailable | Check the configured connection in **Settings**. Review the consent prompt for the current generation request. Never paste credentials into support messages. |
| Ordering AI connection fails | Ask the administrator for the current encrypted setup packet and follow the connection check. Do not include credentials in a support request. |
| An order export is missing or unexpected | Return to order review, inspect each line and its reason, then regenerate the draft. Lite Cowork does not place supplier orders. |
| A document is not where expected | Check the workspace selected when saving. Use **Open documents** to browse and open it. Keep a separate backup of important originals. |

When reporting a problem, include the app version, Windows version, steps, and exact non-sensitive error text. Remove store, customer, article, and credential data from screenshots or logs before sharing. Never send credentials or recovery materials to support.

## Scope and limits

This is a private beta for Windows x64. Refreshing a source does not guarantee it is available or current. Search only covers locally collected articles. AI features require a working configured service and may incur charges; story text is sent only after explicit consent. AI drafts can contain errors and are not publication-ready without human review and approval. Word export and copy require approval of the current draft. Ordering outputs are drafts and do not place orders. Keep original sources and back up important work.

## Build from source

For maintainers: use Windows x64, PowerShell 7.4+, Go 1.26.3+, and Node.js 22.12+. Locked frontend builds need network access.

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.3.1
```

The build writes `installer\dist\Lite-Cowork-Setup.exe` and signed mini app packages with SHA-256 files. Python 3 with its standard SQLite module is needed for the installer smoke check:

```powershell
pwsh -NoProfile -File .\installer\smoke.ps1 -SetupPath .\installer\dist\Lite-Cowork-Setup.exe
```

A passing local check is evidence for that tested build and machine only. Preserve its output with the release record; do not describe an unrun check as passed.
