# lile · private beta 0.2.1

**A lightweight Go desktop platform for small, installable mini apps.** Lile provides shared components, page definitions, and TypeScript APIs. Install for your Windows account, then start with the [installation walkthrough](docs/Quickstart.en.html) or [简体中文快速上手](docs/Quickstart.zh-CN.html). Each page is a standalone file you can keep or print.

## Start here

1. Install `lile-Setup.exe` for the current Windows user. No administrator account is needed.
2. Open **Mini Apps → Choose package**, select the signed `Ordering.lileapp` package from your distributor, then choose **Install → Open**. Ordering is installed separately from the platform.
3. Import the administrator-provided encrypted credentials in **Settings**, then choose **Verify and connect OpenRouter @preset/auto** in Ordering. This connection check can incur a model charge. Leave report analysis off for the sample.
4. In Ordering, open **Reports & data → Try sample reports**. Confirm the four reports. Importing replaces the active dataset and clears old drafts.
5. In Riverbend’s regular list, review SKU **100101**. Change the suggested transfer of **4 cases** to **Buy 2 cases**, enter a reason and save. Choose **Export draft**, then **Generate Order Report → Save and open**.
6. Verify that the CSV and editable Word file contain one reviewed decision with the same evidence ID. Neither operation sends an order. After removing and reinstalling the signed Ordering package, its data remains available.

## What the beta does

- Open selected local workspaces and review AI-proposed file changes before applying them. Running Claude Code or Codex tasks requires Docker Desktop with its Linux engine.
- Create or edit Markdown, text, and Word documents, including a memo, then save to a chosen workspace.
- Install signed mini app packages. Ordering is the first mini app; `Counter.lileapp` is an optional second example. Choosing **Remove** for a mini app preserves its data, including when upgrading from 0.2.0; reinstall Ordering to reopen its existing data.
- Mini app code is trusted publisher code running same-origin with the host, not an untrusted-code sandbox. Install only signed packages from a publisher you trust.
- Keep app data in your Windows user profile. Uninstalling removes the app but retains this data; make a backup before manually removing it.
- Under **Settings → General → System Language**, choose **English** or **简体中文**. On first use, Lile starts in Simplified Chinese for Chinese Windows display languages and in English for all other languages. This setting affects Lile only, never Windows, and changing it keeps saved work.

The app is a private beta. Keep a copy of important source files. AI output, forecasts, and order suggestions can be wrong; review every result. For known limitations and recovery steps, see [Installation, data, and troubleshooting](docs/installer.md).

## Administrator setup

Administrators provision OpenRouter credentials separately from the installer. From the repository root, install `admin/requirements.txt`, then run `py admin/encrypt.py encrypt` in an interactive terminal. This creates an encrypted packet plus a separate recovery file; it never prints the raw key or password. Verify recovery with `py admin/encrypt.py decrypt --recovery <path>` without `--reveal`. Protect the packet, recovery file, and password separately, and deliver only the packet and recovery instructions through an approved secure channel. Details and provisioning options are in the [administrator key utility guide](admin/README.md). The user imports the packet in **Settings** and verifies the connection each time they open Ordering. Report-analysis consent remains a separate user choice.

## Developer notes

The source tree includes the Go host and CLI, shared platform UI in `web`, and Ordering mini app UI in `ordering`. A Windows x64 development build uses PowerShell 7.4+, Go 1.26.3+, Node.js 22.12+, and Python 3 for the installer smoke check. The installer build downloads locked frontend dependencies and pinned build tools; network access is required.

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.2.1
```

The build emits `installer\dist\lile-Setup.exe` and a separately signed `Ordering.lileapp`, each with a SHA-256 file. The hashes check file integrity; they do not identify a publisher. Detailed build and installer lifecycle notes are in [docs/build.md](docs/build.md). [Verification notes](docs/verification.md) list local checks; instructions alone are not proof that a particular release artifact has passed them.

## CLI and task workflow

The installed console CLI lives at `%LOCALAPPDATA%\Programs\lile\lile.exe`. Core document browsing and editing work without Docker; running Claude Code or Codex tasks requires Docker Desktop with its Linux engine. From PowerShell in the repository root, a small local example is:

```powershell
$lile = "$env:LOCALAPPDATA\Programs\lile\lile.exe"
& $lile doctor --json
& $lile check
$task = & $lile run --workspace demo --skill report --engine claude --prompt "按编号列出销售额并计算总额" --json | ConvertFrom-Json
& $lile preview --id $task.id --path report.md
```

Review the preview before applying it:

```powershell
& $lile apply --id $task.id
```

The expected preview contains product IDs A01 and B02 and total sales of 30. Use `--engine codex` to select the other supported engine. Useful commands include `list`, `status`, `cancel --id <UUID>`, and `stop`. `doctor --json` reports local prerequisites and data paths; it does not prove that a live model task will succeed. Use synthetic workspaces while learning the CLI.
