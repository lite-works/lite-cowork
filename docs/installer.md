# Installation, data, and troubleshooting

This guide covers the **lile 0.2.1 private beta for Windows 10 or 11, x64**. The setup is per-user: it installs under `%LOCALAPPDATA%\Programs\lile` and does not need administrator access. Lile is a lightweight Go platform; Ordering is a separately installed signed mini app. The platform includes the shared Node runtime and handles WebView2 setup when needed. The host does not sandbox mini app code: publisher-signed apps run as trusted same-origin code.

For the short user walkthrough, open [Quickstart (English)](Quickstart.en.html) or [快速上手（简体中文）](Quickstart.zh-CN.html).

## Install and open

1. Obtain `lile-Setup.exe` from the beta distributor and check its accompanying SHA-256 file if one is provided. A matching hash confirms file integrity; it does not verify publisher identity.
2. Run setup as your Windows user and accept the per-user install location. Open **lile** from the Start menu.
3. For Ordering, obtain the signed `Ordering.lileapp` package from your distributor. In Lile, choose **Mini Apps → Choose package**, select the package, then choose **Install → Open**. `Counter.lileapp` is an optional second example.

The app runs its host locally and opens its desktop interface. Its shared Node runtime and WebView2 requirements are handled by setup. Network access may still be needed for model requests, OpenRouter checks, and optional runtime or model-related downloads. A SHA-256 file checks package integrity; it does not establish publisher identity. No claim is made here that an installer artifact has passed a particular machine's smoke test; check the release's own verification record.

## Choose the app language

Open **Settings → General → System Language** and choose **English** or **简体中文**. The segmented choice applies immediately throughout Lile, including Ordering, and preserves saved work. On first use, Lile starts in Simplified Chinese for Chinese Windows display languages and in English for all other languages. This preference changes Lile only and does not change Windows. Select either option later to switch languages at any time.

## Mini app installation, removal, and data

Install only publisher-signed mini app packages from a publisher you trust. Mini app code has access to the host's same-origin APIs and is not an untrusted-code sandbox. Lile verifies the package signature before installation.

Ordering is not built into the host installer. Obtain `Ordering.lileapp` separately and use **Mini Apps → Choose package → Install → Open**. Choose **Remove / 移除** in Mini Apps to remove Ordering and its installed files while preserving its data. Installed files are under `%LOCALAPPDATA%\lile\data\miniapps\ordering`; Ordering's database and saved workflow data are under `%LOCALAPPDATA%\lile\data\ordering`. Upgrading from 0.2.0 also preserves the existing data; install `Ordering.lileapp` again to reopen it. The optional `Counter.lileapp` package is a small second example.

## Ordering setup and consent

Ordering requires an encrypted admin packet from your administrator. In **Settings → Import encrypted credentials**, import that packet. Each time you open Ordering, choose **Verify and connect OpenRouter @preset/auto**; reconnect after closing Lile. The connection must be verified before using reports, calculating suggestions, or exporting drafts. Consent for sending relevant report data to the configured model service is a separate choice; it may remain off for the synthetic sample. Connecting credentials alone does not grant consent.

To try the workflow without live reports, first complete the Settings import and Ordering reconnection above. Open the report import dialog and choose **Try sample reports**. This creates four dated synthetic CSV reports through the standard preview flow. Importing replaces the active report bundle and clears its previous drafts; validation failure preserves the current bundle. Use the Riverbend sample to find product `100101`, review the proposed transfer of 4 cases, and change the purchase quantity to 2 cases with a reason. Export only after review; the workflow produces a single reviewed CSV. The sample contains invented data and is not evidence of a real forecast or model result.

To make an order report, select **Generate Order Report**. In the **Save order report** dialog, choose a workspace, save as DOCX, then choose **Save and open** to review or edit it. Verify case quantities, prices, dates, and the receiving store before using any exported draft.

## Data and uninstall

Lile keeps application data under `%LOCALAPPDATA%\lile\data`, including mini app data. Removing a mini app does not delete its saved data. The installer preserves this directory when upgrading. Uninstall from **Settings → Apps → Installed apps → lile → Uninstall** to remove the app and its shortcuts. Uninstall deliberately retains user data.

Before uninstalling or manually changing data, copy `%LOCALAPPDATA%\lile\data` and any important workspaces to a location you control. To remove retained app data, first inspect the directory and confirm the backup is usable, then delete it yourself. Workspaces outside this app-data folder are not managed as backups by Lile. Do not treat uninstall as a data-erasure operation.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The app does not open | Retry from the Start menu. If Windows reports a WebView2 issue, close Lile, reconnect to the internet, start it again, and allow its WebView2 handling to finish. If it still fails, record the displayed error and Windows version for support. |
| Ordering asks for setup | In **Settings**, import the current encrypted admin packet and run the OpenRouter connection check. Ask the administrator for a replacement packet if it cannot be decrypted or verified. |
| Ordering cannot connect | Confirm internet access and that the provisioned OpenRouter preset is active for this account, then run the connection check again. Do not paste credentials into support messages. |
| A sample or live report looks wrong | Reopen its preview, check the store, SKU, date, case quantities, and mapping, then correct or discard the draft. Keep the original source report unchanged. |
| An order export is missing or unexpected | Return to the order review, inspect each line and its reason, then regenerate the single reviewed CSV. Lile does not place the order with a supplier. |
| A document is not where expected | Check the workspace chosen when saving. Use **Open documents** to browse and open it. Keep a separate backup of important originals. |

When reporting a problem, include the app version, Windows version, the steps that led to it, and the exact non-sensitive error text. Remove store, customer, and credential data from screenshots or logs before sharing. Never send an encrypted packet, recovery file, or password to support.

## Scope and limits

This is a private beta for Windows x64. Results need human review. The app does not submit supplier orders. AI features require a working configured model route, and relevant data is sent to the configured model service only after the separate consent. Store reports, forecasts, and generated documents may contain errors. Keep source files and review all generated or edited output before using it. Packaging and setup instructions do not themselves establish that a build is signed, secure, or verified on every Windows machine.

## Build from source

For maintainers: use Windows x64, PowerShell 7.4+, Go 1.26.3+, and Node.js 22.12+. The locked frontend builds need network access. The installer build is:

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.2.1
```

It writes `installer\dist\lile-Setup.exe` and `lile-Setup.exe.sha256`. Python 3 with its standard `sqlite3` module is needed for the installer smoke check. To run the check against a built setup, use:

```powershell
pwsh -NoProfile -File .\installer\smoke.ps1 -SetupPath .\installer\dist\lile-Setup.exe
```

A passing local check is evidence for that tested build and machine only. Preserve its output with the release record; do not describe an unrun check as passed.
